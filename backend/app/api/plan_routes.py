"""Форма плана цехов на собрании: заявки (план) + факт-внесение второй группой.

Заявка живёт в отдельной коллекции wagon_plan_requests и не трогает журнал.
При переносе заявки в журнал создаётся обычная запись журнала ("В работе"),
после чего к ней применяются все существующие KPI-расчёты.
"""

import asyncio
from datetime import date, datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select

from backend.app.api import live
from backend.app.auth import (
    USER_ROLE_ADMIN,
    require_current_user,
    require_plan_user,
)
from backend.app.db.database import (
    change_plan_request,
    engine,
    plan_requests,
    plan_requests_collection,
    users_collection,
    wagon_journal_collection,
)
from backend.app.db.pages import query_entries

from .wagon_routes import (
    DEFAULT_REFS,
    app_settings_collection,
    calculate_entry_metrics,
    check_station_access,
    get_user_permissions,
    write_audit_log,
)

router = APIRouter(prefix="/api/wagon/plan", tags=["Plan Requests"])


def _clean(value) -> str:
    return str(value or "").strip()


class PlanRequestPayload(BaseModel):
    station: str
    work_date: str
    workshop: str
    front: str
    schedule_time: str
    plan_wagons: int = Field(ge=0, le=9999)
    wagon_type: str = ""
    quality_plan: str = ""
    comment: str = ""

    @field_validator("work_date")
    @classmethod
    def valid_day(cls, value):
        return date.fromisoformat(value).isoformat()


class FactPayload(BaseModel):
    start_at: str = ""
    end_at: str = ""
    fact_wagons: Optional[int] = Field(None, ge=0, le=9999)
    wagon_type_fact: str = ""
    quality_fact: str = ""
    fact_comment: str = ""


class InlinePatchPayload(BaseModel):
    """Точечная правка одного поля заявки (inline-редактирование в таблице)."""

    field: str
    value: Optional[object] = None

    @field_validator("field")
    @classmethod
    def known_field(cls, value):
        if value not in PLAN_EDITABLE_FIELDS and value not in FACT_EDITABLE_FIELDS:
            raise HTTPException(422, "Поле недоступно для правки")
        return value


PLAN_EDITABLE_FIELDS = {
    "plan_wagons", "wagon_type", "quality_plan", "comment",
}
FACT_EDITABLE_FIELDS = {
    "start_at", "end_at", "fact_wagons", "wagon_type_fact", "quality_fact",
    "fact_comment",
}


def _validate_local_dt(value: str, label: str) -> str:
    value = _clean(value)
    if not value:
        return ""
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(422, f"{label}: неверный формат даты/времени") from exc
    if stamp.tzinfo or len(value) < 16:
        raise HTTPException(422, f"{label}: ожидается местное время с датой")
    return stamp.isoformat(timespec="minutes")


async def get_refs() -> dict:
    doc = await app_settings_collection.find_one({"_id": "wagon_refs"})
    if not doc:
        return DEFAULT_REFS
    return {
        "stations": doc.get("stations", DEFAULT_REFS["stations"]),
        "reasons": doc.get("reasons", DEFAULT_REFS["reasons"]),
        "wagon_types": doc.get("wagon_types", DEFAULT_REFS["wagon_types"]),
        "quality_options": doc.get(
            "quality_options", DEFAULT_REFS.get("quality_options", [])
        ),
    }


def _check_tree(refs: dict, payload) -> None:
    stations = refs.get("stations", {})
    if payload.station not in stations:
        raise HTTPException(422, "Станция отсутствует в справочнике")
    workshops = stations[payload.station]
    if payload.workshop not in workshops:
        raise HTTPException(422, "Цех отсутствует в справочнике станции")
    fronts = workshops[payload.workshop]
    if payload.front not in fronts:
        raise HTTPException(422, "Фронт отсутствует в справочнике цеха")
    times = fronts[payload.front]
    # Время можно выбрать из справочника или ввести своё (универсальный ввод)
    if payload.schedule_time not in times and not _valid_window(
        payload.schedule_time
    ):
        raise HTTPException(422, "Некорректное плановое время (ожидается ЧЧ:ММ-ЧЧ:ММ)")


def _valid_window(sched: str) -> bool:
    try:
        start_str, end_str = sched.split("-")
        for part in (start_str, end_str):
            h, m = map(int, part.split(":"))
            if not (0 <= h <= 23 and 0 <= m <= 59):
                return False
        return True
    except (ValueError, AttributeError):
        return False


def _normalize_window(sched: str) -> str:
    start_str, end_str = sched.split("-")
    h1, m1 = map(int, start_str.split(":"))
    h2, m2 = map(int, end_str.split(":"))
    return f"{h1:02d}:{m1:02d}-{h2:02d}:{m2:02d}"


def _request_out(doc: dict) -> dict:
    data = {**doc, "_id": doc.pop("_id", "")}
    plan = int(data.get("plan_wagons") or 0)
    fact = data.get("fact_wagons")
    if fact is None:
        data["fact_pct"] = None
    else:
        fact = int(fact)
        data["fact_pct"] = round(100 * fact / plan, 1) if plan > 0 else None
    return data


def perms_admin(user: dict) -> bool:
    try:
        return bool(get_user_permissions(user)["is_admin"])
    except Exception:
        return user.get("role") == USER_ROLE_ADMIN


JOURNAL_FIELDS = (
    "station", "work_date", "workshop", "front", "schedule_time",
    "start_at", "end_at", "plan_wagons", "fact_wagons",
    "wagon_type", "quality_plan", "quality_fact",
)


async def sync_journal_entry(existing: dict, changes: dict, request_id: str, username: str):
    # План «перетекает» в журнал диспетчера: запись создаётся автоматически
    # при сохранении заявки и обновляется при правке. Факт-поля, которые
    # диспетчер уже внес в журнале, не затираются пустыми значениями плана.
    journal_row = {f: changes.get(f) or existing.get(f, "") for f in JOURNAL_FIELDS}
    journal_row["reason_schedule"] = (
        changes.get("reason_schedule") or existing.get("reason_schedule", "") or ""
    )
    journal_row["reason_process"] = (
        changes.get("reason_process") or existing.get("reason_process", "") or ""
    )
    journal_row["reason_request"] = _clean(changes.get("comment", existing.get("comment", "")))[:500]
    journal_row["source"] = "plan_request"
    journal_row["source_id"] = request_id

    journal_id = existing.get("journal_id") or ""
    enriched = calculate_entry_metrics(journal_row)
    if journal_id:
        current = await wagon_journal_collection.find_one({"_id": journal_id})
        if current:
            merged = dict(current)
            merged.pop("_id", None)
            for k, v in enriched.items():
                keep_old = k in ("start_at", "end_at", "quality_fact",
                                 "reason_schedule", "reason_process")
                if not (keep_old and current.get(k) and not changes.get(k)):
                    merged[k] = v
            if changes.get("fact_wagons") is not None:
                merged["fact_wagons"] = changes["fact_wagons"]
            merged["updated_by"] = username
            merged["updated_at"] = datetime.now(timezone.utc).isoformat()
            await wagon_journal_collection.update_one({"_id": journal_id}, {"$set": merged})
            return journal_id
    enriched["created_by"] = username
    enriched["created_at"] = datetime.now(timezone.utc).isoformat()
    res = await wagon_journal_collection.insert_one(enriched)
    return res.inserted_id


@router.get("/requests")
async def list_requests(
    station: str = Query(...),
    work_date: Optional[date] = None,
    user=Depends(require_current_user),
):
    """Список заявок плана за смену (по умолчанию — сегодня по местному времени)."""
    check_station_access(user, station, "view")
    if work_date is None:
        # Смена привязана к дате: дневная — текущая дата, ночная — следующая.
        now_local = datetime.now(timezone(timedelta(hours=5)))
        today = now_local.date()
        dates = [today.isoformat(), (today + timedelta(days=1)).isoformat()]
    else:
        dates = [work_date.isoformat()]
    stmt = (
        select(plan_requests.c._id, plan_requests.c.data)
        .where(
            plan_requests.c.data["station"].as_string() == station,
            plan_requests.c.data["work_date"].as_string().in_(dates),
        )
        .order_by(
            plan_requests.c.data["work_date"].as_string().desc(),
            plan_requests.c.data["workshop"].as_string(),
            plan_requests.c.data["front"].as_string(),
            plan_requests.c.data["schedule_time"].as_string(),
        )
    )
    rows = await asyncio.to_thread(lambda: list(engine.connect().execute(stmt)))
    items = [_request_out({**data, "_id": uid}) for uid, data in rows]
    return {"items": items, "dates": dates}


@router.post("/requests")
async def create_request(
    payload: PlanRequestPayload, request: Request, user=Depends(require_plan_user)
):
    check_station_access(user, payload.station, "edit")
    refs = await get_refs()
    _check_tree(refs, payload)
    wagon_type = _clean(payload.wagon_type)
    if wagon_type and wagon_type not in refs.get("wagon_types", []):
        raise HTTPException(422, "Род ПС отсутствует в справочнике")

    doc = {
        "station": payload.station,
        "work_date": payload.work_date,
        "workshop": payload.workshop.strip(),
        "front": payload.front.strip(),
        "schedule_time": _normalize_window(payload.schedule_time),
        "plan_wagons": payload.plan_wagons,
        "wagon_type": wagon_type,
        "quality_plan": _clean(payload.quality_plan),
        "comment": _clean(payload.comment)[:500],
        "status": "planned",
        "journal_id": "",
        "created_by": user.get("username", ""),
        "created_at": datetime.now(timezone.utc).isoformat(),
        "updated_by": "",
        "updated_at": "",
        "fact_by": "",
        "history": [],
        "revision": "0",
    }
    res = await plan_requests_collection.insert_one(doc)
    doc["_id"] = res.inserted_id
    # План сразу виден диспетчеру: автосоздание записи журнала
    journal_id = await sync_journal_entry({}, doc, str(res.inserted_id), user.get("username", ""))
    if journal_id:
        doc["journal_id"] = journal_id
        doc["status"] = "moved"
        await plan_requests_collection.update_one(
            {"_id": res.inserted_id},
            {"$set": {"journal_id": journal_id, "status": "moved"}},
        )
    live.notify({payload.station})
    await write_audit_log(
        request,
        user,
        "План: создание заявки",
        station=payload.station,
        target=f"{payload.workshop} • {payload.front} ({payload.work_date})",
        details=(
            f"График: {doc['schedule_time']}, План вагонов: {payload.plan_wagons}"
        ),
    )
    return _request_out(dict(doc))


@router.post("/requests/batch")
async def create_requests_batch(
    items: list[PlanRequestPayload],
    request: Request,
    user=Depends(require_plan_user),
):
    """Пакетное создание заявок (inline-строки «добавить заявку» без модалки)."""
    if not items or len(items) > 50:
        raise HTTPException(422, "От 1 до 50 заявок за раз")
    refs = await get_refs()
    created = []
    for payload in items:
        check_station_access(user, payload.station, "edit")
        _check_tree(refs, payload)
        wagon_type = _clean(payload.wagon_type)
        doc = {
            "station": payload.station,
            "work_date": payload.work_date,
            "workshop": payload.workshop.strip(),
            "front": payload.front.strip(),
            "schedule_time": _normalize_window(payload.schedule_time),
            "plan_wagons": payload.plan_wagons,
            "wagon_type": wagon_type,
            "quality_plan": _clean(payload.quality_plan),
            "comment": _clean(payload.comment)[:500],
            "status": "planned",
            "journal_id": "",
            "created_by": user.get("username", ""),
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_by": "",
            "updated_at": "",
            "fact_by": "",
            "history": [],
            "revision": "0",
        }
        res = await plan_requests_collection.insert_one(dict(doc))
        doc["_id"] = res.inserted_id
        journal_id = await sync_journal_entry(
            {}, doc, str(res.inserted_id), user.get("username", "")
        )
        if journal_id:
            doc["journal_id"] = journal_id
            doc["status"] = "moved"
            await plan_requests_collection.update_one(
                {"_id": res.inserted_id},
                {"$set": {"journal_id": journal_id, "status": "moved"}},
            )
        created.append(_request_out(dict(doc)))
    live.notify({p.station for p in items})
    await write_audit_log(
        request,
        user,
        "План: пакетное создание заявок",
        station=items[0].station,
        target=f"{len(created)} заявок ({items[0].work_date})",
    )
    return {"items": created}


@router.patch("/requests/{request_id}/field")
async def patch_request_field(
    request_id: str,
    payload: InlinePatchPayload,
    request: Request,
    user=Depends(require_current_user),
):
    """Inline-правка одного поля заявки прямо в таблице (как в журнале)."""
    existing = await _get_request(request_id, user, "edit")
    field = payload.field
    value = payload.value
    changes = dict(existing)

    if field in PLAN_EDITABLE_FIELDS:
        perms = get_user_permissions(user)
        role = user.get("role", "")
        if not perms["is_admin"] and role not in (USER_ROLE_ADMIN, "editor", "planner"):
            raise HTTPException(403, "Нет прав на правку плана")
        refs = await get_refs()
        if field == "plan_wagons":
            try:
                num = int(str(value).strip() or 0)
            except ValueError:
                raise HTTPException(422, "План вагонов — целое число")
            if not 0 <= num <= 9999:
                raise HTTPException(422, "План вагонов: 0–9999")
            changes[field] = num
        elif field == "wagon_type":
            text = _clean(value)
            if text and text not in refs.get("wagon_types", []):
                raise HTTPException(422, "Род ПС отсутствует в справочнике")
            changes[field] = text
        elif field == "quality_plan":
            text = _clean(value)
            options = refs.get("quality_options", [])
            if text and options and text not in options:
                raise HTTPException(422, "Качество отсутствует в справочнике")
            changes[field] = text
        else:
            changes[field] = _clean(value)[:500]
    else:
        perms = get_user_permissions(user)
        role = user.get("role", "")
        if not perms["is_admin"] and role not in (USER_ROLE_ADMIN, "editor", "factor"):
            raise HTTPException(403, "Нет прав на внесение факта")
        refs = await get_refs()
        if field in ("start_at", "end_at"):
            changes[field] = _validate_local_dt(value or "", "Время обработки")
        elif field == "fact_wagons":
            if value is None or _clean(value) == "":
                changes[field] = None
            else:
                try:
                    num = int(str(value).strip())
                except ValueError:
                    raise HTTPException(422, "Факт вагонов — целое число")
                if not 0 <= num <= 9999:
                    raise HTTPException(422, "Факт вагонов: 0–9999")
                changes[field] = num
        elif field == "wagon_type_fact":
            text = _clean(value)
            if text and text not in refs.get("wagon_types", []):
                raise HTTPException(422, "Род ПС отсутствует в справочнике")
            changes[field] = text
        elif field == "quality_fact":
            text = _clean(value)
            options = refs.get("quality_options", [])
            if text and options and text not in options:
                raise HTTPException(422, "Качество отсутствует в справочнике")
            changes[field] = text
        else:
            changes[field] = _clean(value)[:500]
        # Пересчёт статуса заявки по фактическим данным
        start_at = _clean(changes.get("start_at"))
        end_at = _clean(changes.get("end_at"))
        if end_at:
            if not start_at:
                raise HTTPException(422, "Для закрытия укажите начало обработки")
            duration = datetime.fromisoformat(end_at) - datetime.fromisoformat(start_at)
            if not timedelta() <= duration <= timedelta(days=1):
                raise HTTPException(422, "Проверьте начало и конец обработки (до 24 ч)")
            changes["status"] = "done"
        elif start_at:
            changes["status"] = "in_progress"
        elif changes.get("status") != "moved":
            changes["status"] = "planned"
        changes["fact_by"] = user.get("username", "")

    changes["updated_by"] = user.get("username", "")
    changes["updated_at"] = datetime.now(timezone.utc).isoformat()
    revision = request.headers.get("X-Revision") or existing.get("revision", "0")
    saved = await asyncio.to_thread(
        change_plan_request, existing, revision, changes,
        user.get("username", ""), f"План: правка поля {field}",
    )
    if not saved:
        raise HTTPException(409, "Заявка уже изменена. Обновите страницу.")
    if changes.get("journal_id"):
        await sync_journal_entry(existing, changes, request_id, user.get("username", ""))
    live.notify({existing.get("station", "")})
    await write_audit_log(
        request,
        user,
        "План: правка поля",
        station=existing.get("station", ""),
        target=f"{existing.get('workshop')} • {existing.get('front')} ({existing.get('work_date')})",
        details=f"{field}: {value!r}",
    )
    return _request_out({**changes, "_id": request_id})


async def _get_request(request_id: str, user, required: str) -> dict:
    existing = await plan_requests_collection.find_one({"_id": request_id})
    if not existing:
        raise HTTPException(404, "Заявка не найдена")
    check_station_access(user, existing.get("station", ""), required)
    return existing


@router.put("/requests/{request_id}")
async def update_request(
    request_id: str,
    payload: PlanRequestPayload,
    request: Request,
    user=Depends(require_plan_user),
):
    existing = await _get_request(request_id, user, "edit")
    check_station_access(user, payload.station, "edit")
    refs = await get_refs()
    _check_tree(refs, payload)

    changes = {
        **existing,
        "station": payload.station,
        "work_date": payload.work_date,
        "workshop": payload.workshop.strip(),
        "front": payload.front.strip(),
        "schedule_time": _normalize_window(payload.schedule_time),
        "plan_wagons": payload.plan_wagons,
        "wagon_type": _clean(payload.wagon_type),
        "quality_plan": _clean(payload.quality_plan),
        "comment": _clean(payload.comment)[:500],
        "updated_by": user.get("username", ""),
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    revision = request.headers.get("X-Revision") or existing.get("revision", "0")
    saved = await asyncio.to_thread(
        change_plan_request, existing, revision, changes,
        user.get("username", ""), "Правка плана",
    )
    if not saved:
        raise HTTPException(409, "Заявка уже изменена. Обновите страницу.")
    # Правка плана обновляет запись в журнале диспетчера
    journal_id = await sync_journal_entry(existing, changes, request_id, user.get("username", ""))
    if journal_id and journal_id != existing.get("journal_id"):
        changes["journal_id"] = journal_id
        changes["status"] = "moved"
        await plan_requests_collection.update_one(
            {"_id": request_id},
            {"$set": {"journal_id": journal_id, "status": "moved"}},
        )
    live.notify({existing.get("station", ""), payload.station})
    await write_audit_log(
        request,
        user,
        "План: правка заявки",
        station=payload.station,
        target=f"{payload.workshop} • {payload.front} ({payload.work_date})",
        details=f"График: {changes['schedule_time']}, План вагонов: {payload.plan_wagons}",
    )
    return _request_out({**changes, "_id": request_id})


@router.delete("/requests/{request_id}")
async def delete_request(
    request_id: str,
    request: Request,
    user=Depends(require_plan_user),
):
    existing = await _get_request(request_id, user, "edit")
    revision = request.headers.get("X-Revision") or existing.get("revision", "0")
    deleted = await asyncio.to_thread(
        change_plan_request, existing, revision, None,
        user.get("username", ""), "Удаление заявки",
    )
    if not deleted:
        raise HTTPException(409, "Заявка уже изменена. Обновите страницу.")
    # Удаление плана убирает и автосозданную запись журнала (если её не правили)
    journal_id = existing.get("journal_id") or ""
    removed_journal = False
    if journal_id:
        cur = await wagon_journal_collection.find_one({"_id": journal_id})
        if cur and cur.get("source") == "plan_request" and cur.get("source_id") == request_id:
            has_fact = bool(_clean(cur.get("start_at")) or _clean(cur.get("end_at"))
                           or int(cur.get("fact_wagons") or 0))
            if not has_fact or perms_admin(user):
                await wagon_journal_collection.delete_one({"_id": journal_id})
                removed_journal = True
    live.notify({existing.get("station", "")})
    await write_audit_log(
        request,
        user,
        "План: удаление заявки",
        station=existing.get("station", ""),
        target=(
            f"{existing.get('workshop')} • {existing.get('front')} "
            f"({existing.get('work_date')})"
        ),
    )
    return {"status": "deleted", "journal_removed": removed_journal}


@router.patch("/requests/{request_id}/fact")
async def patch_fact(
    request_id: str,
    payload: FactPayload,
    request: Request,
    user=Depends(require_current_user),
):
    """Вторая группа: факт по заявке (начало/конец, вагоны, род ПС, качество)."""
    role = user.get("role", "")
    perms = get_user_permissions(user)
    if not perms["is_admin"] and role not in (USER_ROLE_ADMIN, "editor", "factor"):
        raise HTTPException(403, "Нет прав на внесение факта")
    existing = await _get_request(request_id, user, "edit")

    changes = dict(existing)
    if payload.start_at is not None and _clean(payload.start_at):
        changes["start_at"] = _validate_local_dt(payload.start_at, "Начало обработки")
    if payload.end_at is not None and _clean(payload.end_at):
        changes["end_at"] = _validate_local_dt(payload.end_at, "Конец обработки")
    if payload.fact_wagons is not None:
        changes["fact_wagons"] = payload.fact_wagons
    if payload.wagon_type_fact is not None and _clean(payload.wagon_type_fact):
        refs = await get_refs()
        if payload.wagon_type_fact.strip() not in refs.get("wagon_types", []):
            raise HTTPException(422, "Род ПС отсутствует в справочнике")
        changes["wagon_type_fact"] = payload.wagon_type_fact.strip()
    if payload.quality_fact is not None and _clean(payload.quality_fact):
        changes["quality_fact"] = payload.quality_fact.strip()
    if payload.fact_comment is not None:
        changes["fact_comment"] = _clean(payload.fact_comment)[:500]

    start_at = _clean(changes.get("start_at"))
    end_at = _clean(changes.get("end_at"))
    if end_at:
        if not start_at:
            raise HTTPException(422, "Для закрытия укажите начало обработки")
        duration = datetime.fromisoformat(end_at) - datetime.fromisoformat(start_at)
        if not timedelta() <= duration <= timedelta(days=1):
            raise HTTPException(422, "Проверьте начало и конец обработки (до 24 ч)")
        changes["status"] = "done"
    elif start_at:
        changes["status"] = "in_progress"
    else:
        changes["status"] = "planned"

    changes["fact_by"] = user.get("username", "")
    changes["updated_at"] = datetime.now(timezone.utc).isoformat()
    revision = request.headers.get("X-Revision") or existing.get("revision", "0")
    saved = await asyncio.to_thread(
        change_plan_request, existing, revision, changes,
        user.get("username", ""), "Внесение факта",
    )
    if not saved:
        raise HTTPException(409, "Заявка уже изменена. Обновите страницу.")
    # Факт из плана синхронизируется с записью журнала диспетчера
    if changes.get("journal_id"):
        await sync_journal_entry(existing, changes, request_id, user.get("username", ""))
    live.notify({existing.get("station", "")})
    await write_audit_log(
        request,
        user,
        "План: внесение факта",
        station=existing.get("station", ""),
        target=(
            f"{existing.get('workshop')} • {existing.get('front')} "
            f"({existing.get('work_date')})"
        ),
        details=(
            f"Факт вагонов: {changes.get('fact_wagons', '—')}, "
            f"Начало: {start_at or '—'}, Конец: {end_at or '—'}"
        ),
    )
    return _request_out({**changes, "_id": request_id})


@router.post("/requests/{request_id}/to-journal")
async def move_to_journal(
    request_id: str,
    request: Request,
    user=Depends(require_plan_user),
):
    """Перенос заявки в журнал: создаётся запись «в работе», факт досчитают там."""
    existing = await _get_request(request_id, user, "edit")
    if existing.get("status") == "moved":
        raise HTTPException(409, "Заявка уже перенесена в журнал")

    journal_row = {
        "station": existing["station"],
        "work_date": existing["work_date"],
        "workshop": existing["workshop"],
        "front": existing["front"],
        "schedule_time": existing["schedule_time"],
        "reason_schedule": "",
        "start_at": _clean(existing.get("start_at")),
        "end_at": _clean(existing.get("end_at")),
        "reason_process": "",
        "plan_wagons": int(existing.get("plan_wagons") or 0),
        "fact_wagons": int(existing.get("fact_wagons") or 0),
        "wagon_type": existing.get("wagon_type", ""),
        "reason_request": "",
        "quality_plan": existing.get("quality_plan", ""),
        "quality_fact": existing.get("quality_fact", ""),
        "source": "plan_request",
        "source_id": request_id,
    }
    enriched = calculate_entry_metrics(journal_row)
    enriched["created_by"] = user.get("username", "")
    enriched["created_at"] = datetime.now(timezone.utc).isoformat()
    res = await wagon_journal_collection.insert_one(enriched)

    changes = {**existing, "status": "moved", "journal_id": res.inserted_id}
    revision = request.headers.get("X-Revision") or existing.get("revision", "0")
    saved = await asyncio.to_thread(
        change_plan_request, existing, revision, changes,
        user.get("username", ""), "Перенос в журнал",
    )
    if not saved:
        # Заявку изменили параллельно — убираем созданную запись журнала.
        await wagon_journal_collection.delete_one({"_id": res.inserted_id})
        raise HTTPException(409, "Заявка уже изменена. Обновите страницу.")

    live.notify({existing["station"]})
    await write_audit_log(
        request,
        user,
        "План: перенос в журнал",
        station=existing["station"],
        target=f"{existing['workshop']} • {existing['front']} ({existing['work_date']})",
        details=f"Запись журнала: {res.inserted_id}",
    )
    return {"status": "ok", "journal_id": res.inserted_id}


@router.get("/analytics")
async def plan_analytics(
    since: Optional[date] = None,
    until: Optional[date] = None,
    station: Optional[str] = None,
    user=Depends(require_current_user),
):
    """KPI формы плана: собираемость, полнота факта, % выполнения плана."""
    perms = get_user_permissions(user)
    allowed = (
        None if perms["is_admin"]
        else [k for k, v in perms["stations"].items() if v in ("view", "edit")]
    )
    query = dict(allowed=allowed, station=station, since=since, until=until)

    def aggregate():
        with engine.connect() as conn:
            stmt, _, day, _ = query_entries(**query, table=plan_requests)
            rows = conn.execute(stmt).all()
        docs = [{**data, "_id": uid} for uid, data, _, _ in rows]
        by_ws: dict[tuple, dict] = {}
        for d in docs:
            key = (d.get("station", ""), d.get("workshop", ""))
            g = by_ws.setdefault(
                key,
                dict(station=key[0], workshop=key[1], requests=0, planW=0,
                     factW=0, filled=0, done=0),
            )
            g["requests"] += 1
            g["planW"] += int(d.get("plan_wagons") or 0)
            if d.get("fact_wagons") is not None:
                g["filled"] += 1
                g["factW"] += int(d.get("fact_wagons") or 0)
            if d.get("status") in ("done", "moved"):
                g["done"] += 1
        groups = sorted(by_ws.values(), key=lambda g: (g["station"], g["workshop"]))
        for g in groups:
            g["fill_pct"] = round(100 * g["filled"] / g["requests"], 1) if g["requests"] else 0
            g["exec_pct"] = round(100 * g["factW"] / g["planW"], 1) if g["planW"] else None
        totals = {
            k: sum(g[k] for g in groups)
            for k in ("requests", "planW", "factW", "filled", "done")
        }
        totals["fill_pct"] = round(100 * totals["filled"] / totals["requests"], 1) if totals["requests"] else 0
        totals["exec_pct"] = round(100 * totals["factW"] / totals["planW"], 1) if totals["planW"] else None
        return {"groups": groups, "totals": totals, "days": len({d.get("work_date") for d in docs})}

    return await asyncio.to_thread(aggregate)


@router.get("/planners")
async def list_planners(admin=Depends(require_current_user)):
    """Список пользователей для назначения ролей (используется формой плана)."""
    if admin.get("role") != USER_ROLE_ADMIN:
        raise HTTPException(403, "Только администратор")
    result = []
    async for u in users_collection.find({}):
        result.append(
            {
                "id": str(u["_id"]),
                "username": u["username"],
                "role": u.get("role", "editor"),
                "permissions": u.get("permissions", {}),
            }
        )
    return result
