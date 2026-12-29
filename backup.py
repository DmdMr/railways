"""Create a private snapshot or install a daily per-user macOS LaunchAgent."""

import argparse
import os
import plistlib
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from dotenv import dotenv_values
from sqlalchemy.engine import make_url

ROOT = Path(__file__).resolve().parent
LABEL = "local.railways.backup"
DEFAULT = Path.home() / "RailwaysBackups"


def snapshot(folder):
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    env = {**dotenv_values(ROOT / "backend/app/.env"), **os.environ}
    url = make_url(
        env.get("DATABASE_URL") or f"sqlite:///{ROOT / 'backend/app/data/wagon_app.db'}"
    )
    if url.get_backend_name() == "postgresql":
        if url.query:
            raise ValueError(
                "For a custom PostgreSQL DSN use backup.sh with matching PG* options"
            )
        config = dict(os.environ, BACKUP_DIR=str(folder), PGDATABASE=url.database or "")
        for key, value in (
            ("PGHOST", url.host),
            ("PGPORT", url.port),
            ("PGUSER", url.username),
            ("PGPASSWORD", url.password),
        ):
            if value is not None:
                config[key] = str(value)
        subprocess.run(["/bin/sh", str(ROOT / "backup.sh")], env=config, check=True)
        return
    if (
        url.get_backend_name() != "sqlite"
        or not url.database
        or url.database == ":memory:"
    ):
        raise ValueError("Expected a file-backed SQLite database or PostgreSQL")
    source = Path(url.database).resolve()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    path = folder / f"railways-{stamp}.db"
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        target = Path(tmp) / "snapshot"
        src = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)
        try:
            dst = sqlite3.connect(target)
            try:
                src.execute("SELECT 1 FROM wagon_journal LIMIT 1")
                src.backup(dst)
                if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("SQLite integrity check failed")
            finally:
                dst.close()
        finally:
            src.close()
        target.replace(path)
    print(path)


def schedule(folder, remove):
    if sys.platform != "darwin":
        raise SystemExit(
            "Scheduling is for macOS. On Linux schedule python backup.py with cron."
        )
    agent = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
    domain = f"gui/{os.getuid()}"
    if remove:
        if agent.exists():
            subprocess.run(["launchctl", "bootout", domain + "/" + LABEL], check=False)
            agent.unlink()
        return
    if agent.exists():
        raise SystemExit("Schedule already exists. Use --remove first.")
    if "DATABASE_URL" in os.environ:
        raise SystemExit(
            "Put DATABASE_URL in backend/app/.env and unset the shell override first."
        )
    snapshot(folder)
    agent.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(
        Label=LABEL,
        ProgramArguments=[
            sys.executable,
            str(ROOT / "backup.py"),
            "--dir",
            str(folder),
        ],
        WorkingDirectory=str(ROOT),
        StartCalendarInterval=dict(Hour=2, Minute=15),
        EnvironmentVariables={"PATH": os.environ["PATH"]},
        StandardOutPath=str(folder / "backup.log"),
        StandardErrorPath=str(folder / "error.log"),
    )
    with agent.open("xb") as out:
        plistlib.dump(payload, out)
    try:
        subprocess.run(["launchctl", "bootstrap", domain, str(agent)], check=True)
    except Exception:
        agent.unlink()
        raise
    print("Scheduled at 02:15 local time")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", type=Path, default=DEFAULT)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--daily", action="store_true")
    actions.add_argument("--remove", action="store_true")
    args = parser.parse_args()
    folder = args.dir.resolve()
    if folder.is_relative_to(ROOT):
        parser.error("Choose a folder outside the repository")
    if args.daily or args.remove:
        schedule(folder, args.remove)
    else:
        snapshot(folder)
