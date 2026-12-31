// Форма плана цехов: UX повторяет «Журнал диспетчера» (inline-редактирование).
// Дерево Станция → Цех → Фронт → Временное окно → строки заявок прямо в таблице.
// Создание и правка заявок — без модальных окон: Enter / двойной клик, Esc — отмена.
// План автоматически «перетекает» в журнал диспетчера (синхронизация на бэкенде).
// Модуль инициализируется из journal.js через initPlan(deps).

let deps = null;          // { api, getRefs, getUser, getStation, canEditStation, reloadJournal }
let PL_ITEMS = [];        // заявки за выбранную дату смены
let PL_REVISIONS = {};    // _id -> revision (оптимистичная блокировка)
let PL_DRAFTS = new Map(); // "цех|фронт|окно" -> [черновые строки до сохранения]
let PL_EXPANDED = new Set();   // развернутые узлы дерева (в рамках сессии)
let PL_SEEDED = new Set();     // узлы, для которых уже применена авто-развертка
let PL_LAST_SHIFT = "";
let PL_SAVING = false;
let PL_EDITOR = null;

const STATUS_LABELS = {
  planned: "Запланирована",
  in_progress: "В работе",
  done: "Выполнена",
  moved: "В журнале",
};

function el(id) { return document.getElementById(id); }

function planCanEdit() {
  const role = deps.getUser()?.role;
  const st = el("plStation")?.value || deps.getStation();
  if (role === "admin") return true;
  if (!deps.canEditStation(st)) return false;
  return role !== "viewer";
}

function planIsFactor() {
  const role = deps.getUser()?.role;
  return role === "factor" || role === "editor" || role === "admin";
}

function planIsPlanner() {
  const role = deps.getUser()?.role;
  return role === "planner" || role === "editor" || role === "admin";
}

// ---------- Смены: дневная 08:00–20:00 (дата смены = сегодня),
//                ночная 20:00–08:00 (дата смены = следующий день) ----------

function localToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

window.planSetShift = (shift) => {
  const mode = el("plMode");
  if (mode) mode.value = shift;
  const base = el("plDate")?.value || localToday();
  el("plDate").value = shift === "night" ? addDays(base, 1) : base;
  PL_LAST_SHIFT = shift;
  planLoad();
};

// Переключение режима: смена меняет дату смены, «Факт» — только режим отображения
window.planModeChange = () => {
  const mode = el("plMode").value;
  const dateEl = el("plDate");
  if (mode === "day" || mode === "night") {
    const prev = dateEl.value || localToday();
    if (PL_LAST_SHIFT && PL_LAST_SHIFT !== mode) {
      dateEl.value = mode === "night" ? addDays(prev, 1) : addDays(prev, -1);
    } else if (!PL_LAST_SHIFT) {
      dateEl.value = mode === "night" ? addDays(localToday(), 1) : localToday();
    }
    PL_LAST_SHIFT = mode;
    planLoad();
  } else {
    PL_LAST_SHIFT = PL_LAST_SHIFT || "day";
    planRender();
  }
};

// ---------- Загрузка ----------

async function planLoad(silent = false) {
  const station = el("plStation").value;
  const workDate = el("plDate").value;
  if (!station || !workDate) return;
  try {
    const data = await deps.api(`/api/wagon/plan/requests?station=${encodeURIComponent(station)}&work_date=${workDate}`);
    PL_ITEMS = data.items || [];
    PL_REVISIONS = Object.fromEntries(PL_ITEMS.map((it) => [it._id, it.revision ?? "0"]));
    PL_DRAFTS = new Map();
    planRender();
  } catch (e) {
    if (!silent) alert("Не удалось загрузить план: " + e.message);
  }
}

window.planLoad = () => planLoad();

function planMessage(text, error = false) {
  const bar = el("plSummaryBar");
  if (bar) {
    bar.textContent = planSummaryText() + (text ? "  ·  " + text : "");
    bar.classList.toggle("sheetError", !!error);
  }
}

function planSummaryText() {
  const mode = el("plMode")?.value;
  const totalPlan = PL_ITEMS.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
  const withFact = PL_ITEMS.filter((i) => i.fact_wagons !== null && i.fact_wagons !== undefined).length;
  const shiftLabel = mode === "night" ? "ночная смена 20:00–08:00"
    : mode === "fact" ? "внесение факта" : "дневная смена 08:00–20:00";
  return `Смена: ${shiftLabel}, дата ${el("plDate")?.value || ""} • Заявок: ${PL_ITEMS.length}`
    + ` • План вагонов: ${totalPlan} • Факт внесён: ${withFact}/${PL_ITEMS.length}`;
}

// ---------- Рендер дерева: цех -> фронт -> время -> таблица заявок ----------

function planRender() {
  const wrap = el("plGroups");
  const hint = el("plEmptyHint");
  if (!wrap) return;
  const mode = el("plMode").value;
  const editable = planCanEdit();
  const refs = deps.getRefs();
  const station = el("plStation").value;
  const tree = refs.stations?.[station] || {};

  // Индексы заявок: "цех|фронт|время" -> список
  const byKey = new Map();
  for (const it of PL_ITEMS) {
    const k = `${it.workshop}|${it.front}|${it.schedule_time}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(it);
  }
  // Заявки вне справочника (справочник изменили) — показываем отдельной веткой
  const known = new Set();
  for (const ws of Object.keys(tree))
    for (const fr of Object.keys(tree[ws] || {}))
      for (const t of tree[ws][fr] || []) known.add(`${ws}|${fr}|${t}`);
  const orphans = PL_ITEMS.filter(
    (it) => !known.has(`${it.workshop}|${it.front}|${it.schedule_time}`)
  );

  // При первом просмотре раскрываем ветки с заявками, пустые остаются свёрнуты
  for (const wsName of Object.keys(tree)) {
    const key = `W:${wsName}`;
    if (!PL_SEEDED.has(key)) {
      PL_SEEDED.add(key);
      if (PL_ITEMS.some((i) => i.workshop === wsName)) PL_EXPANDED.add(key);
      for (const frName of Object.keys(tree[wsName] || {})) {
        const fkey = `F:${wsName}|${frName}`;
        if (!PL_SEEDED.has(fkey)) {
          PL_SEEDED.add(fkey);
          if (PL_ITEMS.some((i) => i.workshop === wsName && i.front === frName)) PL_EXPANDED.add(fkey);
        }
      }
    }
  }

  const nodes = [];
  for (const [wsName, fronts] of Object.entries(tree)) {
    const wsItems = PL_ITEMS.filter((i) => i.workshop === wsName);
    nodes.push(wsNode(wsName, fronts, wsItems, byKey, mode, editable));
  }
  if (orphans.length) {
    const node = document.createElement("div");
    node.className = "plan-ws-card plan-ws-orphan";
    node.appendChild(sectionHead("⚠ Вне справочника", orphans));
    const body = document.createElement("div");
    body.className = "plan-branch";
    const table = buildTable(null, null, null, orphans.map((item) => ({ item })), mode, editable);
    body.appendChild(table);
    node.appendChild(body);
    nodes.push(node);
  }
  if (!nodes.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.style.padding = "16px";
    empty.textContent = "Для станции нет цехов в справочнике. Добавьте их во вкладке «Администрирование → Станции и графики».";
    nodes.push(empty);
  }
  wrap.replaceChildren(...nodes);
  if (hint) hint.classList.toggle("hidden", PL_ITEMS.length > 0 || Object.keys(tree).length === 0);
  planMessage("");
}

function sectionHead(title, items) {
  const head = document.createElement("div");
  head.className = "plan-ws-head";
  const wsPlan = items.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
  const strong = document.createElement("strong");
  strong.textContent = title;
  const info = document.createElement("span");
  info.className = "muted";
  info.textContent = `заявок: ${items.length}${items.length ? ", план вагонов: " + wsPlan : ""}`;
  head.append(strong, info);
  return head;
}

function toggleable(headEl, key, bodyEl) {
  const caret = document.createElement("span");
  caret.className = "plan-caret";
  caret.textContent = PL_EXPANDED.has(key) ? "▾" : "▸";
  headEl.insertBefore(caret, headEl.firstChild);
  if (!PL_EXPANDED.has(key)) bodyEl.classList.add("hidden");
  headEl.classList.add("plan-clickable");
  headEl.addEventListener("click", () => {
    if (PL_EXPANDED.has(key)) { PL_EXPANDED.delete(key); } else { PL_EXPANDED.add(key); }
    bodyEl.classList.toggle("hidden");
    caret.textContent = PL_EXPANDED.has(key) ? "▾" : "▸";
  });
}

function wsNode(wsName, fronts, wsItems, byKey, mode, editable) {
  const card = document.createElement("div");
  card.className = "plan-ws-card";
  const head = sectionHead(wsName, wsItems);
  const body = document.createElement("div");
  body.className = "plan-branch";

  for (const [frName, times] of Object.entries(fronts || {})) {
    const frItems = wsItems.filter((i) => i.front === frName);
    const frBlock = document.createElement("div");
    frBlock.className = "plan-front-block";
    const frHead = sectionHead(frName, frItems);
    frHead.classList.add("plan-front-head");
    const frBody = document.createElement("div");
    frBody.className = "plan-branch";

    for (const t of times || []) {
      const saved = (byKey.get(`${wsName}|${frName}|${t}`) || []).map((item) => ({ item }));
      const drafts = (PL_DRAFTS.get(`${wsName}|${frName}|${t}`) || []).map((data) => ({ draft: data }));
      const rowsList = [...saved, ...drafts];
      const slot = document.createElement("div");
      slot.className = "plan-time-slot";
      const label = document.createElement("div");
      label.className = "plan-time-label";
      const labelBold = document.createElement("b");
      labelBold.textContent = t;
      label.appendChild(labelBold);
      if (!rowsList.length) {
        const empty = document.createElement("span");
        empty.className = "muted";
        empty.textContent = " пусто";
        label.appendChild(empty);
      }
      slot.appendChild(label);

      const table = buildTable(wsName, frName, t, rowsList, mode, editable);
      slot.appendChild(table);

      if (editable && planIsPlanner() && mode !== "fact") {
        // Строка-кнопка «добавить заявку» внутри таблицы окна (без модалки)
        const tr = document.createElement("tr");
        tr.className = "plan-add-row";
        const td = document.createElement("td");
        td.colSpan = factColumns(mode).length;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "secondary sm plan-add-btn";
        btn.textContent = "+ Добавить заявку";
        btn.title = "Новая строка прямо в таблице: заполните ячейки, Enter — создать";
        btn.addEventListener("click", () => {
          const key = `${wsName}|${frName}|${t}`;
          if (!PL_DRAFTS.has(key)) PL_DRAFTS.set(key, []);
          const draft = { plan_wagons: "", wagon_type: "", quality_plan: "", comment: "" };
          PL_DRAFTS.get(key).push(draft);
          PL_EXPANDED.add(`W:${wsName}`);
          PL_EXPANDED.add(`F:${wsName}|${frName}`);
          planRender();
          // автофокус в первую ячейку новой черновой строки
          const cell = el("plGroups")?.querySelector(
            `td.plan-draft[data-draft-key="${cssEscape(key)}"][data-field="plan_wagons"]`
          );
          if (cell) beginEdit(cell, null, draft, "");
        });
        td.appendChild(btn);
        tr.appendChild(td);
        table.tBodies[0].appendChild(tr);
      }
      frBody.appendChild(slot);
    }

    toggleable(frHead, `F:${wsName}|${frName}`, frBody);
    frBlock.appendChild(frHead);
    frBlock.appendChild(frBody);
    body.appendChild(frBlock);
  }

  toggleable(head, `W:${wsName}`, body);
  card.appendChild(head);
  card.appendChild(body);
  return card;
}

function cssEscape(v) {
  return window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, "\\$&");
}

// Колонки таблицы: план-режим и факт-режим
function factColumns(mode) {
  return mode === "fact"
    ? ["№", "План", "Начало", "Конец", "Факт", "Род ПС (факт)", "%"]
    : ["№", "План вагонов", "Род ПС (план)", "Качество", "Комментарий", ""];
}

// Полная таблица окна: thead + tbody со строками заявок/черновиков
function buildTable(wsName, frName, time, rowList, mode, editable) {
  const table = document.createElement("table");
  table.className = "plan-table";
  const thead = document.createElement("thead");
  const htr = document.createElement("tr");
  for (const c of factColumns(mode)) {
    const th = document.createElement("th");
    th.textContent = c;
    htr.appendChild(th);
  }
  thead.appendChild(htr);
  const tbody = document.createElement("tbody");
  let seq = 0;
  for (const entry of rowList) {
    if (entry.item) tbody.appendChild(savedRow(entry.item, ++seq, mode, editable));
    else tbody.appendChild(draftRow(wsName, frName, time, entry.draft, mode, editable));
  }
  table.append(thead, tbody);
  return table;
}

function badge(it) {
  const cls = { planned: "b-plan", in_progress: "b-proc", done: "b-done", moved: "b-moved" }[it.status] || "b-plan";
  const span = document.createElement("span");
  span.className = `plan-badge ${cls}`;
  span.textContent = STATUS_LABELS[it.status] || it.status || "";
  return span;
}

// Определения ячеек: [поле, тип редактора, группа прав]
const PLAN_CELLS = [
  ["plan_wagons", "number", "plan"],
  ["wagon_type", "select:wagon_types", "plan"],
  ["quality_plan", "select:quality_options", "plan"],
  ["comment", "text", "plan"],
];
const FACT_CELLS = [
  ["plan_wagons", "ro", "plan"],
  ["start_at", "datetime-local", "fact"],
  ["end_at", "datetime-local", "fact"],
  ["fact_wagons", "number", "fact"],
  ["wagon_type_fact", "select:wagon_types", "fact"],
];

function savedRow(it, seq, mode, editable) {
  const isFact = mode === "fact";
  const tr = document.createElement("tr");
  const num = document.createElement("td");
  num.className = "plan-num";
  num.appendChild(document.createTextNode(String(seq) + " "));
  num.appendChild(badge(it));
  tr.appendChild(num);

  for (const [field, kind, group] of (isFact ? FACT_CELLS : PLAN_CELLS)) {
    const td = document.createElement("td");
    const mayEdit = editable && (group === "fact" ? planIsFactor() : planIsPlanner());
    const readonly = kind === "ro" || !mayEdit;
    if (readonly) {
      td.className = "plan-ro";
    } else {
      td.className = "plan-editable";
      td.tabIndex = 0;
      td.dataset.id = it._id;
      td.dataset.field = field;
      td.dataset.kind = kind;
      td.title = "Двойной щелчок или Enter — правка · Tab — следующая ячейка · Esc — отменить";
      attachInline(td, it);
    }
    td.appendChild(document.createTextNode(cellText(it, field, kind)));
    tr.appendChild(td);
  }

  if (isFact) {
    const pct = document.createElement("td");
    pct.className = "plan-ro";
    pct.textContent = it.fact_pct === null || it.fact_pct === undefined ? "—" : it.fact_pct + "%";
    tr.appendChild(pct);
  } else if (editable && planIsPlanner()) {
    const td = document.createElement("td");
    td.className = "plan-row-actions";
    const del = document.createElement("button");
    del.type = "button";
    del.className = "danger sm";
    del.textContent = "🗑";
    del.title = "Удалить заявку (и автосозданную запись журнала)";
    del.addEventListener("click", () => window.planDeleteRequest(it._id));
    td.appendChild(del);
    tr.appendChild(td);
  } else {
    tr.appendChild(document.createElement("td"));
  }
  return tr;
}

function cellText(it, field, kind) {
  if (kind.startsWith("select")) return it[field] || "— выбрать —";
  if (field === "start_at" || field === "end_at") {
    return (it[field] || "").slice(0, 16).replace("T", " ") || "—";
  }
  const v = it[field];
  return v === null || v === undefined || v === "" ? "—" : String(v);
}

function draftRow(wsName, frName, time, draft, mode, editable) {
  const tr = document.createElement("tr");
  tr.className = "plan-draft-tr";
  const num = document.createElement("td");
  num.className = "plan-num muted";
  num.textContent = "новая";
  tr.appendChild(num);
  const key = `${wsName}|${frName}|${time}`;
  for (const [field, kind] of PLAN_CELLS) {
    const td = document.createElement("td");
    td.className = "plan-editable plan-draft";
    td.tabIndex = 0;
    td.dataset.draftKey = key;
    td.dataset.field = field;
    td.dataset.kind = kind;
    td.title = "Enter — ввести значение · после плана вагонов заявка создаётся автоматически";
    td.appendChild(document.createTextNode(draft[field] === "" || draft[field] == null ? "…" : String(draft[field])));
    attachInline(td, null, draft);
    tr.appendChild(td);
  }
  const td = document.createElement("td");
  td.className = "plan-row-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "secondary sm";
  cancel.textContent = "✕";
  cancel.title = "Убрать черновую строку";
  cancel.addEventListener("click", () => {
    const list = PL_DRAFTS.get(key) || [];
    const idx = list.indexOf(draft);
    if (idx >= 0) list.splice(idx, 1);
    if (!list.length) PL_DRAFTS.delete(key);
    planRender();
  });
  td.appendChild(cancel);
  tr.appendChild(td);
  return tr;
}

// ---------- Inline-редактирование (паттерн grid.js: Enter/F2/double-click) ----------

function editorInput(kind, value) {
  const refs = deps.getRefs();
  if (kind.startsWith("select:")) {
    const options = refs[kind.split(":")[1]] || [];
    const input = document.createElement("select");
    input.add(new Option("—", ""));
    for (const opt of new Set([...options, value])) if (opt) input.add(new Option(opt, opt));
    input.value = value || "";
    return input;
  }
  const input = document.createElement("input");
  if (kind === "number") input.type = "number";
  else if (kind === "datetime-local") input.type = "datetime-local";
  else input.type = "text";
  input.value = value ?? "";
  return input;
}

function normalizedValue(kind, raw) {
  const text = String(raw ?? "").trim();
  if (kind === "number") {
    if (text === "") return null;
    if (!/^\d{1,4}$/.test(text)) throw Error("Введите целое число 0–9999");
    return Number(text);
  }
  if (kind === "datetime-local") {
    if (text === "") return "";
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) throw Error("Формат: ГГГГ-ММ-ДД ЧЧ:ММ");
    return text.slice(0, 16).replace(" ", "T");
  }
  return text;
}

function attachInline(td, item, draft = null) {
  td.addEventListener("dblclick", () => beginEdit(td, item, draft));
  td.addEventListener("keydown", (e) => {
    if (e.target !== td) return;
    if (["Enter", "F2"].includes(e.key)) { e.preventDefault(); beginEdit(td, item, draft); }
    else if (/^[0-9]$/.test(e.key) && td.dataset.kind === "number") {
      e.preventDefault(); beginEdit(td, item, draft, e.key);
    }
  });
}

function beginEdit(cell, item, draft = null, seed) {
  if (PL_EDITOR) return;
  const kind = cell.dataset.kind || "text";
  const field = cell.dataset.field;
  const current = draft ? draft[field] : (item ? rawValue(item, field) : "");
  const input = editorInput(kind, seed ?? String(current ?? ""));
  const original = input.value;
  PL_EDITOR = { cell, input };
  cell.replaceChildren(input);
  input.focus();
  if (input.tagName === "INPUT" && input.type === "text" && seed === undefined) input.select();
  planMessage("Enter — сохранить · Tab — следующая ячейка · Esc — отменить");

  const finish = (cancel = false, dx = 0) => {
    if (PL_EDITOR?.input !== input) return;
    let value;
    try { if (!cancel) value = normalizedValue(kind, input.value); }
    catch (e) { PL_EDITOR = null; planRender(); planMessage(e.message, true); return; }
    PL_EDITOR = null;
    if (cancel) { planRender(); planMessage("Отменено"); return; }
    if (draft) {
      draft[field] = value ?? "";
      const changed = input.value !== original || seed !== undefined;
      // Черновик создаётся сразу после ввода плана вагонов — как в Excel-строке:
      // заявка появляется в таблице, остальные поля правятся inline по месту.
      if (field === "plan_wagons" && value !== null) {
        commitDraft(draft, cell.dataset.draftKey);
        return;
      }
      planRender();
      if (changed && dx) moveFocus({ draftKey: cell.dataset.draftKey, field }, dx, null, draft);
    } else if (item) {
      const id = item._id;
      const old = rawValue(item, field);
      planRender();
      if (String(value ?? "") !== String(old ?? "")) saveField(id, field, value);
      else planMessage("Без изменений");
      if (dx) moveFocus({ id, field }, dx, item, null);
    }
  };

  input.onkeydown = (e) => {
    e.stopPropagation();
    if (["Enter", "Tab", "Escape"].includes(e.key)) {
      e.preventDefault();
      finish(e.key === "Escape", e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0);
    }
  };
  input.onblur = () => {
    if (PL_EDITOR?.input !== input) return;
    try { normalizedValue(kind, input.value); }
    catch (err) { finish(true); planMessage(err.message + " · правка отменена", true); return; }
    finish();
  };
  if (input.tagName === "SELECT") input.onchange = () => finish(false, 1);
}

function rawValue(it, field) {
  if (field === "start_at" || field === "end_at") return (it[field] || "").slice(0, 16);
  const v = it[field];
  return v === null || v === undefined ? "" : String(v);
}

const ORDER_PLAN = ["plan_wagons", "wagon_type", "quality_plan", "comment"];
const ORDER_FACT = ["start_at", "end_at", "fact_wagons", "wagon_type_fact"];

function moveFocus(loc, dx, item, draft) {
  const order = ORDER_FACT.includes(loc.field) ? ORDER_FACT : ORDER_PLAN;
  const next = order[order.indexOf(loc.field) + dx];
  if (!next) return;
  let cell;
  if (draft) {
    cell = el("plGroups")?.querySelector(
      `td.plan-draft[data-draft-key="${cssEscape(loc.draftKey)}"][data-field="${next}"]`
    );
    if (cell) beginEdit(cell, null, draft);
  } else if (item) {
    cell = el("plGroups")?.querySelector(
      `td.plan-editable[data-id="${cssEscape(loc.id)}"][data-field="${next}"]`
    );
    if (cell) beginEdit(cell, PL_ITEMS.find((x) => x._id === loc.id) || item);
  }
}

// ---------- Сохранение ----------

async function saveField(id, field, value) {
  if (PL_SAVING) { planMessage("Подождите завершения предыдущего сохранения…", true); return; }
  PL_SAVING = true;
  planMessage("Сохранение…");
  try {
    const updated = await deps.api(`/api/wagon/plan/requests/${id}/field`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Revision": PL_REVISIONS[id] ?? "0" },
      body: JSON.stringify({ field, value }),
    });
    const idx = PL_ITEMS.findIndex((x) => x._id === id);
    if (idx >= 0) PL_ITEMS[idx] = updated;
    PL_REVISIONS[id] = updated.revision ?? "0";
    planRender();
    planMessage("Сохранено · изменения переданы в журнал диспетчера");
    deps.reloadJournal();
  } catch (e) {
    planRender();
    planMessage(e.message || "Ошибка сохранения", true);
    if (e.status === 409) await planLoad(true);
  } finally {
    PL_SAVING = false;
  }
}

async function commitDraft(draft, key) {
  const planW = String(draft.plan_wagons ?? "").trim();
  if (!/^\d{1,4}$/.test(planW)) {
    planRender();
    planMessage("Укажите план вагонов (число 0–9999) — заявка не создана", true);
    return;
  }
  const [workshop, front, schedule_time] = key.split("|");
  const payload = {
    station: el("plStation").value,
    work_date: el("plDate").value,
    workshop, front, schedule_time,
    plan_wagons: Number(planW),
    wagon_type: String(draft.wagon_type || ""),
    quality_plan: String(draft.quality_plan || ""),
    comment: String(draft.comment || ""),
  };
  if (PL_SAVING) { planMessage("Подождите завершения предыдущего сохранения…", true); return; }
  PL_SAVING = true;
  planMessage("Создание заявки…");
  try {
    const res = await deps.api("/api/wagon/plan/requests/batch", {
      method: "POST",
      body: JSON.stringify([payload]),
    });
    for (const it of res.items || []) {
      PL_ITEMS.push(it);
      PL_REVISIONS[it._id] = it.revision ?? "0";
    }
    const list = PL_DRAFTS.get(key) || [];
    const idx = list.indexOf(draft);
    if (idx >= 0) list.splice(idx, 1);
    if (!list.length) PL_DRAFTS.delete(key);
    PL_EXPANDED.add(`W:${workshop}`);
    PL_EXPANDED.add(`F:${workshop}|${front}`);
    planRender();
    planMessage("Заявка создана и передана в журнал диспетчера");
    deps.reloadJournal();
  } catch (e) {
    planRender();
    planMessage("Заявка не создана: " + (e.message || ""), true);
  } finally {
    PL_SAVING = false;
  }
}

window.planDeleteRequest = async (id) => {
  if (!confirm("Удалить заявку плана? Запись в журнале диспетчера тоже исчезнет (если факт не внесён).")) return;
  try {
    await deps.api(`/api/wagon/plan/requests/${id}`, {
      method: "DELETE",
      headers: { "X-Revision": PL_REVISIONS[id] ?? "0" },
    });
    PL_ITEMS = PL_ITEMS.filter((x) => x._id !== id);
    planRender();
    deps.reloadJournal();
  } catch (e) {
    planMessage(e.message, true);
    await planLoad(true);
  }
};

// Кнопка верхней панели: добавить заявку в первое окно первого фронта (быстрый старт)
window.planAddRow = () => {
  const refs = deps.getRefs();
  const station = el("plStation").value;
  const tree = refs.stations?.[station] || {};
  const wsName = Object.keys(tree)[0];
  const frName = wsName ? Object.keys(tree[wsName])[0] : "";
  const t = frName ? (tree[wsName][frName] || [])[0] : "";
  if (!wsName || !frName || !t) {
    planMessage("Нет цехов/фронтов в справочнике станции", true);
    return;
  }
  const key = `${wsName}|${frName}|${t}`;
  if (!PL_DRAFTS.has(key)) PL_DRAFTS.set(key, []);
  const draft = { plan_wagons: "", wagon_type: "", quality_plan: "", comment: "" };
  PL_DRAFTS.get(key).push(draft);
  PL_EXPANDED.add(`W:${wsName}`);
  PL_EXPANDED.add(`F:${wsName}|${frName}`);
  planRender();
  const cell = el("plGroups")?.querySelector(
    `td.plan-draft[data-draft-key="${cssEscape(key)}"][data-field="plan_wagons"]`
  );
  if (cell) beginEdit(cell, null, draft, "");
};

// ---------- Инициализация ----------

export function initPlan(d) {
  deps = d;
  const role = d.getUser()?.role;
  el("plMode").value = role === "factor" ? "fact" : "day";
  el("plDate").value = localToday();
  PL_LAST_SHIFT = role === "factor" ? "" : "day";
  window.planOnStationChange = () => planLoad();
}

export function planSyncControls() {
  if (!deps) return;
  const st = deps.getStation();
  const sel = el("plStation");
  if (sel && st && sel.value !== st) {
    if ([...sel.options].some((o) => o.value === st)) sel.value = st;
    planLoad();
  }
}

export function planFillStations(stations) {
  if (!deps) return;
  const sel = el("plStation");
  const prev = sel.value;
  const same = prev && stations.length === sel.options.length
    && stations.every((st, i) => sel.options[i]?.value === st);
  if (same) return; // справочник станций не менялся — лишняя перезагрузка не нужна
  fillSelectValues(sel, stations, prev && stations.includes(prev) ? prev : (stations[0] || ""));
  if (sel.value) planLoad(true);
}

function fillSelectValues(sel, values, selected) {
  sel.replaceChildren();
  for (const v of values) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v;
    if (v === selected) o.selected = true;
    sel.appendChild(o);
  }
}
