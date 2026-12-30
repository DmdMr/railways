"""Run with python live_smoke.py. Uses an isolated SQLite file and loopback port."""

import json
import os
import secrets
import socket
import tempfile
import threading
import time
from pathlib import Path

import httpx
import uvicorn


def receive(lines, predicate):
    for line in lines:
        if line.startswith("data: "):
            data = json.loads(line[6:])
            if predicate(data):
                return data
    raise AssertionError("SSE stopped early")


def exercise(address, password, second_address=None):
    with (
        httpx.Client(base_url=address, trust_env=False, timeout=5) as a,
        httpx.Client(
            base_url=second_address or address, trust_env=False, timeout=8
        ) as b,
    ):
        login = "/api/auth/login"
        path = "/api/wagon/entries"
        station = "Восточная"
        a.post(
            login, json={"username": "tester", "password": password}
        ).raise_for_status()
        editor = (
            a.post(
                "/api/users",
                json={"username": "second", "password": password, "role": "editor"},
            )
            .raise_for_status()
            .json()
        )
        rights = "/api/wagon/users/" + editor["id"] + "/permissions"
        a.patch(rights, json={"stations": {station: "edit"}}).raise_for_status()
        b.post(
            login, json={"username": "second", "password": password}
        ).raise_for_status()
        assert b.get("/api/wagon/live", params={"station": "other"}).status_code == 403
        row = dict(
            station=station,
            work_date=time.strftime("%Y-%m-%d"),
            workshop="test",
            front="F",
            schedule_time="10:00-11:00",
            start_at="",
        )
        uid = a.post(path, json=row).raise_for_status().json()["_id"]
        item = path + "/" + uid
        with a.stream("GET", "/api/wagon/live", params={"station": station}) as stream:
            lines = stream.raise_for_status().iter_lines()
            receive(lines, lambda x: x["users"] == ["tester"])
            with b.stream(
                "GET", "/api/wagon/live", params={"station": station, "editing": uid}
            ) as other:
                other.raise_for_status()
                msg = receive(lines, lambda x: len(x["users"]) == 2)
                assert msg["editors"] == [{"name": "second", "id": uid}]
                headers = {"X-Revision": "0"}
                saved = (
                    b.put(item, json={**row, "plan_wagons": 8}, headers=headers)
                    .raise_for_status()
                    .json()
                )
                receive(lines, lambda x: x["refresh"])
                assert a.put(item, json=row, headers=headers).status_code == 409
                history = a.get(item + "/history").raise_for_status().json()
                assert len(history["versions"]) == 2
                assert history["versions"][0]["actor"] == "second"
                old = history["versions"][1]["record"]
                restored = (
                    a.put(item, json=old, headers={"X-Revision": saved["revision"]})
                    .raise_for_status()
                    .json()
                )
                assert (
                    restored["plan_wagons"] == 0
                    and restored["revision"] != saved["revision"]
                )
                assert len(a.get(item + "/history").json()["versions"]) == 3
                grid = "/api/wagon/grid"
                change = dict(
                    id=uid, revision=restored["revision"], fields={"plan_wagons": 11}
                )
                batch = dict(station=station, rows=[change])
                result = b.patch(grid, json=batch).raise_for_status().json()["items"][0]
                assert result["plan_wagons"] == 11
                change.update(revision=result["revision"], fields={"plan_wagons": 0})
                a.put(
                    item,
                    json={**row, "plan_wagons": 9},
                    headers={"X-Revision": result["revision"]},
                ).raise_for_status()
                assert b.patch(grid, json=batch).status_code == 409
                assert (
                    a.get(item + "/history").json()["versions"][0]["record"][
                        "plan_wagons"
                    ]
                    == 9
                )
                a.patch(rights, json={"stations": {}}).raise_for_status()
                assert b.get(item + "/history").status_code == 403
                a.post(path, json=row).raise_for_status()
                receive(other.iter_lines(), lambda x: x.get("expired"))
            receive(lines, lambda x: x.get("users") == ["tester"])


def main():
    with tempfile.TemporaryDirectory() as tmp, socket.socket() as sock:
        password = secrets.token_urlsafe()
        os.environ.update(
            DATABASE_URL=f"sqlite:///{Path(tmp) / 'test.db'}",
            BOOTSTRAP_ADMIN_USERNAME="tester",
            BOOTSTRAP_ADMIN_PASSWORD=password,
            SESSION_COOKIE_SECURE="false",
        )
        from backend.app.main import app

        sock.bind(("127.0.0.1", 0))
        address = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(
            uvicorn.Config(
                app, log_level="warning", loop="asyncio", timeout_graceful_shutdown=2
            )
        )
        thread = threading.Thread(
            target=server.run, kwargs={"sockets": [sock]}, daemon=True
        )
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            assert server.started
            exercise(address, password)
        finally:
            server.should_exit = True
            thread.join(5)
        print("Live collaboration OK")


if __name__ == "__main__":
    main()
