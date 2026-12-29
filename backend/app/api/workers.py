"""One short polling transaction per process per second, independent of SSE client count."""

import asyncio
import json
import logging
from contextlib import asynccontextmanager
from uuid import uuid4

from sqlalchemy import text

from backend.app.db.database import engine

from . import live

logger = logging.getLogger("uvicorn.error")


def exchange(worker, members):
    with engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO journal_workers VALUES (:id, CAST(:members AS jsonb), now())
            ON CONFLICT(worker) DO UPDATE SET members=excluded.members, seen=excluded.seen"""),
            {"id": worker, "members": json.dumps(members)},
        )
        conn.execute(
            text(
                "DELETE FROM journal_workers WHERE seen < now() - interval '15 seconds'"
            )
        )
        others = conn.scalars(
            text(
                "SELECT members FROM journal_workers WHERE worker <> :id ORDER BY worker"
            ),
            {"id": worker},
        ).all()
        counters = dict(
            conn.execute(text("SELECT name, change_no FROM journal_stations")).all()
        )
        return counters, [member for group in others for member in group]


def retire(worker):
    with engine.begin() as conn:
        conn.execute(
            text("DELETE FROM journal_workers WHERE worker=:id"), {"id": worker}
        )


async def poll(worker, counters, stop):
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), 1)
            return
        except asyncio.TimeoutError:
            pass
        members = [[p.station, p.user["username"], p.editing] for p in live.peers]
        try:
            current, others = await asyncio.to_thread(exchange, worker, members)
        except Exception:
            logger.exception("Worker exchange failed")
            live.set_remote([])
            continue
        live.set_remote(others)
        changed = {
            name for name, value in current.items() if counters.get(name) != value
        }
        counters = current
        if changed:
            live.invalidate(changed)


@asynccontextmanager
async def shared_events():
    if engine.dialect.name != "postgresql":
        yield
        return
    worker = uuid4().hex
    counters, others = await asyncio.to_thread(exchange, worker, [])
    live.set_remote(others)
    stop = asyncio.Event()
    task = asyncio.create_task(poll(worker, counters, stop))
    try:
        yield
    finally:
        stop.set()
        await task
        live.set_remote([])
        await asyncio.to_thread(retire, worker)
