"""Keyset pagination with station access enforced on every request."""

import json
from contextlib import nullcontext
from datetime import date

from fastapi import HTTPException
from sqlalchemy import Date, String, column, func, select, tuple_

from .database import engine, journal


def query_entries(allowed, station, since, until, filters=None, table=None):
    pg = engine.dialect.name == "postgresql"
    model = table if table is not None else journal
    data = model.c.data
    if pg and model is journal:
        site = column("station_name", String)
        day = column("shift_day", Date)
        start = column("started", String)
    else:
        site = func.coalesce(data["station"].as_string(), "Восточная")
        day = data["work_date"].as_string()
        start = func.coalesce(data["start_at"].as_string(), "")
    uid = model.c._id
    stmt = select(uid, data, day, start).execution_options(journal_operation="journal")
    if allowed is not None:
        stmt = stmt.where(site.in_(allowed if allowed else ["__none__"]))
    if station is not None:
        stmt = stmt.where(site == station)
    if since:
        stmt = stmt.where(day >= (since if pg else since.isoformat()))
    if until:
        stmt = stmt.where(day <= (until if pg else until.isoformat()))
    for key, value in (filters or {}).items():
        if value is not None:
            stmt = stmt.where(data[key].as_string() == value)
    return stmt, site, day, start


def read_entries(
    allowed, station, since, until, cursor, limit, filters=None, connection=None
):
    stmt, _, day, start = query_entries(allowed, station, since, until, filters)
    uid = journal.c._id
    pg = engine.dialect.name == "postgresql"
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
    with (
        nullcontext(connection) if connection is not None else engine.connect()
    ) as conn:
        rows = conn.execute(stmt).all()
    next_cursor = None
    if limit and len(rows) > limit:
        rows.pop()
        key, _, dt, at = rows[-1]
        next_cursor = json.dumps([str(dt), at, key])
    items = [{**doc, "_id": key} for key, doc, _, _ in rows]
    return {"items": items, "next_cursor": next_cursor} if limit else items
