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
    from unittest import TestCase

    with TestCase().assertLogs("backend.errors", level="WARNING"):
        assert c.get(url, params={"limit": 1001}).status_code == 422
    from openpyxl import load_workbook

    filters = {
        "station": "Восточная",
        "workshop": "test",
        "since": "2026-01-01",
        "until": "2026-01-01",
    }
    more = {**row, "reason_schedule": "late", "plan_wagons": 3, "front": "=1+1"}
    assert c.post(post, json={"rows": [more] * 151}).json()["inserted"] == 151
    assert len(c.get(url, params={**filters, "limit": 150}).json()["items"]) == 150
    total = c.get(base + "/summary", params=filters).json()
    view = c.get(base + "/view", params=filters).raise_for_status().json()
    assert len(view["page"]["items"]) == 150 and view["page"]["next_cursor"]
    assert view["summary"] == total and len(view["tasks"]["items"]) == 153
    assert total["total"] == 153
    assert (
        c.get(base + "/summary", params={**filters, "front": "=1+1"}).json()["planW"]
        == 453
    )
    assert (
        len(
            c.get(
                base + "/open-tasks",
                params={"station": "Восточная", "since": "2026-12-01"},
            ).json()["items"]
        )
        == 153
    )
    report = c.get(base + "/analytics", params=filters).json()
    assert report["totals"] == total
    assert report["reasons"][0]["n"] == 151
    for grouped in (False, True):
        file = c.get(base + "/export", params={**filters, "report": grouped})
        sheet = load_workbook(BytesIO(file.content), read_only=True).active
        cells = list(sheet.rows)
        assert len(cells) == (2 if grouped else 154)
        assert not any(cell.data_type == "f" for record in cells for cell in record)
    csv = c.get(base + "/export", params={**filters, "fmt": "csv"})
    assert csv.text.count("'=1+1") == 151
    # Multi-row edits must roll back entirely if even the last row conflicts.
    from datetime import date

    targets = sorted(
        [
            c.post(url, json={**row, "work_date": date.today().isoformat()}).json()[
                "_id"
            ]
            for _ in range(2)
        ]
    )
    grid = base + "/grid"
    changes = [
        dict(id=uid, revision="0", fields={"plan_wagons": 17, "fact_wagons": 15})
        for uid in targets
    ]
    batch = {"station": "Восточная", "rows": changes}
    changes[1]["revision"] = "stale"
    assert c.patch(grid, json=batch).status_code == 409
    changes[1]["revision"] = "0"
    changes[1]["fields"]["fact_wagons"] = -3
    assert c.patch(grid, json=batch).status_code == 422
    for uid in targets:
        history = c.get(url + "/" + uid + "/history").json()
        assert len(history["versions"]) == 1 and history["current"]["plan_wagons"] == 0
    changes[1]["fields"] = {
        "start_at": "2026-01-01T10:00",
        "end_at": "2026-01-01T14:00",
    }
    assert c.patch(grid, json=batch).status_code == 422
    changes[1]["fields"] = {"plan_wagons": 17, "fact_wagons": 15}
    result = c.patch(grid, json=batch).raise_for_status().json()["items"]
    assert all(r["plan_wagons"] == 17 and r["fact_wagons"] == 15 for r in result)
    assert c.patch(grid, json=batch).status_code == 409
    for r in result:
        assert len(c.get(url + "/" + r["_id"] + "/history").json()["versions"]) == 2
    changes[0]["fields"] = {"updated_by": "invalid"}
    assert c.patch(grid, json=batch).status_code == 422
    from backend.app.auth import require_current_user

    app.dependency_overrides[require_current_user] = lambda: {
        "role": "editor",
        "permissions": {"stations": {"other": "view"}},
    }
    restricted = c.get(base + "/view", params=filters).json()
    assert (
        restricted["summary"]["total"] == 0
        and not restricted["page"]["items"]
        and not restricted["tasks"]["items"]
    )
    assert c.get(base + "/analytics").status_code == 403
    assert c.get(base + "/export", params=filters).status_code == 403
    assert c.get(base + "/summary", params=filters).json()["total"] == 0
    assert not c.get(base + "/open-tasks", params=filters).json()["items"]
    assert c.patch(grid, json=batch).status_code == 403
    app.dependency_overrides.clear()
    print("OK")
