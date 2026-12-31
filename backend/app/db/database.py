import asyncio
import json
import logging
import os
import re
import uuid
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from time import perf_counter

from dotenv import load_dotenv
from sqlalchemy import (
    JSON,
    Column,
    Index,
    MetaData,
    String,
    Table,
    create_engine,
    event,
    func,
    select,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.schema import CreateIndex

BASE = Path(__file__).resolve().parents[1]
load_dotenv(BASE / ".env")
URL = os.getenv("DATABASE_URL")
if not URL:
    (BASE / "data").mkdir(exist_ok=True)
    URL = f"sqlite:///{BASE / 'data' / 'wagon_app.db'}"
URL = URL.replace("postgresql://", "postgresql+psycopg://", 1)


def encode(value):
    if isinstance(value, date):
        return value.isoformat()
    raise TypeError(type(value).__name__)


pool = {}
if URL.startswith("postgresql"):
    pool = dict(
        pool_size=int(os.getenv("DB_POOL_SIZE", "5")),
        max_overflow=int(os.getenv("DB_MAX_OVERFLOW", "2")),
        pool_timeout=10,
        pool_recycle=1800,
    )
engine = create_engine(
    URL,
    **pool,
    pool_pre_ping=True,
    json_serializer=lambda v: json.dumps(v, default=encode),
)
metadata = MetaData()


def table(name):
    return Table(
        name,
        metadata,
        Column("_id", String, primary_key=True),
        Column("data", JSON().with_variant(JSONB, "postgresql"), nullable=False),
    )


users = table("users")
sessions = table("sessions")
settings = table("app_settings")
activity = table("activity_logs")
journal = table("wagon_journal")
plan_requests = table("wagon_plan_requests")
audit = table("wagon_events")
versions = table("wagon_versions")
Index(
    "ix_versions_entry_time",
    versions.c.data["entry_id"].as_string(),
    versions.c.data["at"].as_string(),
)

for model, key in [(users, "username_lower"), (sessions, "session_id")]:
    Index(f"uq_{model.name}_{key}", model.c.data[key].as_string(), unique=True)
Index(
    "ix_station_date",
    journal.c.data["station"].as_string(),
    journal.c.data["work_date"].as_string(),
)
Index("ix_events_time", audit.c.data["created_at"].as_string())
Index(
    "ix_plan_station_date",
    plan_requests.c.data["station"].as_string(),
    plan_requests.c.data["work_date"].as_string(),
)


def _migrations_root():
    from pathlib import Path

    return Path(__file__).resolve().parents[3] / "migrations"


def _expected_revisions():
    """Ordered revision ids from migrations/versions (base -> head)."""
    from alembic.script import ScriptDirectory

    directory = ScriptDirectory(str(_migrations_root()))
    return [rev.revision for rev in directory.walk_revisions()][::-1]


def _apply_missing_migrations(current):
    """Bring the PostgreSQL schema up to alembic head automatically.

    Safe on legacy databases stamped at an older head (e.g. '002_workers'):
    alembic executes only revisions newer than the stamped one, and every
    script guards its DDL with IF NOT EXISTS / idempotent statements.
    Unknown future revisions are skipped so a new app build never crashes
    against a database that was migrated by a different branch.
    """
    from alembic import command
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    root = str(_migrations_root())
    config = Config()
    config.set_main_option("script_location", root)
    directory = ScriptDirectory.from_config(config)
    known = {rev.revision for rev in directory.walk_revisions()}
    if current is not None and current not in known:
        return  # DB was migrated by a newer/other build; leave it alone
    target = "head"
    if current is not None:
        ordered = [rev.revision for rev in directory.walk_revisions()][::-1]
        rest = ordered[ordered.index(current) + 1 :]
        if not rest:
            return
        target = rest[-1]
    connection = engine.connect()
    try:
        command.upgrade(config, target)
        connection.commit()
    finally:
        connection.close()


def init_db():
    if engine.dialect.name == "postgresql":
        from alembic.migration import MigrationContext

        with engine.connect() as conn:
            current = MigrationContext.configure(conn).get_current_revision()
        _apply_missing_migrations(current)
        return
    metadata.create_all(engine)
    # New tables added after the last alembic revision (e.g. a local dev DB
    # stamped at an older head) must exist even on SQLite; create_all is safe
    # for Postgres too, but there we rely on migrations only.
    with engine.begin() as conn:
        for t in metadata.tables.values():
            t.create(bind=conn, checkfirst=True)
            for index in t.indexes:
                conn.execute(CreateIndex(index, if_not_exists=True))


def _condition_value(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def conditions(t, query):
    for key, value in query.items():
        col = t.c._id if key == "_id" else t.c.data[key].as_string()
        if isinstance(value, dict):
            if "$ne" in value:
                yield col != _condition_value(value["$ne"])
            elif "$gt" in value:
                yield col > _condition_value(value["$gt"])
            elif "$lt" in value:
                yield col < _condition_value(value["$lt"])
            elif "$in" in value:
                yield func.coalesce(col, "Восточная").in_(value["$in"])
            else:
                raise ValueError(key)
        elif isinstance(value, bool):
            yield t.c.data[key].as_boolean() == value
        else:
            yield col == _condition_value(value)


@dataclass
class InsertOneResult:
    inserted_id: str


class Cursor:
    def __init__(self, t, query):
        self.table = t
        self.statement = select(t).where(*conditions(t, query))

    def sort(self, key, direction):
        col = self.table.c.data[key].as_string()
        self.statement = self.statement.order_by(col.desc() if direction < 0 else col)
        return self

    def limit(self, n):
        self.statement = self.statement.limit(n)
        return self

    def read(self):
        with engine.connect() as conn:
            return [{**data, "_id": uid} for uid, data in conn.execute(self.statement)]

    async def __aiter__(self):
        for row in await asyncio.to_thread(self.read):
            yield row


class Collection:
    def __init__(self, model):
        self.table = model

    def find(self, query=None, projection=None):
        return Cursor(self.table, query or {})

    async def find_one(self, query, projection=None):
        async for row in self.find(query).limit(1):
            return row
        return None

    async def count_documents(self, query, limit=None):
        return len(await asyncio.to_thread(self.find(query).limit(limit).read))

    async def insert_one(self, doc):
        return InsertOneResult((await self.insert_many([doc]))[0])

    async def insert_many(self, docs):
        rows = []
        for doc in docs:
            data = dict(doc)
            rows.append(dict(_id=data.pop("_id", uuid.uuid4().hex), data=data))

        def save():
            if rows:
                with engine.begin() as conn:
                    for offset in range(0, len(rows), 500):
                        batch = rows[offset : offset + 500]
                        conn.execute(self.table.insert(), batch)
                        if self.table is journal:
                            conn.execute(
                                versions.insert(),
                                [
                                    snapshot(
                                        r["_id"],
                                        r["data"],
                                        r["data"].get("created_by", "—"),
                                        "Создание",
                                    )
                                    for r in batch
                                ],
                            )

        await asyncio.to_thread(save)
        return [r["_id"] for r in rows]

    async def update_one(self, query, update):
        t = self.table

        def save():
            with engine.begin() as conn:
                row = conn.execute(
                    select(t).where(*conditions(t, query)).limit(1).with_for_update()
                ).first()
                if not row:
                    return False
                uid, data = row
                for path, value in update["$set"].items():
                    parts = path.split(".")
                    target = data
                    for part in parts[:-1]:
                        target = target.setdefault(part, {})
                    target[parts[-1]] = value
                data.pop("_id", None)
                conn.execute(t.update().where(t.c._id == uid).values(data=data))
                return True

        return await asyncio.to_thread(save)

    async def delete_many(self, query):
        t = self.table

        def remove():
            with engine.begin() as conn:
                return conn.execute(t.delete().where(*conditions(t, query))).rowcount

        return await asyncio.to_thread(remove)

    delete_one = delete_many  # callers use unique keys only

    def delete_many_sync(self, query):
        """Синхронная версия delete_many для фоновой очистки (без event loop)."""
        t = self.table
        with engine.begin() as conn:
            return conn.execute(t.delete().where(*conditions(t, query))).rowcount


users_collection = Collection(users)
sessions_collection = Collection(sessions)
app_settings_collection = Collection(settings)
activity_logs_collection = Collection(activity)
wagon_journal_collection = Collection(journal)
plan_requests_collection = Collection(plan_requests)
events = Collection(audit)


def change_plan_request(existing, revision, fields, actor, action):
    """Обновление/удаление заявки плана версий не требует: история в самой заявке."""
    uid = existing["_id"]
    condition = (
        plan_requests.c._id == uid,
        func.coalesce(plan_requests.c.data["revision"].as_string(), "0") == revision,
    )
    with engine.begin() as conn:
        if fields is None:
            stmt = plan_requests.delete()
        else:
            fields.pop("_id", None)
            fields["revision"] = uuid.uuid4().hex
            history_items = list(existing.get("history", []))
            history_items.append(
                {
                    "at": datetime.now(timezone.utc).isoformat(),
                    "actor": actor,
                    "action": action,
                }
            )
            fields["history"] = history_items[-50:]
            stmt = plan_requests.update().values(data=fields)
        return conn.execute(stmt.where(*condition)).rowcount == 1


def snapshot(uid, data, actor, action):
    return dict(
        _id=uuid.uuid4().hex,
        data=dict(
            entry_id=uid,
            record={k: v for k, v in data.items() if k != "_id"},
            actor=actor,
            action=action,
            at=datetime.now(timezone.utc).isoformat(),
        ),
    )


def history(uid, station):
    stmt = (
        select(versions.c.data)
        .where(
            versions.c.data["entry_id"].as_string() == uid,
            func.coalesce(versions.c.data["record"]["station"].as_string(), "Восточная")
            == station,
        )
        .order_by(versions.c.data["at"].as_string().desc())
        .limit(50)
    )
    with engine.connect() as conn:
        return list(conn.scalars(stmt))


def change_entry(existing, revision, fields, actor, action, *, connection=None):
    """Write the revision and history in one transaction. A lost race writes neither."""
    uid = existing["_id"]
    condition = (
        journal.c._id == uid,
        func.coalesce(journal.c.data["revision"].as_string(), "0") == revision,
    )
    with nullcontext(connection) if connection is not None else engine.begin() as conn:
        if fields is None:
            stmt = journal.delete()
        else:
            fields.pop("_id", None)
            fields["revision"] = uuid.uuid4().hex
            stmt = journal.update().values(data=fields)
        if conn.execute(stmt.where(*condition)).rowcount != 1:
            return False
        # Include a baseline for pre-upgrade records and station renames.
        latest = conn.scalar(
            select(versions.c.data)
            .where(versions.c.data["entry_id"].as_string() == uid)
            .order_by(versions.c.data["at"].as_string().desc())
            .limit(1)
        )
        if not latest or latest["record"].get("revision", "0") != revision:
            conn.execute(
                versions.insert(),
                snapshot(
                    uid,
                    existing,
                    existing.get("updated_by") or existing.get("created_by", "—"),
                    "Исходная версия",
                ),
            )
        conn.execute(
            versions.insert(), snapshot(uid, fields or existing, actor, action)
        )
        return True


def rename_station(old, new):
    with engine.begin() as conn:
        refs = conn.scalar(
            select(settings.c.data)
            .where(settings.c._id == "wagon_refs")
            .with_for_update()
        )
        stations = (refs or {}).get("stations", {})
        if old not in stations or new in stations:
            return None
        refs["stations"] = {new if k == old else k: v for k, v in stations.items()}
        conn.execute(
            settings.update().where(settings.c._id == "wagon_refs").values(data=refs)
        )
        rows = conn.execute(
            select(journal)
            .where(journal.c.data["station"].as_string() == old)
            .with_for_update()
        ).all()
        for uid, data in rows:
            data.update(station=new, revision=uuid.uuid4().hex)
            conn.execute(journal.update().where(journal.c._id == uid).values(data=data))
        for uid, data in conn.execute(select(users).with_for_update()).all():
            permissions = data.get("permissions", {}).get("stations", {})
            if old in permissions:
                permissions[new] = permissions.pop(old)
                conn.execute(users.update().where(users.c._id == uid).values(data=data))
        return refs["stations"]


# Do not log SQL parameters, document payloads or database URLs.

slow_ms = int(os.getenv("DB_SLOW_MS", "250"))
last_warning = {}


@event.listens_for(engine, "before_cursor_execute")
def begin_query(conn, cursor, statement, parameters, context, executemany):
    context.journal_started = perf_counter()


@event.listens_for(engine, "after_cursor_execute")
def finish_query(conn, cursor, statement, parameters, context, executemany):
    elapsed = 1000 * (perf_counter() - context.journal_started)
    if slow_ms > 0 and elapsed >= slow_ms:
        operation = context.execution_options.get("journal_operation")
        if not operation:
            match = re.search(r"\b(?:FROM|INTO|UPDATE)\s+([a-z_]+)", statement, re.I)
            table = (
                match.group(1)
                if match and match.group(1) in metadata.tables
                else "other"
            )
            operation = statement.split()[0].upper() + "." + table
        now = perf_counter()
        if now - last_warning.get(operation, -10) < 10:
            return
        last_warning[operation] = now
        logging.getLogger("uvicorn.error").warning(
            "Slow query on %s (%s) %.1f ms",
            engine.dialect.name,
            operation,
            elapsed,
        )


if __name__ == "__main__":
    print(engine.dialect.name)
