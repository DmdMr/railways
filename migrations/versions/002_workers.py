"""PostgreSQL worker leases, station change counters and journal indexes."""

from alembic import op

revision = "002_workers"
down_revision = "001_journal"


def upgrade():
    op.execute(
        "CREATE TABLE IF NOT EXISTS wagon_versions (_id varchar PRIMARY KEY, data jsonb NOT NULL)"
    )
    op.execute("""ALTER TABLE wagon_journal
        ADD COLUMN schedule_ok boolean GENERATED ALWAYS AS ((data->>'on_schedule') = 'Да') STORED,
        ADD COLUMN time_ok boolean GENERATED ALWAYS AS ((data->>'time_status') = 'Выполнено') STORED,
        ADD COLUMN planned integer GENERATED ALWAYS AS (CAST(NULLIF(data->>'plan_wagons','') AS integer)) STORED,
        ADD COLUMN actual integer GENERATED ALWAYS AS (CAST(NULLIF(data->>'fact_wagons','') AS integer)) STORED""")
    # Existing installations may already have these from the old startup routine.
    for name, table, column, unique in [
        ("uq_users_username_lower", "users", "username_lower", "UNIQUE"),
        ("uq_sessions_session_id", "sessions", "session_id", "UNIQUE"),
        ("ix_events_time", "wagon_events", "created_at", ""),
    ]:
        op.execute(
            f"CREATE {unique} INDEX IF NOT EXISTS {name} ON {table} ((data->>'{column}'))"
        )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_versions_entry_time ON wagon_versions ((data->>'entry_id'), (data->>'at'))"
    )
    op.execute("CREATE INDEX ix_live_session_owner ON sessions ((data->>'user_id'))")
    op.execute("""CREATE INDEX ix_journal_open ON wagon_journal
        (station_name, shift_day, started, _id)
        WHERE btrim(coalesce(data->>'end_at','')) = ''""")
    op.execute(
        "ALTER TABLE journal_stations ADD COLUMN change_no bigint NOT NULL DEFAULT 0"
    )
    op.execute("""CREATE UNLOGGED TABLE journal_workers (
        worker text PRIMARY KEY, members jsonb NOT NULL, seen timestamptz NOT NULL)""")
    # Each statement increments once per affected station, including both sides of a move.
    for action, refs, source in [
        ("insert", "NEW TABLE AS added", "SELECT station_name FROM added"),
        ("delete", "OLD TABLE AS removed", "SELECT station_name FROM removed"),
        (
            "update",
            "OLD TABLE AS removed NEW TABLE AS added",
            "SELECT station_name FROM removed UNION SELECT station_name FROM added",
        ),
    ]:
        op.execute(f"""CREATE FUNCTION mark_{action}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            UPDATE journal_stations SET change_no = change_no + 1 WHERE name IN ({source});
            RETURN NULL;
        END $$""")
        op.execute(f"""CREATE TRIGGER changed_{action} AFTER {action} ON wagon_journal
            REFERENCING {refs} FOR EACH STATEMENT EXECUTE FUNCTION mark_{action}()""")


def downgrade():
    for action in ("insert", "delete", "update"):
        op.execute(f"DROP TRIGGER changed_{action} ON wagon_journal")
        op.execute(f"DROP FUNCTION mark_{action}()")
    op.execute("DROP TABLE journal_workers")
    op.execute(
        "ALTER TABLE wagon_journal DROP COLUMN schedule_ok, DROP COLUMN time_ok, DROP COLUMN planned, DROP COLUMN actual"
    )
    op.execute("ALTER TABLE journal_stations DROP COLUMN change_no")
    op.execute("DROP INDEX ix_journal_open")
    op.execute("DROP INDEX ix_live_session_owner")
    # Preserve historical snapshots and indexes used by the previous app.
