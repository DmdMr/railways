"""Keyset pagination with station access enforced on every request."""

import json
from datetime import date

from fastapi import HTTPException
from sqlalchemy import Date, String, column, func, select, tuple_

from .database import engine, journal


def read_entries(allowed, station, since, until, cursor, limit):
    pg = engine.dialect.name == "postgresql"
    data = journal.c.data
    if pg:
        site = column("station_name", String)
        day = column("shift_day", Date)
        start = column("started", String)
    else:
        site = func.coalesce(data["station"].as_string(), "Восточная")
        day = data["work_date"].as_string()
        start = func.coalesce(data["start_at"].as_string(), "")
    uid = journal.c._id
    stmt = select(uid, data, day, start)
    if allowed is not None:
        stmt = stmt.where(site.in_(allowed))
    if station is not None:
        stmt = stmt.where(site == station)
    if since:
        stmt = stmt.where(day >= (since if pg else since.isoformat()))
    if until:
        stmt = stmt.where(day <= (until if pg else until.isoformat()))
    if cursor is not None:
        try:
            parts = json.loads(cursor)
            if (
                not isinstance(parts, list)
                or len(parts) != 3
                or not all(isinstance(v, str) for v in parts)
            ):
                raise ValueError
            stamp = date.fromisoformat(parts[0])
        except (ValueError, RecursionError) as exc:
            raise HTTPException(422, "Invalid cursor") from exc
        stmt = stmt.where(
            tuple_(day, start, uid) < (stamp if pg else parts[0], *parts[1:])
        )
    stmt = stmt.order_by(day.desc(), start.desc(), uid.desc())
    if limit:
        stmt = stmt.limit(limit + 1)
    with engine.connect() as conn:
        rows = conn.execute(stmt).all()
    next_cursor = None
    if limit and len(rows) > limit:
        rows.pop()
        key, _, dt, at = rows[-1]
        next_cursor = json.dumps([str(dt), at, key])
    items = [{**doc, "_id": key} for key, doc, _, _ in rows]
    return {"items": items, "next_cursor": next_cursor} if limit else items
