# Stage 2.5 · PostgreSQL and operational checks

This release leaves SQLite as the default. PostgreSQL requires revision 002_workers before starting the API. SQLite users can continue with one Uvicorn process. A Git pull never migrates the local database.

## Check the update on macOS

Stop the API with Ctrl+C. From the project directory, check that your work is saved and you are on feature/stage1-postgres before pulling.

    git status --short --branch
    git pull --ff-only
    source .venv/bin/activate
    python -m pip install -r requirements-test.txt
    python -m backend.app.db.database
    python backup.py
    python smoke.py
    python live_smoke.py

Save the exact snapshot path printed by backup.py. Keep a second, protected copy off the Mac. Both smoke tests use temporary SQLite files. For local SQLite use python -m uvicorn backend.app.main:app --workers 1.

## Rehearse on a local PostgreSQL test instance

If using Homebrew and no other PostgreSQL service on the same port, one setup is

    brew install postgresql@16
    brew services start postgresql@16
    export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
    export PGHOST=127.0.0.1 PGPORT=5432 PGUSER="$(whoami)"
    psql -d postgres -c 'select version()'
    python postgres_check.py

Confirm the server and PG variables point at your test instance. This test uses libpq PG variables independently of DATABASE_URL. It needs the postgres maintenance database and permission to create test databases. It creates and drops only its own random databases. Never use a production cluster for the benchmark. If authentication is required, use a private pgpass file. A password in a connection URL must be URL-encoded.

The test launches two loopback Uvicorn processes, verifies real authentication, SSE, access revocation, stale edits and restoration. It then runs short bursts of 25, 50 and 100 concurrent HTTP sessions with five sequential requests per session. Each group uses 40% journal pages, 20% open tasks, 20% summaries and 20% inserts. The fixture has 4,380 synthetic closed rows at one station. The burst uses seeded authenticated sessions. No interactive browser rendering, live subscriber fan-out, password hashing or sustained soak is measured in that phase. Use --rounds 50 for a longer run. The test checks expected writes and restores a real pg_dump archive into another database, comparing journal, user and history counts.

## Local cutover from SQLite

Stop all writers and take a fresh snapshot. Leave the original SQLite file unchanged. Keep the temporary DATABASE_URL in this shell until validation is complete. The example assumes your local role can create a database and connect to it.

    createdb railways
    export DATABASE_URL="postgresql+psycopg://$(whoami)@127.0.0.1:5432/railways"
    python -m alembic upgrade head
    python -m alembic current
    python migrate.py "/absolute/path/to/the-snapshot.db"
    python -m uvicorn backend.app.main:app --workers 2

If createdb reports that the database already exists, stop and use a fresh database name in both commands. migrate.py requires empty target tables, takes exclusive locks and skips sessions. It copies users, settings, journal rows, audit records and version snapshots in one transaction. Invalid dates, invalid integer counts and duplicate unique keys can abort the migration. Fix the source copy before retrying. For an existing PostgreSQL deployment, back up first, stop all workers, run Alembic only, and allow downtime for the table rewrite and index builds.

Sign in again and compare station counts, totals, roles, open tasks and historical reports before allowing edits. To keep PostgreSQL, set DATABASE_URL in backend/app/.env, unset the shell override and verify python -m backend.app.db.database in a new terminal. Before accepting new writes, rollback means stopping the server, removing the new URL and starting one SQLite worker. Once PostgreSQL has new writes, reconcile them before any rollback. Do not deploy with a superuser account.

## Backups

Run python backup.py for a single backup. The default directory is ~/RailwaysBackups. SQLite uses the online backup API and integrity_check. PostgreSQL requires pg_dump and pg_restore in PATH and checks the archive directory. The transient worker table's data is excluded. Archives contain private information including sessions. Restrict access, encrypt storage, rotate and keep off-host copies. Custom PostgreSQL URL query options require backup.sh with matching PG variables.

On macOS, after persisting your configuration in backend/app/.env, run python backup.py --daily to take a first snapshot and install a per-user 02:15 LaunchAgent. Use python backup.py --remove to stop it. This depends on a logged-in account, a stable project path and macOS permissions. Downloads may be protected. Check ~/RailwaysBackups/error.log and verify that new archives appear. No automatic deletion or off-host replication is enabled. Test restores regularly into an empty separate database.

## Worker model

PostgreSQL statement triggers advance station counters inside the journal transaction. Workers check counters and exchange presence once a second. Crashed leases expire after 15 seconds. Each process has its own pool, default 5 connections plus 2 overflow. Two processes may use 14 pooled connections in total. Allow additional capacity for maintenance. Reference data changes still warrant a manual refresh on other workers. Test with actual users, reverse proxy timeouts and active SSE clients before shared rollout.
