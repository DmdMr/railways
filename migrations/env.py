from alembic import context
from backend.app.db.database import engine

if engine.dialect.name != "postgresql":
    raise RuntimeError("Set DATABASE_URL to PostgreSQL. SQLite needs no upgrade.")
with engine.begin() as connection:
    context.configure(connection=connection)
    context.run_migrations()
