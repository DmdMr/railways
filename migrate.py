"""One-time offline import into an empty target. Never copy active sessions."""

import argparse
import json
import sqlite3
from pathlib import Path

from sqlalchemy import func, select, text

from backend.app.db.database import (
    activity,
    audit,
    engine,
    init_db,
    journal,
    sessions,
    settings,
    users,
    versions,
)


def copy_data(source, target):
    init_db()
    src = sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        src.execute("BEGIN")
        names = {
            r[0]
            for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        with target.begin() as conn:
            if target.dialect.name == "postgresql":
                conn.execute(
                    text(
                        "LOCK TABLE users, app_settings, wagon_journal, activity_logs, wagon_events, wagon_versions, sessions IN ACCESS EXCLUSIVE MODE"
                    )
                )
            for table in (
                users,
                settings,
                journal,
                activity,
                audit,
                versions,
                sessions,
            ):
                if conn.scalar(select(func.count()).select_from(table)):
                    raise RuntimeError(f"Непустая таблица {table.name}")
            for table in (users, settings, journal, activity, audit, versions):
                if table in (audit, versions) and table.name not in names:
                    continue
                cursor = src.execute(f'SELECT _id, data FROM "{table.name}"')
                count = 0
                while batch := cursor.fetchmany(500):
                    values = [
                        dict(_id=uid, data=json.loads(data)) for uid, data in batch
                    ]
                    conn.execute(table.insert(), values)
                    count += len(values)
                if conn.scalar(select(func.count()).select_from(table)) != count:
                    raise RuntimeError(table.name)
                print(table.name, count)
            if target.dialect.name == "postgresql":
                conn.execute(text("ANALYZE wagon_journal"))
    finally:
        src.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    if engine.dialect.name != "postgresql":
        parser.error("Укажите PostgreSQL в DATABASE_URL")
    copy_data(args.source, engine)
