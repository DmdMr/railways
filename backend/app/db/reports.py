"""Station-scoped aggregates and spreadsheet exports. Run in a worker thread."""

import csv
from contextlib import nullcontext
from io import TextIOWrapper
from tempfile import SpooledTemporaryFile

from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from sqlalchemy import Integer, case, cast, func, literal_column, union_all

from .database import engine, journal
from .pages import query_entries, read_entries

data = journal.c.data


def field(key):
    return data[key].as_string()


def totals():
    if engine.dialect.name == "postgresql":
        return (
            func.count().label("total"),
            func.count().filter(literal_column("schedule_ok")).label("schedOk"),
            func.count().filter(literal_column("time_ok")).label("timeOk"),
            func.coalesce(func.sum(literal_column("planned")), 0).label("planW"),
            func.coalesce(func.sum(literal_column("actual")), 0).label("factW"),
        )

    def amount(key):
        return func.coalesce(func.sum(cast(func.nullif(field(key), ""), Integer)), 0)

    return (
        func.count().label("total"),
        func.count(case((field("on_schedule") == "Да", 1))).label("schedOk"),
        func.count(case((field("time_status") == "Выполнено", 1))).label("timeOk"),
        amount("plan_wagons").label("planW"),
        amount("fact_wagons").label("factW"),
    )


def summary(query, connection=None):
    stmt, _, _, _ = query_entries(**query)
    with (
        nullcontext(connection) if connection is not None else engine.connect()
    ) as conn:
        return dict(
            conn.execute(stmt.with_only_columns(*totals(), maintain_column_froms=True))
            .mappings()
            .one()
        )


def tasks(allowed, station, connection=None):
    stmt, _, day, start = query_entries(allowed, station, None, None)
    with (
        nullcontext(connection) if connection is not None else engine.connect()
    ) as conn:
        count = conn.scalar(
            stmt.with_only_columns(func.count(), maintain_column_froms=True)
        )
        empty = (
            literal_column("btrim(coalesce(data->>'end_at','')) = ''")
            if engine.dialect.name == "postgresql"
            else func.trim(func.coalesce(field("end_at"), "")) == ""
        )
        active = stmt.where(empty)
        rows = conn.execute(
            active.order_by(day.desc(), start.desc(), journal.c._id.desc())
        )
        return {
            "count": count,
            "items": [{**doc, "_id": uid} for uid, doc, _, _ in rows],
        }


def journal_view(query, limit):
    with engine.connect() as conn:
        if engine.dialect.name == "postgresql":
            conn.execution_options(isolation_level="REPEATABLE READ")
        else:
            conn.exec_driver_sql("BEGIN")
        return {
            "page": read_entries(**query, limit=limit, cursor=None, connection=conn),
            "summary": summary(query, conn),
            "tasks": tasks(query["allowed"], query["station"], conn),
        }


def analytics(query, include_reasons=True):
    stmt, site, _, _ = query_entries(**query)
    ws = field("workshop")
    grouped = (
        stmt.with_only_columns(site.label("station"), ws.label("workshop"), *totals())
        .group_by(site, ws)
        .order_by(site, ws)
    )
    with engine.connect() as conn:
        groups = [dict(row) for row in conn.execute(grouped).mappings()]
        counts = []
        if include_reasons:
            parts = []
            for key in ("reason_schedule", "reason_process", "reason_request"):
                reason = field(key)
                parts.append(
                    stmt.with_only_columns(
                        ws.label("workshop"),
                        reason.label("reason"),
                        func.count().label("n"),
                    )
                    .where(func.trim(reason) != "")
                    .group_by(ws, reason)
                )
            counts = [dict(row) for row in conn.execute(union_all(*parts)).mappings()]
    return {
        "groups": groups,
        "reasons": counts,
        "totals": {
            k: sum(g[k] for g in groups)
            for k in ("total", "schedOk", "timeOk", "planW", "factW")
        },
    }


def export_rows(query, report):
    if report:
        yield [
            "Станция",
            "Цех",
            "Всего подач",
            "По графику (Да)",
            "График %",
            "Время (Вып.)",
            "Время %",
            "План ваг.",
            "Факт ваг.",
            "Вагоны %",
            "Клиентское соглашение",
        ]
        for g in analytics(query, False)["groups"]:
            a, b = [100 * g[k] / g["total"] for k in ("schedOk", "timeOk")]
            w = 100 * g["factW"] / g["planW"] if g["planW"] else 0
            yield [
                g["station"],
                g["workshop"],
                g["total"],
                g["schedOk"],
                f"{a:.2f}%",
                g["timeOk"],
                f"{b:.2f}%",
                g["planW"],
                g["factW"],
                f"{w:.2f}%",
                f"{(a + b + w) / 3:.2f}%",
            ]
        return
    yield [
        "Дата",
        "Цех",
        "Фронт",
        "Время по графику",
        "По графику",
        "Причина графика",
        "Начало",
        "Конец",
        "План время",
        "Факт время",
        "Итог по времени",
        "Причина обработки",
        "План вагонов",
        "Факт вагонов",
        "Вагоны %",
        "Итог вагоны",
        "Род ПС",
        "Причина заявки",
    ]
    keys = "work_date workshop front schedule_time on_schedule reason_schedule start_at end_at plan_duration fact_duration time_status reason_process plan_wagons fact_wagons wagon_pct wagon_status wagon_type reason_request".split()
    stmt, _, day, start = query_entries(**query)
    with engine.connect() as conn:
        rows = conn.execute(
            stmt.order_by(
                day.desc(), start.desc(), journal.c._id.desc()
            ).execution_options(yield_per=500)
        )
        for _, doc, _, _ in rows:
            yield [
                str(doc[k]) + "%" if k == "wagon_pct" and k in doc else doc.get(k, "")
                for k in keys
            ]


def spreadsheet(query, report, fmt):
    output = SpooledTemporaryFile(max_size=4 * 1024 * 1024)
    try:
        if fmt == "csv":
            mime = "text/csv"
            stream = TextIOWrapper(output, encoding="utf-8-sig", newline="")
            writer = csv.writer(stream, delimiter=";")
            for row in export_rows(query, report):
                writer.writerow(
                    [
                        "'" + v
                        if isinstance(v, str)
                        and v.lstrip().startswith(("=", "+", "-", "@"))
                        else v
                        for v in row
                    ]
                )
            stream.detach()
        else:
            mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            book = Workbook(write_only=True)
            sheet = book.create_sheet("Отчёт" if report else "Журнал")
            for i, row in enumerate(export_rows(query, report)):
                if i >= 1048576:
                    raise HTTPException(422, "Сократите период выгрузки")
                cells = []
                for value in row:
                    cell = WriteOnlyCell(sheet, value=value)
                    if isinstance(value, str):
                        cell.data_type = "s"
                    cells.append(cell)
                sheet.append(cells)
            book.save(output)
        output.seek(0)
    except Exception:
        output.close()
        raise

    def chunks():
        with output:
            while block := output.read(65536):
                yield block

    name = "report" if report else "journal"
    return StreamingResponse(
        chunks(),
        media_type=mime,
        headers={
            "Content-Disposition": f'attachment; filename="{name}.{fmt}"',
            "Cache-Control": "no-store",
        },
    )
