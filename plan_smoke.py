"""Сквозной smoke-тест формы плана цехов: дерево, смены, перетекание в журнал.

Run in a separate process on a disposable database.
"""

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

def journal_rows(client, source_id):
    """Записи журнала диспетчера, созданные из заявки плана."""
    v = client.get(base_url + "/view", params=dict(station="Доменная", limit=200)).json()
    return [e for e in v["tasks"]["items"] if e.get("source_id") == source_id]


base_url = "/api/wagon"

with TestClient(app) as c:
    base = "/api/wagon"
    assert c.post("/api/auth/login", json=dict(username="tester", password=pw)).status_code == 200

    refs = c.get(base + "/refs").json()["stations"]["Доменная"]
    ws = "ДЦ"
    fr = "Склад песка ДЦ"
    t1 = refs[ws][fr][0]           # например 01:00-02:30
    day = "2027-01-15"
    night = "2027-01-16"

    # --- Заявка 1 (дневная смена) ---
    r1 = c.post(base + "/plan/requests", json=dict(
        station="Доменная", work_date=day, workshop=ws, front=fr,
        schedule_time=t1, plan_wagons=10, wagon_type="", quality_plan="", comment="заявка 1",
    ))
    assert r1.status_code == 200, r1.text
    id1 = r1.json()["_id"]

    # План автоматически «перетёк» в журнал диспетчера
    jrows = journal_rows(c, id1)
    assert jrows, "запись журнала не создана автоматически"
    j1 = jrows[0]
    assert j1["plan_wagons"] == 10 and j1["front"] == fr, j1

    # --- Заявка 2 на тот же цех/фронт/время (дубли бывают) ---
    r2 = c.post(base + "/plan/requests", json=dict(
        station="Доменная", work_date=day, workshop=ws, front=fr,
        schedule_time=t1, plan_wagons=4, comment="заявка 2",
    ))
    assert r2.status_code == 200, r2.text
    id2 = r2.json()["_id"]

    # --- Ночная смена: дата следующего дня ---
    t2 = "20:30-23:00"  # произвольное окно вне справочника допустимо
    r3 = c.post(base + "/plan/requests", json=dict(
        station="Доменная", work_date=night, workshop=ws, front=fr,
        schedule_time=t2, plan_wagons=6,
    ))
    assert r3.status_code == 200, r3.text

    items = c.get(base + "/plan/requests", params=dict(station="Доменная", work_date=day)).json()["items"]
    assert len(items) == 2 and all(i["work_date"] == day for i in items), items
    night_items = c.get(base + "/plan/requests", params=dict(station="Доменная", work_date=night)).json()["items"]
    assert len(night_items) == 1 and night_items[0]["schedule_time"] == t2, night_items

    # --- Правка плана обновляет запись журнала ---
    upd = c.put(base + f"/plan/requests/{id1}", json=dict(
        station="Доменная", work_date=day, workshop=ws, front=fr,
        schedule_time=t1, plan_wagons=12, comment="заявка 1 (уточнена)",
    ), headers={"X-Revision": items[0]["revision"] if items[0]["_id"] == id1 else items[1]["revision"]})
    assert upd.status_code == 200, upd.text
    jrows = journal_rows(c, id1)
    assert len(jrows) == 1 and jrows[0]["plan_wagons"] == 12, jrows

    # --- Факт второй группы синхронизируется с журналом ---
    got = c.get(base + "/plan/requests", params=dict(station="Доменная", work_date=day)).json()["items"]
    rev = next(i["revision"] for i in got if i["_id"] == id1)
    f = c.patch(base + f"/plan/requests/{id1}/fact", json=dict(
        start_at="2027-01-15T09:00", end_at="2027-01-15T11:00", fact_wagons=11,
    ), headers={"X-Revision": rev})
    assert f.status_code == 200, f.text
    assert f.json()["status"] == "done" and f.json()["fact_pct"] == round(100 * 11 / 12, 1)
    jr = journal_rows(c, id1)[0]
    assert int(jr["fact_wagons"]) == 11 and jr["start_at"].startswith("2027-01-15T09:00"), jr

    # --- Inline-правка одного поля (паттерн журнала: Enter -> PATCH /field) ---
    got = c.get(base + "/plan/requests", params=dict(station="Доменная", work_date=day)).json()["items"]
    rev = next(i["revision"] for i in got if i["_id"] == id1)
    fp = c.patch(base + f"/plan/requests/{id1}/field", json=dict(
        field="quality_plan", value="универсальный",
    ), headers={"X-Revision": rev})
    assert fp.status_code == 200, fp.text
    assert fp.json()["quality_plan"] == "универсальный"
    bad = c.patch(base + f"/plan/requests/{id1}/field", json=dict(field="station", value="X"))
    assert bad.status_code == 422, bad.text  # чужие поля через inline недоступны

    # --- Пакетное создание заявок (строка «+ Добавить заявку» без модалки) ---
    batch = c.post(base + "/plan/requests/batch", json=[dict(
        station="Доменная", work_date=day, workshop=ws, front=fr,
        schedule_time=t1, plan_wagons=3, wagon_type="", quality_plan="", comment="пакет",
    )])
    assert batch.status_code == 200, batch.text
    bid = batch.json()["items"][0]["_id"]
    assert journal_rows(c, bid), "batch-заявка не перетекла в журнал"

    # --- Удаление незакрытой заявки убирает и автосозданную запись журнала ---
    got = c.get(base + "/plan/requests", params=dict(station="Доменная", work_date=day)).json()["items"]
    rev2 = next(i["revision"] for i in got if i["_id"] == id2)
    d = c.delete(base + f"/plan/requests/{id2}", headers={"X-Revision": rev2})
    assert d.status_code == 200 and d.json()["journal_removed"] is True, d.text
    assert not journal_rows(c, id2)

    # --- KPI аналитика плана ---
    an = c.get(base + "/plan/analytics", params=dict(station="Доменная")).json()
    assert an["totals"]["requests"] == 2 and an["totals"]["planW"] == 12 + 6, an

print("PLAN SMOKE OK")
