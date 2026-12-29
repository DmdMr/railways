"""Postgres journal indexes and relational keys. Preserve legacy JSON writes."""

from alembic import op

revision = "001_journal"
down_revision = None


def upgrade():
    for table in (
        "users",
        "sessions",
        "app_settings",
        "activity_logs",
        "wagon_events",
        "wagon_journal",
    ):
        op.execute(
            f"CREATE TABLE IF NOT EXISTS {table} (_id varchar PRIMARY KEY, data jsonb NOT NULL)"
        )
    op.execute("CREATE TABLE journal_stations (name text PRIMARY KEY)")
    op.execute("""
        ALTER TABLE wagon_journal
        ADD COLUMN station_name text REFERENCES journal_stations(name),
        ADD COLUMN shift_day date,
        ADD COLUMN started text
    """)
    op.execute("""
        CREATE FUNCTION journal_keys() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            NEW.station_name := coalesce(NEW.data->>'station', 'Восточная');
            NEW.shift_day := CAST(NEW.data->>'work_date' AS date);
            NEW.started := coalesce(NEW.data->>'start_at', '');
            IF NOT EXISTS (SELECT FROM journal_stations WHERE name = NEW.station_name) THEN
                INSERT INTO journal_stations(name) VALUES (NEW.station_name) ON CONFLICT DO NOTHING;
            END IF;
            RETURN NEW;
        END $$
    """)
    op.execute("""
        CREATE TRIGGER journal_keys_before BEFORE INSERT OR UPDATE ON wagon_journal
        FOR EACH ROW EXECUTE FUNCTION journal_keys()
    """)
    op.execute("UPDATE wagon_journal SET data = data")
    op.execute("""
        ALTER TABLE wagon_journal ALTER station_name SET NOT NULL,
        ALTER shift_day SET NOT NULL, ALTER started SET NOT NULL
    """)
    op.execute(
        "CREATE INDEX journal_by_shift ON wagon_journal (shift_day, started, _id)"
    )
    op.execute(
        "CREATE INDEX journal_by_station ON wagon_journal (station_name, shift_day, started, _id)"
    )


def downgrade():
    op.execute("DROP TRIGGER journal_keys_before ON wagon_journal")
    op.execute("DROP FUNCTION journal_keys()")
    op.execute(
        "ALTER TABLE wagon_journal DROP COLUMN station_name, DROP COLUMN shift_day, DROP COLUMN started"
    )
    op.execute("DROP TABLE journal_stations")
