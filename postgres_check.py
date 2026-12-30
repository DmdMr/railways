"""Integration and short burst test. Only creates and removes its own random databases."""

import argparse
import asyncio
import json
import math
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

import httpx
import psycopg
from psycopg import sql

from live_smoke import exercise


@contextmanager
def isolated(admin):
    name = "journal_check_" + secrets.token_hex(8)
    ident = sql.Identifier(name)
    admin.execute(sql.SQL("CREATE DATABASE {}").format(ident))
    try:
        yield dict(
            os.environ,
            PGDATABASE=name,
            DATABASE_URL="postgresql:///" + name,
            BOOTSTRAP_ADMIN_USERNAME="tester",
            BOOTSTRAP_ADMIN_PASSWORD=secrets.token_urlsafe(),
            SESSION_COOKIE_SECURE="false",
        )
    finally:
        admin.execute(sql.SQL("DROP DATABASE {}").format(ident))


@contextmanager
def server(env):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "backend.app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--log-level",
            "warning",
        ],
        env=env,
    )
    try:
        with httpx.Client(base_url=url, trust_env=False) as c:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError("Worker stopped")
                try:
                    if c.get("/api/auth/me").is_success:
                        break
                except httpx.ConnectError:
                    pass
                time.sleep(0.1)
            else:
                raise TimeoutError(url)
        yield url
    finally:
        process.terminate()
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def fixture(path):
    with sqlite3.connect(path) as db:
        for table in (
            "users",
            "app_settings",
            "activity_logs",
            "wagon_journal",
            "wagon_versions",
        ):
            db.execute(f"CREATE TABLE {table} (_id text primary key, data text)")
        row = dict(
            station="Восточная",
            workshop="Test",
            front="F",
            work_date="2026-01-01",
            schedule_time="10:00-11:00",
            start_at="2026-01-01T10:00",
            end_at="2026-01-01T11:00",
            plan_wagons=4,
            fact_wagons=3,
            on_schedule="Да",
            time_status="Выполнено",
        )
        db.executemany(
            "INSERT INTO wagon_journal VALUES (?,?)",
            ((str(i), json.dumps(row)) for i in range(4380)),
        )
        db.execute(
            "INSERT INTO wagon_versions VALUES ('initial',?)",
            (json.dumps(dict(entry_id="0", record=row)),),
        )


def seed_sessions(db, n):
    tokens = [secrets.token_urlsafe() for _ in range(n)]
    with db.cursor() as cur:
        for i, token in enumerate(tokens):
            uid = f"reader{i}"
            user = dict(
                username=uid,
                username_lower=uid,
                is_active=True,
                role="editor",
                permissions={"stations": {"Восточная": "edit"}},
            )
            cur.execute("INSERT INTO users VALUES (%s,%s)", (uid, json.dumps(user)))
            session = dict(
                session_id=token, user_id=uid, expires_at="2099-01-01T00:00:00+00:00"
            )
            cur.execute(
                "INSERT INTO sessions VALUES (%s,%s)", (uid, json.dumps(session))
            )
    db.commit()
    return tokens


async def burst(addresses, tokens, rounds):
    samples = {}
    async with httpx.AsyncClient(
        trust_env=False, timeout=60, limits=httpx.Limits(max_connections=120)
    ) as client:

        async def user(i, token):
            base = addresses[i % 2] + "/api/wagon/"
            for step in range(rounds):
                kind = ["entries", "summary", "open-tasks", "entries", "write"][
                    (i + step) % 5
                ]
                headers = {"Cookie": "session_id=" + token}
                start = time.perf_counter()
                if kind == "write":
                    row = dict(
                        station="Восточная",
                        workshop="test",
                        front=str(i),
                        work_date=time.strftime("%Y-%m-%d"),
                        schedule_time="10:00-11:00",
                        start_at="",
                    )
                    result = await client.post(
                        base + "entries", headers=headers, json=row
                    )
                else:
                    result = await client.get(
                        base + kind,
                        params={"station": "Восточная", "limit": 150},
                        headers=headers,
                    )
                result.raise_for_status()
                samples.setdefault(kind, []).append(
                    (time.perf_counter() - start) * 1000
                )

        await asyncio.gather(*(user(i, t) for i, t in enumerate(tokens)))
    print(
        len(tokens),
        "sessions",
        sum(map(len, samples.values())),
        "requests, p95 ms",
        {
            k: round(sorted(v)[math.ceil(0.95 * len(v)) - 1])
            for k, v in sorted(samples.items())
        },
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=5)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("rounds must be positive")
    with (
        tempfile.TemporaryDirectory(
            dir=Path.cwd().parent
            if Path(tempfile.gettempdir()).resolve().is_relative_to(Path.cwd())
            else None
        ) as tmp,
        psycopg.connect(dbname="postgres", autocommit=True) as admin,
        isolated(admin) as env,
    ):
        root = Path(tmp)
        fixture(root / "fixture.db")

        def run(*cmd):
            subprocess.run(cmd, env=env, check=True)

        run(sys.executable, "-m", "alembic", "upgrade", "head")
        run(sys.executable, "migrate.py", root / "fixture.db")
        with psycopg.connect(dbname=env["PGDATABASE"]) as db:
            assert (
                db.execute("SELECT count(*) FROM wagon_journal").fetchone()[0] == 4380
            )
            assert db.execute("SELECT count(*) FROM wagon_versions").fetchone()[0] == 1
            tokens = seed_sessions(db, 100)
        with server(env) as first, server(env) as second:
            with httpx.Client(
                base_url=first, cookies={"session_id": tokens[0]}, trust_env=False
            ) as reader:
                metrics = (
                    reader.get("/api/wagon/summary", params={"station": "Восточная"})
                    .raise_for_status()
                    .json()
                )
                view = (
                    reader.get("/api/wagon/view", params={"station": "Восточная"})
                    .raise_for_status()
                    .json()
                )
                assert (
                    view["summary"] == metrics
                    and len(view["page"]["items"]) == 150
                    and view["tasks"]["count"] == 4380
                )
                assert metrics == dict(
                    total=4380, planW=17520, factW=13140, timeOk=4380, schedOk=4380
                ), metrics
            exercise(first, env["BOOTSTRAP_ADMIN_PASSWORD"], second)
            print("Cross-worker SSE and history OK", flush=True)
            for n in (25, 50, 100):
                asyncio.run(burst([first, second], tokens[:n], args.rounds))
        with psycopg.connect(dbname=env["PGDATABASE"]) as check:
            expected = 4380 + 2 + sum(n * args.rounds // 5 for n in (25, 50, 100))
            assert (
                check.execute("SELECT count(*) FROM wagon_journal").fetchone()[0]
                == expected
            )
        env["BACKUP_DIR"] = tmp
        run(sys.executable, "backup.py", "--dir", tmp)
        with isolated(admin) as restored:
            run(
                "pg_restore",
                "--exit-on-error",
                "--no-owner",
                "-d",
                restored["PGDATABASE"],
                next(root.glob("*.dump")),
            )

            def counts(name):
                with psycopg.connect(dbname=name) as db:
                    return db.execute(
                        "SELECT count(*), (SELECT count(*) FROM wagon_versions), (SELECT count(*) FROM users) FROM wagon_journal"
                    ).fetchone()

            assert counts(restored["PGDATABASE"]) == counts(env["PGDATABASE"])
            print("Restore counts OK", counts(env["PGDATABASE"]))


if __name__ == "__main__":
    main()
