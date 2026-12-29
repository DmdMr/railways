# Stage 2 · SQLite collaboration
For PostgreSQL multi-worker deployment and current migration commands, see [STAGE25.md](STAGE25.md). The single-worker instructions below apply to SQLite.

Run one Uvicorn worker on one host. All users must open the same server. Separate copies of the SQLite file or several workers will not share presence or change events. Do not put the SQLite database on a network share.

## Local update

Stop the existing server. Use the project directory and activate the existing virtual environment.

    source .venv/bin/activate
    git status --short --branch
    git pull --ff-only origin feature/stage1-postgres
    python -m pip install -r requirements-test.txt
    python smoke.py
    python live_smoke.py

Use the pull command above only on the feature/stage1-postgres branch. Both tests use temporary SQLite files. The live test opens a temporary loopback port. For the default local SQLite path, create a backup before starting the updated server.

    python -c 'import sqlite3,time; from pathlib import Path; p=Path("backend/app/data/wagon_app.db").resolve(); src=sqlite3.connect(p.as_uri()+"?mode=ro",uri=True); dest=sqlite3.connect(p.with_name("backup-"+str(time.time_ns())+".db")); src.backup(dest); dest.close(); src.close()'
    python -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000 --workers 1

This address is for testing on the same machine. Refresh the browser cache after updating. For shared deployment use a reverse proxy with HTTPS, SSE buffering disabled and a read timeout above 35 seconds. The SSE endpoint is /api/wagon/live. PostgreSQL workers share presence and journal changes from migration 002_workers onward.

## Manual checks

1. Sign into two browser profiles with different users who can edit the same station. Hover over the station user count to see names.
2. Open an existing record in both windows. The editing indicator is advisory. Save in the first window. The other window should highlight the updated row and preserve its open draft.
3. Save the stale draft. Select the fields to carry forward in the comparison dialog, review the merged form, then save again. Version checks apply again on every save.
4. Open История. Inspect an earlier snapshot, then restore it if appropriate. Restoration uses the normal update endpoint, requires edit rights, respects date restrictions and creates another version. View-only users can read history.
5. Disconnect and reconnect a tab. On reconnection the journal reloads its selected pages, open tasks and counters. Open analytics also refreshes. Client notifications contain no row contents. After station permissions change the server rechecks the session on journal events and on a 15-second timer.

## Storage and limits

Startup creates wagon_versions and its index automatically. Journal writes and version snapshots share a transaction. The audit log remains separate. Existing rows get a baseline on their first edit. Pre-upgrade changes cannot be reconstructed. The dialog shows up to 50 snapshots for the current station name. Changing station names can hide older snapshots. Deleted rows do not have a restore screen. Copies of edited and deleted records remain in the database. Define retention before production use.

Notifications are in-process and transient. Direct SQL changes made outside the application do not publish events. Reconnect triggers a fresh read. Keep the server running without automatic reload for shared sessions. Stage 2 has not been load-tested for 100 users.
