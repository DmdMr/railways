"""Plan requests table (форма плана цехов на собрании)."""

from alembic import op

revision = "003_plan_requests"
down_revision = "002_workers"


def upgrade():
    op.execute(
        "CREATE TABLE IF NOT EXISTS wagon_plan_requests "
        "(_id varchar PRIMARY KEY, data jsonb NOT NULL)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_plan_station_date ON wagon_plan_requests "
        "((data->>'station'), (data->>'work_date'))"
    )


def downgrade():
    op.execute("DROP TABLE IF EXISTS wagon_plan_requests")
