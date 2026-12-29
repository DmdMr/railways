"""Run in a separate process on a disposable database."""

import os
import secrets
import tempfile
from pathlib import Path

tmp = tempfile.TemporaryDirectory()
pw = secrets.token_urlsafe()
os.environ.update(
    DATABASE_URL=f"sqlite:///{Path(tmp.name) / 'test.db'}",
    BOOTSTRAP_ADMIN_USERNAME="tester",
    BOOTSTRAP_ADMIN_PASSWORD=pw,
)

from fastapi.testclient import TestClient

from backend.app.main import app

with TestClient(app) as c:
    base = "/api/wagon"
    assert c.get("/").status_code == 200
    assert c.get(base + "/entries").status_code == 401
    assert (
        c.post("/api/auth/login", json=dict(username="tester", password=pw)).status_code
        == 200
    )
    assert c.get(base + "/refs").status_code == 200
    row = dict(
        work_date="2026-01-01",
        workshop="test",
        front="F",
        schedule_time="10:00-11:00",
        start_at="",
    )
    url = base + "/entries"
    uid = c.post(url, json=row).json()["_id"]
    item = url + "/" + uid
    assert c.put(item, json=row).status_code == 428
    h = {"X-Revision": "0"}
    assert c.put(item, json=row, headers=h).status_code == 200
    assert c.put(item, json=row, headers=h).status_code == 409
    assert c.delete(item, headers=h).status_code == 409
    h["X-Revision"] = c.get(url).json()[0]["revision"]
    assert c.delete(item, headers=h).status_code == 200
    post = base + "/import-excel/commit"
    assert c.post(post, json={"rows": [row, {}]}).status_code == 422
    assert c.get(url).json() == []
    assert c.post(post, json={"rows": [row, row]}).json()["inserted"] == 2
    assert len(c.get(base + "/audit-logs").json()) == 4
    assert c.get("/api/users").status_code == 200
    from concurrent.futures import ThreadPoolExecutor
    from io import BytesIO
    from openpyxl import Workbook

    book = Workbook()
    book.active.append(["Дата", "Цех", "Фронт", "Время по графику", "Начало"])
    book.active.append(["01.01.2026", "test", "F", "10:00-11:00", "01.01.2026 10:00"])
    stream = BytesIO()
    book.save(stream)
    response = c.post(
        base + "/import-excel/preview",
        data={"station": "Восточная"},
        files={"file": ("test.xlsx", stream.getvalue())},
    )
    assert response.status_code == 200, response.text
    item = url + "/" + c.get(url).json()[0]["_id"]

    def update(number):
        return c.put(
            item, json={**row, "plan_wagons": number}, headers={"X-Revision": "0"}
        ).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(update, [1, 2])) == [200, 409]
    page = c.get(url, params={"limit": 1}).json()
    assert page["next_cursor"]
    second = c.get(url, params={"limit": 1, "cursor": page["next_cursor"]}).json()
    assert second["next_cursor"] is None
    assert second["items"][0]["_id"] != page["items"][0]["_id"]
    assert c.get(url, params={"station": "missing"}).json() == []
    assert c.get(url, params={"since": "2026-01-02"}).json() == []
    assert c.get(url, params={"limit": 10, "cursor": "bad"}).status_code == 422
    assert c.get(url, params={"limit": 1001}).status_code == 422
    print("OK")
