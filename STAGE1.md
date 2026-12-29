# Stage 1 rollout
Current PostgreSQL procedure and benchmark details are in [STAGE25.md](STAGE25.md).

Use a separate checkout and a test database first. Run commands from the repository root with the virtual environment active.

    python -m pip install -r requirements-test.txt
    python smoke.py

SQLite remains available without DATABASE_URL. No Alembic upgrade is needed for SQLite. smoke.py always uses a disposable SQLite file.

## PostgreSQL

Stop writers and take a tested backup first. Configure DATABASE_URL in backend/app/.env for a dedicated PostgreSQL database. For an existing PostgreSQL journal, allow a maintenance window for the backfill and index creation. Invalid work dates abort the upgrade. Run once before starting any workers or running migrate.py.

    python -m alembic upgrade head
    python -m alembic current

For an empty PostgreSQL target only, run python migrate.py /absolute/path/to/wagon_app.db against an offline backup. Compare counts and totals by station and shift before cutover. Never import over existing data. Start with python -m uvicorn backend.app.main:app. Roll back application code first if needed. The added columns and trigger support the old JSON writes. To remove those additions after stopping workers, use python -m alembic downgrade base from this branch. Keep the backup until verified.

PostgreSQL stores station, shift date and start sort key alongside the JSON payload. A trigger keeps those fields synchronized for legacy writers. journal_stations is a lookup of historical names, not the authoritative permission list. Full normalization of users, reference data and metrics remains pending. DB_POOL_SIZE defaults to 5 and DB_MAX_OVERFLOW to 2 per worker. Budget all workers together.

## API and client

GET /api/wagon/entries?limit=150&since=2026-01-01&until=2026-01-31 accepts optional station and inclusive dates. Pass next_cursor back as the URL-encoded cursor with the same filters and limit (1–1000). Omit limit for the legacy array response. Pages are independent reads, not a frozen snapshot. The journal initially requests the latest 150 rows for the selected station. Select a date range and apply workshop, front or status filters to narrow it. Load additional pages on demand. Individual writes refresh the current filters from page one. Other users’ changes require a refresh. Reload cached JavaScript after updating.

## Stage 1.5

Run python -m backend.app.db.database from the project root using the same environment as the server. It prints the configured dialect without opening a connection. Check the Journal database line in the Uvicorn startup log to confirm the running process. This update adds no migration beyond 001_journal.

- /api/wagon/summary aggregates all matching records. /api/wagon/open-tasks uses station only, independent of dates. All open tasks are loaded to preserve deadline alerts.
- /api/wagon/analytics groups rows by station and workshop and counts delay reasons. Reports run when the analytics tab opens. The client calculates percentages from aggregate counts.
- /api/wagon/export supports fmt=xlsx or fmt=csv. Journal exports require station. Use report=true for grouped analytics. Exports run synchronously in worker threads, spool large files to temporary storage and require export permission. Report exports also require analytics access.
- DB_SLOW_MS sets the SQL execution warning threshold in milliseconds (default 250, 0 disables). Timings exclude result fetching and rendering. Review slow warnings and endpoint response times before increasing the worker count.

## Scheduled PostgreSQL backups

Install PostgreSQL client tools on the backup host. Use a protected pgpass file and private storage outside the checkout. Set PGDATABASE, PGHOST, PGUSER, PGPORT and BACKUP_DIR explicitly for the backup process. The script ignores DATABASE_URL. Test with sh backup.sh. Configure cron with absolute paths and the correct client PATH, for example

    PATH=/usr/local/bin:/usr/bin:/bin
    15 2 * * * PGHOST=localhost PGPORT=5432 PGDATABASE=railways PGUSER=backup BACKUP_DIR=/private/backups/railways /bin/sh /srv/railways/backup.sh

The job is not automatically installed. Monitor failures, rotate archives and copy them off-host. Listing an archive only checks its directory. Regularly verify a full restore into an empty isolated database with pg_restore --exit-on-error --no-owner -d railways_restore FILE.dump and compare counts and reports.
