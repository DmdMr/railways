import asyncio
import io
import re
from datetime import date, datetime, timedelta
from typing import Literal, Optional
from uuid import uuid4

import openpyxl
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select

from backend.app.api import live
from backend.app.auth import (
    hash_password,
    require_admin_user,
    require_current_user,
    require_editor_user,
)
from backend.app.db import reports
from backend.app.db.database import (
    app_settings_collection,
    audit,
    change_entry,
    engine,
    events,
    history,
    journal,
    sessions_collection,
    users_collection,
    wagon_journal_collection,
)
from backend.app.db.database import rename_station as rename_in_db
from backend.app.db.pages import read_entries

router = APIRouter(prefix="/api/wagon", tags=["Wagon Journal"])


FIELD_LABELS = {
    "station": "Станция",
    "work_date": "Дата смены",
    "workshop": "Цех",
    "front": "Фронт",
    "schedule_time": "Время по графику",
    "reason_schedule": "Причина (график)",
    "start_at": "Начало обработки",
    "end_at": "Конец обработки",
    "reason_process": "Причина (обработка)",
    "plan_wagons": "План вагонов",
    "fact_wagons": "Факт вагонов",
    "wagon_type": "Род ПС",
    "reason_request": "Причина (заявка)",
}


def get_client_meta(request: Optional[Request]) -> tuple[str, str]:
    if not request:
        return "unknown", ""
    forwarded = request.headers.get("x-forwarded-for")
    ip = (
        forwarded.split(",")[0].strip()
        if forwarded
        else (request.client.host if request.client else "unknown")
    )
    ua = request.headers.get("user-agent", "")[:180]
    return ip, ua


def compute_entry_diff(old_doc: dict, new_doc: dict) -> list[str]:
    changes = []
    for key, label in FIELD_LABELS.items():
        old_val = str(old_doc.get(key, "") or "")
        new_val = str(new_doc.get(key, "") or "")
        if old_val != new_val:
            changes.append(f"{label}: «{old_val or 'пусто'}» → «{new_val or 'пусто'}»")
    return changes


async def write_audit_log(
    request: Optional[Request],
    user: dict,
    action: str,
    station: str = "",
    target: str = "",
    details: str = "",
):
    ip, ua = get_client_meta(request)
    entry = {
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "username": user.get("username", "unknown"),
        "role": user.get("role", ""),
        "ip": ip,
        "user_agent": ua,
        "action": action,
        "station": station,
        "target": target,
        "details": details,
    }
    entry["created_at"] = datetime.now().isoformat()
    await events.insert_one(entry)


DEFAULT_REFS = {
    "stations": {
        "Восточная": {
            "КСЦ": {
                "Стан (путь №2)": [
                    "21:00-23:00",
                    "00:00-02:00",
                    "09:00-11:00",
                    "12:00-14:00",
                ],
                "Стан (путь №3)": [
                    "21:00-23:00",
                    "00:00-02:00",
                    "09:00-11:00",
                    "12:00-14:00",
                ],
                "Стан (путь №4)": [
                    "21:00-23:00",
                    "00:00-02:00",
                    "09:00-11:00",
                    "12:00-14:00",
                ],
                "Путь №11 ШПС": [
                    "21:00-23:00",
                    "09:00-11:00",
                    "00:00-02:00",
                    "12:00-14:00",
                ],
            },
            "РБЦ": {
                "Путь№2": ["06:00-08:00", "01:00-03:00", "18:00-20:00", "13:00-15:00"],
                "Путь№9": ["13:00-14:30"],
                "Путь№6а ШПС": ["06:00-08:00", "18:00-20:00"],
            },
        },
        "Доменная": {
            "ДЦ": {
                "Склад песка ДЦ": ["01:00-02:30", "13:00-14:30"],
                "Шлаковая сторона ДЦ (путь№4)": [
                    "21:00-22:00",
                    "22:30-05:00",
                    "05:00-06:30",
                    "09:00-10:00",
                    "10:30-18:00",
                    "18:00-19:00",
                ],
                "Чугуновозная сторона ДЦ (путь№8)": [
                    "05:00-06:30",
                    "10:00-18:00",
                    "18:00-19:00",
                ],
                "Склад МЖА ДЦ (путь№4а)": [
                    "22:30-00:00",
                    "05:30-06:30",
                    "10:30-12:00",
                    "17:30-18:30",
                ],
            },
            "УПП": {
                "ВМ-1": ["21:00-22:30", "01:30-03:30", "09:00-10:30", "13:30-15:30"],
            },
            "ТЭЦ": {
                "ХВО (путь№7)": ["20:30-21:30", "08:30-09:30"],
            },
        },
        "Заводская": {
            "ДЦ": {
                "ст.Кольцевая (парк В)": [
                    "20:45-21:15",
                    "23:45-00:15",
                    "02:45-03:15",
                    "05:45-06:15",
                    "09:45-10:15",
                    "13:45-14:15",
                    "17:45-18:15",
                ],
            },
            "УПП": {
                "ЦУООиГСМ": [
                    "21:30-23:30",
                    "04:00-05:30",
                    "09:00-13:00",
                    "14:30-18:30",
                ],
            },
        },
        "Коксохим": {
            "КХП": {
                "СПКЦ": ["04:00-06:00"],
                "Улавливание №3 (пути 12,13)": ["21:30-23:00", "06:00-07:30"],
            },
            "УПП": {
                "Склад огнеупоров": ["10:30-12:30"],
            },
        },
        "Конвертерная": {
            "КЦ-1": {
                "Шихтовый двор (пути№7,12)": [
                    "23:00-01:30",
                    "04:30-07:00",
                    "11:00-13:30",
                    "16:30-17:00",
                ],
                "Шлакоразделка №1 (путь№6)": [
                    "20:30-22:00",
                    "08:30-10:00",
                    "02:00-03:30",
                    "14:00-15:30",
                ],
            },
            "ЦОА": {
                "Слябовый участок (пути №4а,9а)": [
                    "20:40-22:30",
                    "02:00-03:30",
                    "08:40-10:30",
                    "14:00-15:30",
                ],
            },
        },
        "Производственная": {
            "ДЦ": {
                "СХЧ (Путь№6)": [
                    "23:00-00:30",
                    "03:00-04:30",
                    "11:00-12:30",
                    "15:00-16:30",
                ],
                "СХЧ (Путь№7)": [
                    "21:00-22:30",
                    "01:00-02:30",
                    "09:00-10:00",
                    "13:00-14:30",
                ],
            },
        },
        "Прокатная": {
            "КЦ-1": {
                "Шлакоразделка №2 (путь №39)": [
                    "22:00-01:00",
                    "04:30-07:00",
                    "10:00-13:00",
                    "16:00-18:30",
                ],
                "Прокатная (путь№46)": ["20:00-08:00"],
            },
            "ЦПШБ": {
                "Балкоотделка (пути №3,5)": [
                    "22:00-01:00",
                    "04:30-07:00",
                    "10:00-13:00",
                    "16:00-18:30",
                ],
                "Склад балки (пути №9,11)": ["20:00-08:00"],
            },
            "УПОШ-Щ": {
                "УПОШ (пути №7,8,10)": ["00:00-01:00", "06:00-07:00", "18:00-19:00"],
            },
            "УПП": {
                "Склад ферросплавов": ["04:00-05:30", "16:00-17:30"],
                "ЦУОО и ГСМ": ["10:00-11:00"],
            },
            "ЦОА": {
                "Балочный участок (пути №3,4,7,13,14)": ["21:30-23:30", "09:30-11:30"],
            },
        },
        "Шихтовая": {
            "КБЦ": {
                "КПС (пути№4,15)": ["23:00-01:30", "11:00-13:30"],
                "КПС (пути№1,5,14)": ["23:00-01:30", "11:00-13:30"],
                "КПС (пути№10,13)": [
                    "01:30-02:30",
                    "06:30-07:30",
                    "18:30-19:30",
                    "13:30-14:30",
                ],
                "КПС (пути№29,30)": ["02:30-03:30", "14:30-15:30"],
            },
            "КЦ-1": {
                "Шлакоразделка №3": ["04:30-06:30", "16:30-18:30"],
            },
            "УПП": {
                "Шихтовый двор (путь№2)": [
                    "21:00-23:00",
                    "05:00-06:00",
                    "09:00-11:00",
                    "17:00-18:00",
                ],
            },
        },
    },
    "reasons": [
        "Не готовность вагонов к выводке",
        "Занятость маневрового маршрута",
        "Отсутствие ответственного по транспорту",
        "Путь не соответствует требованиям безопасности движения (по вине цеха)",
        "Путь не соответствует требованиям безопасности движения (по вине ДТиЛ)",
        "Несвоевременное внесения корректировки в сменно-суточное планирование (задание)",
        "Дополнительная маневровая работа",
        "Задержка локомотива по инициативе цеха",
        "Отсутствие требуемого подвижного состава",
        "Отсутствие специального подвижного состава",
        "Неисправность локомотива",
        "Отвлечение локомотива (по указанию начальника смены)",
        "Невозможность принятия вагонов цехом, согласно ранее поданной заявке",
        "Сдача вагонов вне графика",
        "Отсутствие прием-ка РЖД",
    ],
    "wagon_types": [
        "ПВ",
        "ПЛ",
        "КР",
        "СКВ",
        "Тошиба",
        "ЦС",
        "Трубовоз",
        "ДМ",
        "Хоппер",
    ],
    # Универсальный справочник качества состава; позже станет зависимым от рода ПС
    "quality_options": ["70 тонн", "75 тонн", "69 тонн", "66 тонн", "Другое"],
}


def _parse_hhmm(val: str) -> int:
    h, m = map(int, val.strip().split(":"))
    return h * 60 + m


def parse_schedule_window(sched: str) -> tuple[int, int]:
    start_str, end_str = sched.strip().split("-")
    h1, m1 = map(int, start_str.split(":"))
    h2, m2 = map(int, end_str.split(":"))
    return h1 * 60 + m1, h2 * 60 + m2


def format_duration(mins: int) -> str:
    mins = max(0, int(mins))
    return f"{mins // 60:02d}:{mins % 60:02d}"


def _parse_dt_any(val: str) -> datetime:
    s = (val or "").strip()
    if "." in s and len(s) >= 16:
        return datetime.strptime(s[:16], "%d.%m.%Y %H:%M")
    return datetime.fromisoformat(s)


def calculate_entry_metrics(data: dict) -> dict:
    start_raw = (data.get("start_at") or "").strip()
    end_raw = (data.get("end_at") or "").strip()
    is_open = (not start_raw) or (not end_raw)

    s_str, e_str = data["schedule_time"].split("-")
    h1, m1 = map(int, s_str.split(":"))
    h2, m2 = map(int, e_str.split(":"))
    plan_mins = (
        ((h2 * 60 + m2) - (h1 * 60 + m1)) + 1440
    ) % 1440  # напр. 09:00-11:00 -> 120 мин

    # Если заявка создана без времени начала — ставим "В работе" и выходим
    if not start_raw:
        data["on_schedule"] = "В работе"
        data["plan_duration_min"] = plan_mins
        data["fact_duration_min"] = "В работе"
        data["time_status"] = "В работе"
        data["status"] = "in_progress"
        data["wagon_pct"] = 0.0
        data["wagon_status"] = "В работе"
        return data

    start_dt = _parse_dt_any(start_raw)
    # Дальше (строки 234–255) остаётся ваш прежний код без изменений!

    # Плановое окно графика привязываем к дате начала обработки
    sched_start_dt = start_dt.replace(hour=h1, minute=m1, second=0, microsecond=0)
    # Если начало было в 23:45 для графика 00:00-02:00
    if (start_dt - sched_start_dt).total_seconds() < -12 * 3600:
        sched_start_dt -= timedelta(days=1)
    elif (sched_start_dt - start_dt).total_seconds() < -12 * 3600:
        sched_start_dt += timedelta(days=1)

    sched_end_dt = sched_start_dt + timedelta(minutes=plan_mins)
    allowed_start = sched_start_dt - timedelta(minutes=30)  # напр. 08:30
    allowed_end = sched_end_dt + timedelta(minutes=30)  # напр. 11:30

    if is_open:
        on_sched = allowed_start <= start_dt <= allowed_end
        data["on_schedule"] = "Да" if on_sched else "Нет"
        data["plan_duration_min"] = plan_mins
        data["fact_duration_min"] = 0
        data["time_status"] = "В работе"
        data["status"] = "in_progress"
    else:
        end_dt = _parse_dt_any(end_raw)
        if end_dt < start_dt:
            end_dt += timedelta(days=1)
            data["end_at"] = end_dt.strftime("%Y-%m-%dT%H:%M")

        fact_mins = int((end_dt - start_dt).total_seconds() // 60)
        # По графику: начало >= 08:30 и конец <= 11:30
        on_sched = (start_dt >= allowed_start) and (end_dt <= allowed_end)
        # По времени обработки: длительность <= норматива (напр. <= 120 мин)
        time_ok = fact_mins <= plan_mins

        data["on_schedule"] = "Да" if on_sched else "Нет"
        data["plan_duration_min"] = plan_mins
        data["fact_duration_min"] = fact_mins
        data["time_status"] = "Выполнено" if time_ok else "Не выполнено"
        data["status"] = "completed"

    plan_w = int(data.get("plan_wagons", 0))
    fact_w = int(data.get("fact_wagons", 0))
    if plan_w > 0:
        pct = round((fact_w / plan_w) * 100, 1)
    else:
        pct = 100.0 if fact_w == 0 else 0.0

    data["wagon_pct"] = pct
    data["wagon_status"] = (
        "Выполнено"
        if (not is_open and fact_w >= plan_w)
        else ("В работе" if is_open else "Не выполнено")
    )
    return data


class JournalPayload(BaseModel):
    station: str = "Восточная"
    work_date: str

    @field_validator("work_date")
    @classmethod
    def valid_day(cls, value):
        return date.fromisoformat(value).isoformat()

    workshop: str
    front: str
    schedule_time: str
    reason_schedule: str = ""
    start_at: str
    end_at: str = ""
    reason_process: str = ""
    plan_wagons: int = 0
    fact_wagons: int = 0
    wagon_type: str = ""
    reason_request: str = ""


class GridChange(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    revision: str = Field(min_length=1, max_length=128)
    fields: dict[str, str | int] = Field(min_length=1, max_length=9)


class GridBatch(BaseModel):
    station: str
    rows: list[GridChange] = Field(min_length=1, max_length=200)


def validate_grid_change(row, fields, refs, admin):
    editable = {
        "work_date",
        "start_at",
        "end_at",
        "plan_wagons",
        "fact_wagons",
        "wagon_type",
        "reason_request",
        "reason_schedule",
        "reason_process",
    }
    if fields.keys() - editable:
        raise ValueError("Столбец доступен только для чтения")
    values = dict(row)
    for key, raw in fields.items():
        value = str(raw).strip()
        if key in ("plan_wagons", "fact_wagons"):
            if not re.fullmatch(r"[0-9]{1,9}", value):
                raise ValueError("Введите целое неотрицательное количество вагонов")
            value = int(value)
        elif key in ("start_at", "end_at"):
            if value:
                stamp = datetime.fromisoformat(value)
                if stamp.tzinfo or len(value) < 16:
                    raise ValueError("Ожидается местное время с датой")
                value = stamp.isoformat(timespec="minutes")
        elif key == "work_date":
            value = date.fromisoformat(value).isoformat()
        else:
            options = refs.get("wagon_types" if key == "wagon_type" else "reasons", [])
            if value and value not in options:
                raise ValueError("Значение отсутствует в справочнике")
        values[key] = value
    if not admin:
        permitted = {date.today(), date.today() - timedelta(days=1)}
        if any(
            date.fromisoformat(r["work_date"]) not in permitted for r in (row, values)
        ):
            raise HTTPException(
                403, "Редактирование разрешено только за сегодня и вчера"
            )
    if values.get("end_at"):
        if not values.get("start_at"):
            raise ValueError("Укажите начало обработки")
        duration = _parse_dt_any(values["end_at"]) - _parse_dt_any(values["start_at"])
        if not timedelta() <= duration <= timedelta(days=1):
            raise ValueError("Проверьте начало и конец обработки (до 24 ч)")
    computed = calculate_entry_metrics(values)
    if not row.get("end_at") and computed.get("end_at"):
        for metric, failed, reason in (
            ("on_schedule", "Нет", "reason_schedule"),
            ("time_status", "Не выполнено", "reason_process"),
            ("wagon_status", "Не выполнено", "reason_request"),
        ):
            if computed[metric] == failed and not computed.get(reason):
                raise ValueError(f"Для закрытия укажите поле «{FIELD_LABELS[reason]}»")
    return computed


@router.patch("/grid")
async def edit_grid(
    payload: GridBatch, request: Request, user=Depends(require_editor_user)
):
    check_station_access(user, payload.station, "edit")
    if len({r.id for r in payload.rows}) != len(payload.rows):
        raise HTTPException(422, "Повтор одной записи в диапазоне")
    refs = await get_references(user)
    ip, ua = get_client_meta(request)

    def save():
        changed = []
        # Consistent lock order for overlapping spreadsheet pastes.
        with engine.begin() as conn:
            for index, patch in sorted(
                enumerate(payload.rows, 1), key=lambda pair: pair[1].id
            ):
                existing = conn.scalar(
                    select(journal.c.data).where(journal.c._id == patch.id)
                )
                if (
                    existing is None
                    or existing.get("station", "Восточная") != payload.station
                ):
                    raise HTTPException(404, f"Строка {index} недоступна")
                try:
                    values = validate_grid_change(
                        existing, patch.fields, refs, user["role"] == "admin"
                    )
                except (ValueError, TypeError, OverflowError, KeyError) as err:
                    raise HTTPException(422, f"Строка {index}: {err}") from err
                values["updated_by"] = user["username"]
                if not change_entry(
                    {**existing, "_id": patch.id},
                    patch.revision,
                    values,
                    user["username"],
                    "Правка таблицы",
                    connection=conn,
                ):
                    raise HTTPException(
                        409, f"Строка {index} уже изменена. Диапазон не сохранён."
                    )
                changed.append({**values, "_id": patch.id})
            now = datetime.now()
            conn.execute(
                audit.insert(),
                dict(
                    _id=uuid4().hex,
                    data=dict(
                        action="Правка таблицы",
                        username=user["username"],
                        role=user["role"],
                        timestamp=now.strftime("%Y-%m-%d %H:%M:%S"),
                        created_at=now.isoformat(),
                        station=payload.station,
                        ip=ip,
                        user_agent=ua,
                        target=f"Строк: {len(changed)}",
                        details=", ".join(
                            FIELD_LABELS[k]
                            for k in sorted(
                                {key for r in payload.rows for key in r.fields}
                            )
                        ),
                        ids=[r.id for r in payload.rows],
                    ),
                ),
            )
        return changed

    items = await asyncio.to_thread(save)
    live.notify({payload.station})
    return {"items": items}


class CloseTaskPayload(BaseModel):
    start_at: str = ""
    end_at: str
    plan_wagons: Optional[int] = None
    fact_wagons: int
    wagon_type: str = ""
    reason_schedule: str = ""
    reason_process: str = ""
    reason_request: str = ""


@router.get("/refs")
async def get_references(user=Depends(require_current_user)):
    doc = await app_settings_collection.find_one({"_id": "wagon_refs"})
    if not doc or "stations" not in doc:
        await app_settings_collection.update_one(
            {"_id": "wagon_refs"}, {"$set": DEFAULT_REFS}
        )
        if not doc:
            await app_settings_collection.insert_one(
                {"_id": "wagon_refs", **DEFAULT_REFS}
            )
        return DEFAULT_REFS
    return {
        "stations": doc.get("stations", DEFAULT_REFS["stations"]),
        "reasons": doc.get("reasons", DEFAULT_REFS["reasons"]),
        "wagon_types": doc.get("wagon_types", DEFAULT_REFS["wagon_types"]),
        "quality_options": doc.get(
            "quality_options", DEFAULT_REFS["quality_options"]
        ),
    }


@router.put("/refs")
async def update_references(
    payload: dict, request: Request, admin=Depends(require_admin_user)
):
    doc = await app_settings_collection.find_one({"_id": "wagon_refs"}) or {}
    await app_settings_collection.update_one(
        {"_id": "wagon_refs"},
        {
            "$set": {
                "stations": payload.get("stations", {}),
                "reasons": payload.get("reasons", []),
                "wagon_types": payload.get("wagon_types", []),
                "quality_options": payload.get(
                    "quality_options",
                    doc.get("quality_options", DEFAULT_REFS["quality_options"]),
                ),
            }
        },
    )
    await write_audit_log(
        request,
        admin,
        "Изменение справочников",
        details="Обновлены станции, графики, причины или род ПС",
    )
    return {"status": "ok"}


def journal_query(
    station: str | None = None,
    since: date | None = None,
    until: date | None = None,
    workshop: str | None = None,
    front: str | None = None,
    on_schedule: str | None = None,
    time_status: str | None = None,
    user=Depends(require_current_user),
):
    if since and until and since > until:
        raise HTTPException(422, "Дата начала позже даты окончания")
    perms = get_user_permissions(user)
    allowed = (
        None
        if perms["is_admin"]
        else [k for k, v in perms["stations"].items() if v in ("view", "edit")]
    )
    return dict(
        allowed=allowed,
        station=station,
        since=since,
        until=until,
        filters=dict(
            workshop=workshop,
            front=front,
            on_schedule=on_schedule,
            time_status=time_status,
        ),
    )


@router.get("/entries")
def list_entries(
    cursor: str | None = Query(None, max_length=1024),
    limit: int | None = Query(None, ge=1, le=1000),
    query=Depends(journal_query),
):
    if cursor is not None and limit is None:
        raise HTTPException(422, "Invalid page")
    return read_entries(**query, cursor=cursor, limit=limit)


@router.get("/view")
def journal_view(limit: int = Query(150, ge=1, le=1000), query=Depends(journal_query)):
    if not query["station"]:
        raise HTTPException(422, "Выберите станцию")
    return reports.journal_view(query, limit)


@router.get("/summary")
def journal_summary(query=Depends(journal_query)):
    return reports.summary(query)


@router.get("/open-tasks")
def open_tasks(station: str, query=Depends(journal_query)):
    return reports.tasks(query["allowed"], station)


@router.get("/analytics")
def analytics(query=Depends(journal_query), user=Depends(require_current_user)):
    if not get_user_permissions(user)["can_view_analytics"]:
        raise HTTPException(403, "Нет доступа к аналитике")
    return reports.analytics(query)


@router.get("/export")
def export_journal(
    fmt: Literal["csv", "xlsx"] = "xlsx",
    report: bool = False,
    query=Depends(journal_query),
    user=Depends(require_current_user),
):
    perms = get_user_permissions(user)
    if not perms["can_export"] or (report and not perms["can_view_analytics"]):
        raise HTTPException(403, "Нет доступа к экспорту")
    if not report and not query["station"]:
        raise HTTPException(422, "Выберите станцию")
    return reports.spreadsheet(query, report, fmt)


@router.get("/live")
async def live_stream(
    request: Request,
    station: str,
    editing: str | None = None,
    user=Depends(require_current_user),
):
    check_station_access(user, station, "view")
    if editing:
        check_station_access(user, station, "edit")
        row = await wagon_journal_collection.find_one({"_id": editing})
        if not row or row.get("station", "Восточная") != station:
            editing = None
    return live.response(user, station, editing, request.cookies.get("session_id"))


@router.get("/entries/{entry_id}/history")
async def record_history(entry_id: str, user=Depends(require_current_user)):
    row = await wagon_journal_collection.find_one({"_id": entry_id})
    if not row:
        raise HTTPException(404, "Запись удалена или недоступна")
    station = row.get("station", "Восточная")
    check_station_access(user, station, "view")
    snapshots = await asyncio.to_thread(history, entry_id, station)
    return {"current": row, "versions": snapshots, "labels": FIELD_LABELS}


@router.post("/entries")
async def create_entry(
    payload: JournalPayload, request: Request, user=Depends(require_editor_user)
):
    check_station_access(user, payload.station, "edit")
    enriched = calculate_entry_metrics(payload.model_dump())
    enriched["created_by"] = user.get("username", "")
    enriched["created_at"] = datetime.now().isoformat()
    res = await wagon_journal_collection.insert_one(enriched)
    live.notify({payload.station})

    await write_audit_log(
        request,
        user,
        "Создание записи",
        station=payload.station,
        target=f"{payload.workshop} • {payload.front} ({payload.work_date})",
        details=f"График: {payload.schedule_time}, Вагоны: {payload.fact_wagons}/{payload.plan_wagons}",
    )
    return {"_id": res.inserted_id, **enriched}


async def save_revision(request, existing, user, action, changes=None):
    revision = request.headers.get("X-Revision")
    if not revision:
        raise HTTPException(428, "Обновите страницу для загрузки версии записи")
    if revision != existing.get("revision", "0"):
        raise HTTPException(409, "Запись уже изменена. Обновите страницу.")
    data = None if changes is None else {**existing, **changes}
    if not await asyncio.to_thread(
        change_entry, existing, revision, data, user["username"], action
    ):
        raise HTTPException(
            409, "Запись уже изменена. Скопируйте свои правки и обновите страницу."
        )
    live.notify(
        {
            existing.get("station", "Восточная"),
            (data or existing).get("station", "Восточная"),
        }
    )
    if data is not None:
        changes["revision"] = data["revision"]


@router.put("/entries/{entry_id}")
async def update_entry(
    entry_id: str,
    payload: JournalPayload,
    request: Request,
    user=Depends(require_editor_user),
):
    existing = await wagon_journal_collection.find_one({"_id": entry_id})
    if not existing:
        raise HTTPException(404, "Запись не найдена")

    check_station_access(user, existing.get("station", "Восточная"), "edit")
    check_station_access(user, payload.station, "edit")

    if user.get("role") != "admin":
        rec_date = date.fromisoformat(existing["work_date"])
        if rec_date not in (date.today(), date.today() - timedelta(days=1)):
            raise HTTPException(
                403, "Редактирование доступно только за сегодня или вчера!"
            )

    enriched = calculate_entry_metrics(payload.model_dump())
    enriched["updated_by"] = user.get("username", "")
    await save_revision(request, existing, user, "Изменение", enriched)

    diffs = compute_entry_diff(existing, enriched)
    await write_audit_log(
        request,
        user,
        "Изменение записи",
        station=payload.station,
        target=f"{payload.workshop} • {payload.front} ({payload.work_date})",
        details="; ".join(diffs) if diffs else "Сохранено без изменения полей",
    )
    return {"_id": entry_id, **enriched}


@router.post("/entries/{entry_id}/close")
async def close_entry_task(
    entry_id: str,
    payload: CloseTaskPayload,
    request: Request,
    user=Depends(require_editor_user),
):
    existing = await wagon_journal_collection.find_one({"_id": entry_id})
    if not existing:
        raise HTTPException(404, "Запись не найдена")

    check_station_access(user, existing.get("station", "Восточная"), "edit")

    merged = {
        **existing,
        "start_at": payload.start_at.strip()
        if payload.start_at.strip()
        else existing.get("start_at", ""),
        "end_at": payload.end_at.strip(),
        "plan_wagons": payload.plan_wagons
        if payload.plan_wagons is not None
        else existing.get("plan_wagons", 0),
        "fact_wagons": payload.fact_wagons
        if payload.fact_wagons is not None
        else existing.get("fact_wagons", 0),
        "wagon_type": payload.wagon_type.strip()
        if payload.wagon_type.strip()
        else existing.get("wagon_type", ""),
        "reason_schedule": payload.reason_schedule,
        "reason_process": payload.reason_process,
        "reason_request": payload.reason_request,
    }

    enriched = calculate_entry_metrics(merged)
    enriched["updated_by"] = user.get("username", "")
    await save_revision(request, existing, user, "Завершение", enriched)

    await write_audit_log(
        request,
        user,
        "Завершение задачи",
        station=existing.get("station", ""),
        target=f"{existing.get('workshop')} • {existing.get('front')} ({existing.get('work_date')})",
        details=f"Окончание: {payload.end_at.replace('T', ' ')}, Факт вагонов: {merged['fact_wagons']}",
    )
    return {"_id": entry_id, **enriched}


@router.delete("/entries/{entry_id}")
async def delete_entry(
    entry_id: str, request: Request, user=Depends(require_editor_user)
):
    existing = await wagon_journal_collection.find_one({"_id": entry_id})
    if not existing:
        raise HTTPException(404, "Запись не найдена")

    check_station_access(user, existing.get("station", "Восточная"), "edit")

    if user.get("role") != "admin":
        rec_date = date.fromisoformat(existing["work_date"])
        if rec_date not in (date.today(), date.today() - timedelta(days=1)):
            raise HTTPException(403, "Удаление доступно только за сегодня или вчера!")

    await save_revision(request, existing, user, "Удаление")

    await write_audit_log(
        request,
        user,
        "Удаление записи",
        station=existing.get("station", ""),
        target=f"{existing.get('workshop')} • {existing.get('front')} ({existing.get('work_date')})",
        details=f"График: {existing.get('schedule_time')}, Вагоны: {existing.get('fact_wagons')}/{existing.get('plan_wagons')}",
    )
    return {"status": "deleted"}


def get_user_permissions(user: dict) -> dict:
    # Full access for admins
    if user.get("role") == "admin":
        return {
            "is_admin": True,
            "stations": {},
            "can_view_analytics": True,
            "can_export": True,
        }
    return {
        "is_admin": False,
        "stations": user.get("permissions", {}).get("stations", {}),
        "can_view_analytics": bool(
            user.get("permissions", {}).get("can_view_analytics", False)
        ),
        "can_export": bool(user.get("permissions", {}).get("can_export", False)),
    }


def check_station_access(user: dict, station: str, required: str = "view"):
    perms = get_user_permissions(user)
    if perms["is_admin"]:
        return
    level = perms["stations"].get(station, "none")
    if required == "view" and level not in ("view", "edit"):
        raise HTTPException(403, f"Нет доступа к просмотру: {station}")
    if required == "edit" and level != "edit":
        raise HTTPException(403, f"Нет прав на изменение записей: {station}")


@router.patch("/users/{user_id}/permissions")
async def update_user_permissions(
    user_id: str, payload: dict, request: Request, admin=Depends(require_admin_user)
):
    target_user = await users_collection.find_one({"_id": user_id})
    await users_collection.update_one(
        {"_id": user_id},
        {
            "$set": {
                "permissions": {
                    "stations": payload.get("stations", {}),
                    "can_view_analytics": bool(
                        payload.get("can_view_analytics", False)
                    ),
                    "can_export": bool(payload.get("can_export", False)),
                }
            }
        },
    )
    await write_audit_log(
        request,
        admin,
        "Изменение прав",
        target=target_user.get("username", user_id) if target_user else user_id,
        details=f"Аналитика: {payload.get('can_view_analytics')}, Экспорт: {payload.get('can_export')}",
    )
    return {"status": "ok"}


@router.get("/users")
async def list_wagon_users(admin=Depends(require_admin_user)):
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


class RenameStationPayload(BaseModel):
    old_name: str
    new_name: str


@router.post("/stations/rename")
async def rename_station(
    payload: RenameStationPayload, request: Request, admin=Depends(require_admin_user)
):
    old_name = payload.old_name.strip()
    new_name = payload.new_name.strip()
    if not old_name or not new_name or old_name == new_name:
        raise HTTPException(400, "Укажите корректное новое название станции")

    updated_stations = await asyncio.to_thread(rename_in_db, old_name, new_name)
    if updated_stations is None:
        raise HTTPException(409, "Проверьте исходное и новое название станции")

    await write_audit_log(
        request,
        admin,
        "Переименование станции",
        station=new_name,
        target=f"«{old_name}» → «{new_name}»",
        details="Обновлены справочники, записи журнала и права пользователей",
    )
    live.references_changed()
    return {"status": "ok", "stations": updated_stations}


@router.post("/refs/reset-defaults")
async def reset_references_to_default(admin=Depends(require_admin_user)):
    await app_settings_collection.update_one(
        {"_id": "wagon_refs"},
        {"$set": DEFAULT_REFS},
    )
    return {"status": "ok", **DEFAULT_REFS}


class ResetPasswordPayload(BaseModel):
    new_password: str


@router.post("/users/{user_id}/reset-password")
async def admin_reset_user_password(
    user_id: str,
    payload: ResetPasswordPayload,
    request: Request,
    admin=Depends(require_admin_user),
):
    new_pw = payload.new_password.strip()
    if len(new_pw) < 8:
        raise HTTPException(400, "Пароль должен содержать минимум 8 символов")

    target = await users_collection.find_one({"_id": user_id})
    if not target:
        raise HTTPException(404, "Пользователь не найден")

    await users_collection.update_one(
        {"_id": user_id},
        {"$set": {"password_hash": await asyncio.to_thread(hash_password, new_pw)}},
    )
    await sessions_collection.delete_many({"user_id": user_id})
    await write_audit_log(
        request,
        admin,
        "Сброс пароля",
        target=target.get("username", user_id),
        details="Администратор установил новый пароль",
    )
    return {"status": "ok"}


def _clean_text(val) -> str:
    return re.sub(r"\s+", " ", str(val or "")).strip()


def _parse_excel_date_strict(val) -> tuple[str, str]:
    """Возвращает (iso_date, error_msg)"""
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d"), ""
    if isinstance(val, date):
        return val.strftime("%Y-%m-%d"), ""
    s = _clean_text(val)
    if not s:
        return "", "Пустая дата"
    for fmt in ("%Y-%m-%d", "%d.%m.%Y", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(s[:10], fmt).strftime("%Y-%m-%d"), ""
        except ValueError:
            continue
    return "", f"Неверный формат даты: '{s}'"


def _parse_excel_dt_strict(val, fallback_date: str) -> tuple[str, str]:
    """Возвращает (iso_datetime, error_msg)"""
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%dT%H:%M"), ""
    s = _clean_text(val)
    if not s:
        return "", ""  # Пустой конец разрешён (задача в работе)
    for fmt in (
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M",
        "%d.%m.%Y %H:%M:%S",
        "%d.%m.%Y %H:%M",
        "%d.%m.%Y %H.%M",
    ):
        try:
            return datetime.strptime(s[:19], fmt).strftime("%Y-%m-%dT%H:%M"), ""
        except ValueError:
            continue
    # Если в ячейке только время (например "18:30" или "18.30")
    m = re.match(r"^(\d{1,2})[:.](\d{2})$", s)
    if m and fallback_date:
        hh, mm = int(m.group(1)), int(m.group(2))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return f"{fallback_date}T{hh:02d}:{mm:02d}", ""
    return "", f"Неверный формат времени: '{s}'"


@router.post("/import-excel/preview")
async def preview_excel_import(
    station: str = Form(...),
    file: UploadFile = File(...),
    user=Depends(require_editor_user),
):
    check_station_access(user, station, "edit")
    if not file.filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(400, "Загрузите файл в формате .xlsx или .xlsm")

    content = await file.read(16 * 1024 * 1024 + 1)
    if len(content) > 16 * 1024 * 1024:
        raise HTTPException(413, "Размер Excel превышает 16 МиБ")
    refs_doc = (
        await app_settings_collection.find_one({"_id": "wagon_refs"}) or DEFAULT_REFS
    )
    return await asyncio.to_thread(parse_excel, content, station, refs_doc)


def parse_excel(content, station, refs_doc):
    wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True, read_only=True)
    ws = wb[station] if station in wb.sheetnames else wb.worksheets[0]

    try:
        if (ws.max_row or 0) > 50000 or (ws.max_column or 0) > 128:
            raise HTTPException(413, "Лист превышает 50 000 строк или 128 столбцов")
        rows_iter = list(ws.iter_rows(values_only=True))
    finally:
        wb.close()
    if len(rows_iter) < 2:
        raise HTTPException(400, "Файл пустой")

    # Ищем строку заголовков (в первых 6 строках)
    header_idx = -1
    col_map = {}
    for idx, row in enumerate(rows_iter[:6]):
        headers = [_clean_text(c).lower() for c in row]
        if any("цех" in h for h in headers) and any("фронт" in h for h in headers):
            header_idx = idx
            for c_i, h in enumerate(headers):
                if h == "дата" or ("дата" in h and "work_date" not in col_map):
                    col_map["work_date"] = c_i
                elif h == "цех":
                    col_map["workshop"] = c_i
                elif h == "фронт":
                    col_map["front"] = c_i
                elif "время по графику" in h:
                    col_map["schedule_time"] = c_i
                elif "начало" in h:
                    col_map["start_at"] = c_i
                elif "конец" in h:
                    col_map["end_at"] = c_i
                elif h in ("план", "план вагонов") and "plan_wagons" not in col_map:
                    col_map["plan_wagons"] = c_i
                elif h in ("факт", "факт вагонов") and "fact_wagons" not in col_map:
                    col_map["fact_wagons"] = c_i
                elif "род" in h:
                    col_map["wagon_type"] = c_i
                elif "причин" in h and "график" in h:
                    col_map["reason_schedule"] = c_i
                elif "причин" in h and ("продолж" in h or "обработ" in h):
                    col_map["reason_process"] = c_i
                elif "причин" in h and "заяв" in h:
                    col_map["reason_request"] = c_i
            break

    if header_idx == -1:
        raise HTTPException(
            400, "Не найдена строка заголовков с колонками 'Дата', 'Цех', 'Фронт'"
        )

    station_refs = refs_doc.get("stations", {}).get(station, {})

    preview_rows = []
    blank_skipped = 0

    for excel_row_num, row in enumerate(
        rows_iter[header_idx + 1 :], start=header_idx + 2
    ):

        def cell(key):
            i = col_map.get(key)
            return row[i] if (i is not None and i < len(row)) else None

        raw_date = cell("work_date")
        workshop = _clean_text(cell("workshop"))
        front = _clean_text(cell("front"))
        raw_start = cell("start_at")

        # Пропускаем пустые строки с протянутыми формулами (как строки 4388+ на скриншоте)
        if (
            not _clean_text(raw_date)
            and not workshop
            and not front
            and not _clean_text(raw_start)
        ):
            blank_skipped += 1
            continue

        errors = []
        work_date, err_d = _parse_excel_date_strict(raw_date)
        if err_d:
            errors.append(err_d)

        if not workshop:
            errors.append("Не указан цех")
        elif station_refs and workshop not in station_refs:
            errors.append(
                f"Цех '{workshop}' не найден в справочнике станции '{station}'"
            )

        if not front:
            errors.append("Не указан фронт")
        elif (
            station_refs
            and workshop in station_refs
            and front not in station_refs[workshop]
        ):
            errors.append(f"Фронт '{front}' не найден в цеху '{workshop}'")

        sched = _clean_text(cell("schedule_time")).replace(".", ":")
        if not re.match(r"^\d{1,2}:\d{2}-\d{1,2}:\d{2}$", sched):
            errors.append(f"Неверный формат графика: '{sched}'")
        else:
            # Нормализуем к ЧЧ:ММ-ЧЧ:ММ
            p1, p2 = sched.split("-")
            h1, m1 = map(int, p1.split(":"))
            h2, m2 = map(int, p2.split(":"))
            sched = f"{h1:02d}:{m1:02d}-{h2:02d}:{m2:02d}"

        start_at, err_s = _parse_excel_dt_strict(raw_start, work_date)
        if not start_at:
            errors.append(err_s or "Не указано начало обработки")

        end_at, err_e = _parse_excel_dt_strict(cell("end_at"), work_date)
        if err_e:
            errors.append(err_e)

        if start_at and end_at:
            try:
                s_dt = datetime.fromisoformat(start_at)
                e_dt = datetime.fromisoformat(end_at)
                if e_dt < s_dt:
                    errors.append("Конец обработки раньше начала!")
                elif e_dt > s_dt + timedelta(hours=24):
                    errors.append("Разница между началом и концом больше 24 часов!")
            except ValueError:
                errors.append("Ошибка разбора даты/времени")

        try:
            plan_w = int(float(cell("plan_wagons") or 0))
            fact_w = int(float(cell("fact_wagons") or 0))
        except (ValueError, TypeError):
            plan_w, fact_w = 0, 0
            errors.append("План/Факт вагонов должны быть числами")

        preview_rows.append(
            {
                "excel_row": excel_row_num,
                "station": station,
                "work_date": work_date,
                "workshop": workshop,
                "front": front,
                "schedule_time": sched,
                "start_at": start_at,
                "end_at": end_at,
                "plan_wagons": plan_w,
                "fact_wagons": fact_w,
                "wagon_type": _clean_text(cell("wagon_type")),
                "reason_schedule": _clean_text(cell("reason_schedule")),
                "reason_process": _clean_text(cell("reason_process")),
                "reason_request": _clean_text(cell("reason_request")),
                "errors": errors,
            }
        )

    return {
        "sheet_used": ws.title,
        "blank_skipped": blank_skipped,
        "rows": preview_rows,
    }


@router.post("/import-excel/commit")
async def commit_excel_import(
    payload: dict, request: Request, user=Depends(require_editor_user)
):
    station = payload.get("station", "Восточная")
    check_station_access(user, station, "edit")
    rows = payload.get("rows", [])

    batch = []
    for r in rows:
        try:
            row = JournalPayload.model_validate({**r, "station": station})
            date.fromisoformat(row.work_date)
            enriched = calculate_entry_metrics(row.model_dump())
        except (TypeError, ValueError, AttributeError) as exc:
            raise HTTPException(422, f"Ошибка в строке {len(batch) + 1}") from exc
        enriched["created_by"] = f"{user.get('username', '')} (excel)"
        enriched["created_at"] = datetime.now().isoformat()
        batch.append(enriched)
    inserted = len(await wagon_journal_collection.insert_many(batch))
    if inserted:
        live.notify({station})

    await write_audit_log(
        request,
        user,
        "Импорт Excel",
        station=station,
        target=f"Загружено строк: {inserted}",
        details=f"Пакетный импорт в станцию {station}",
    )
    return {"status": "ok", "inserted": inserted}


@router.post("/audit-logs/login")
async def log_user_login(request: Request, user=Depends(require_current_user)):
    await write_audit_log(
        request, user, "Вход в систему", details="Успешная авторизация"
    )
    return {"status": "ok"}


@router.get("/audit-logs")
async def list_audit_logs(admin=Depends(require_admin_user)):
    doc = await app_settings_collection.find_one({"_id": "wagon_audit_logs"})
    latest = [e async for e in events.find().sort("created_at", -1).limit(500)]
    return (latest + (doc or {}).get("items", []))[:500]


class FeedbackCreatePayload(BaseModel):
    message: str
    station: str = ""


class FeedbackReplyPayload(BaseModel):
    reply: str


@router.get("/feedback")
async def list_feedback(user=Depends(require_current_user)):
    doc = await app_settings_collection.find_one({"_id": "wagon_feedback"})
    items = (doc or {}).get("items", [])
    if user.get("role") == "admin":
        return items
    username = user.get("username", "")
    return [x for x in items if x.get("username") == username]


@router.post("/feedback")
async def create_feedback(
    payload: FeedbackCreatePayload, request: Request, user=Depends(require_current_user)
):
    msg = payload.message.strip()
    if not msg:
        raise HTTPException(400, "Введите текст сообщения")

    doc = await app_settings_collection.find_one({"_id": "wagon_feedback"})
    items = (doc or {}).get("items", [])

    ticket = {
        "id": f"fb_{int(datetime.now().timestamp() * 1000)}",
        "username": user.get("username", "unknown"),
        "station": payload.station.strip(),
        "message": msg,
        "created_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "reply": "",
        "replied_by": "",
        "replied_at": "",
    }
    items.insert(0, ticket)
    if doc:
        await app_settings_collection.update_one(
            {"_id": "wagon_feedback"}, {"$set": {"items": items}}
        )
    else:
        await app_settings_collection.insert_one(
            {"_id": "wagon_feedback", "items": items}
        )

    await write_audit_log(
        request, user, "Обратная связь", station=ticket["station"], details=msg[:120]
    )
    return ticket


@router.post("/feedback/{ticket_id}/reply")
async def reply_feedback(
    ticket_id: str,
    payload: FeedbackReplyPayload,
    request: Request,
    admin=Depends(require_admin_user),
):
    reply_text = payload.reply.strip()
    if not reply_text:
        raise HTTPException(400, "Введите текст ответа")

    doc = await app_settings_collection.find_one({"_id": "wagon_feedback"})
    items = (doc or {}).get("items", [])
    found = None
    for it in items:
        if it.get("id") == ticket_id:
            it["reply"] = reply_text
            it["replied_by"] = admin.get("username", "admin")
            it["replied_at"] = datetime.now().strftime("%Y-%m-%d %H:%M")
            found = it
            break

    if not found:
        raise HTTPException(404, "Обращение не найдено")

    await app_settings_collection.update_one(
        {"_id": "wagon_feedback"}, {"$set": {"items": items}}
    )
    await write_audit_log(
        request,
        admin,
        "Ответ на обращение",
        target=found.get("username", ""),
        details=reply_text[:120],
    )
    return found
