// Форма плана цехов на собрании: дерево Станция → Цех → Фронт → Время → Заявки.
// Дублирует структуру журнала диспетчера; план автоматически «перетекает» в журнал.
// Модуль инициализируется из journal.js через initPlan(deps).

const esc = (v) => String(v ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

let deps = null;          // { api, getRefs, getUser, getStation, canEditStation, reloadJournal }
let PL_ITEMS = [];        // заявки за выбранную дату
let PL_REVISIONS = {};    // _id -> revision (оптимистичная блокировка)
let PL_LOADED_DATE = "";
let PL_EXPANDED = new Set(); // развернутые узлы дерева (в рамках сессии)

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
  planLoad();
};

// Переключение режима: смена меняет дату смены, «Факт» — только режим отображения
window.planModeChange = () => {
  const mode = el("plMode").value;
  const dateEl = el("plDate");
  if (mode === "day" || mode === "night") {
    const prev = dateEl.value || localToday();
    // Сдвиг даты только если предыдущий режим был другой смены (не факт)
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
let PL_LAST_SHIFT = "";

// ---------- Загрузка ----------

async function planLoad(silent = false) {
  const station = el("plStation").value;
  const workDate = el("plDate").value;
  if (!station || !workDate) return;
  try {
    const data = await deps.api(`/api/wagon/plan/requests?station=${encodeURIComponent(station)}&work_date=${workDate}`);
    PL_ITEMS = data.items || [];
    PL_REVISIONS = Object.fromEntries(PL_ITEMS.map((it) => [it._id, it.revision ?? "0"]));
    PL_LOADED_DATE = workDate;
    planRender();
  } catch (e) {
    if (!silent) alert("Не удалось загрузить план: " + e.message);
  }
}

window.planLoad = () => planLoad();

// ---------- Рендер дерева: цех -> фронт -> время -> заявки ----------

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
  const orphanKey = "__вне справочника__";
  for (const it of PL_ITEMS) {
    const k = `${it.workshop}|${it.front}|${it.schedule_time}`;
    if (!known.has(k)) {
      if (!byKey.has(orphanKey)) byKey.set(orphanKey, []);
      byKey.get(orphanKey).push(it);
    }
  }

  const totalPlan = PL_ITEMS.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
  const withFact = PL_ITEMS.filter((i) => i.fact_wagons !== null && i.fact_wagons !== undefined).length;
  const summary = el("plSummaryBar");
  if (summary) {
    const shiftLabel = mode === "night" ? "ночная смена 20:00–08:00" : "дневная смена 08:00–20:00";
    summary.textContent = `Смена: ${shiftLabel}, дата ${el("plDate").value} • Заявок: ${PL_ITEMS.length} • План вагонов: ${totalPlan} • Факт внесён: ${withFact}/${PL_ITEMS.length}`;
  }
  hint.classList.toggle("hidden", PL_ITEMS.length > 0 || Object.keys(tree).length === 0);

  const nodes = [];
  for (const [wsName, fronts] of Object.entries(tree)) {
    const wsItems = PL_ITEMS.filter((i) => i.workshop === wsName);
    nodes.push(wsNode(wsName, fronts, wsItems, byKey, mode, editable));
  }
  if (byKey.has(orphanKey)) {
    const orphans = byKey.get(orphanKey);
    const node = document.createElement("div");
    node.className = "plan-ws-card plan-ws-orphan";
    node.appendChild(sectionHead(`⚠ ${orphanKey}`, orphans, true));
    const body = document.createElement("div");
    body.className = "plan-branch";
    for (const it of orphans) body.appendChild(mode === "fact" ? factRow(it, editable) : planRow(it, editable));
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
}

function sectionHead(title, items, expanded) {
  const head = document.createElement("div");
  head.className = "plan-ws-head";
  const wsPlan = items.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
  head.innerHTML = `<strong>${esc(title)}</strong><span class="muted">заявок: ${items.length}${items.length ? ", план вагонов: " + wsPlan : ""}</span>`;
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
  const head = sectionHead(wsName, wsItems, true);
  const body = document.createElement("div");
  body.className = "plan-branch";

  for (const [frName, times] of Object.entries(fronts || {})) {
    const frItems = wsItems.filter((i) => i.front === frName);
    const frBlock = document.createElement("div");
    frBlock.className = "plan-front-block";
    const frHead = sectionHead(frName, frItems, true);
    frHead.classList.add("plan-front-head");
    const frBody = document.createElement("div");
    frBody.className = "plan-branch";

    for (const t of times || []) {
      const tItems = byKey.get(`${wsName}|${frName}|${t}`) || [];
      const slot = document.createElement("div");
      slot.className = "plan-time-slot";
      slot.innerHTML = `<div class="plan-time-label">${esc(t)}</div>`;
      const list = document.createElement("div");
      list.className = "plan-rows";
      for (const it of tItems) list.appendChild(mode === "fact" ? factRow(it, editable) : planRow(it, editable));
      slot.appendChild(list);
      if (editable) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "secondary sm plan-add-btn";
        add.textContent = "+ Добавить заявку";
        add.addEventListener("click", () => openModal({ workshop: wsName, front: frName, schedule_time: t }));
        slot.appendChild(add);
      }
      frBody.appendChild(slot);
    }

    if (editable) {
      const addFr = document.createElement("button");
      addFr.type = "button";
      addFr.className = "secondary sm plan-add-btn";
      addFr.textContent = "+ Заявка на это время (другое окно)";
      addFr.addEventListener("click", () => openModal({ workshop: wsName, front: frName }));
      frBody.appendChild(addFr);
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

function badge(it) {
  const cls = { planned: "b-plan", in_progress: "b-proc", done: "b-done", moved: "b-moved" }[it.status] || "b-plan";
  return `<span class="plan-badge ${cls}">${STATUS_LABELS[it.status] || esc(it.status)}</span>`;
}

function planRow(it, editable) {
  const row = document.createElement("div");
  row.className = "plan-row";
  const pct = it.fact_pct === null || it.fact_pct === undefined ? "" : ` <span class="muted">факт ${it.fact_pct}%</span>`;
  row.innerHTML = `
    <div class="plan-row-main">
      <div>Заявка №${esc(it.seq || 1)} · ${esc(it.plan_wagons)} ваг. ${badge(it)}${pct}</div>
      <div class="muted" style="font-size:12px;">
        ${it.wagon_type ? "Род ПС: " + esc(it.wagon_type) : ""}${it.quality_plan ? (it.wagon_type ? " · " : "") + "качество: " + esc(it.quality_plan) : ""}${it.comment ? (it.wagon_type || it.quality_plan ? " · " : "") + esc(it.comment) : ""}
      </div>
    </div>
    <div class="plan-row-actions">
      ${editable && it.status !== "moved" ? `
        <button type="button" class="secondary sm" onclick="window.planEditRequest('${esc(it._id)}')">✏️ Правка</button>
        <button type="button" class="danger sm" onclick="window.planDeleteRequest('${esc(it._id)}')">🗑</button>
      ` : ""}
    </div>`;
  return row;
}

function factRow(it, editable) {
  const canFact = editable && planIsFactor() && it.status !== "moved";
  const row = document.createElement("div");
  row.className = "plan-row plan-row-fact";
  // datetime-local принимает только "YYYY-MM-DDTHH:MM" — обрезаем смещение TZ
  const localDt = (v) => (v || "").slice(0, 16);
  const startVal = localDt(it.start_at);
  const endVal = localDt(it.end_at);
  row.innerHTML = `
    <div class="plan-row-main">
      <div>Заявка №${esc(it.seq || 1)} · график ${esc(it.schedule_time)} ${badge(it)}</div>
      <div class="muted" style="font-size:12px;">План: ${esc(it.plan_wagons)} ваг.${it.wagon_type ? " · " + esc(it.wagon_type) : ""}${it.quality_plan ? " · кач.: " + esc(it.quality_plan) : ""}</div>
      ${canFact ? `
      <div class="grid-3" style="margin-top:8px;" id="factForm_${esc(it._id)}">
        <label class="fld"><span>Начало обработки</span><input type="datetime-local" name="start_at" value="${esc(startVal)}" /></label>
        <label class="fld"><span>Конец обработки</span><input type="datetime-local" name="end_at" value="${esc(endVal)}" /></label>
        <label class="fld"><span>Факт вагонов</span><input type="number" name="fact_wagons" min="0" value="${it.fact_wagons ?? ""}" /></label>
        <label class="fld"><span>Род ПС (факт)</span><select name="wagon_type_fact">${typeOptions(it.wagon_type_fact)}</select></label>
        <label class="fld"><span>Качество (факт)</span><select name="quality_fact">${qualityOptions(it.quality_fact)}</select></label>
        <label class="fld"><span>Комментарий</span><input type="text" name="fact_comment" maxlength="500" value="${esc(it.fact_comment || "")}" /></label>
      </div>
      <div style="margin-top:6px; display:flex; gap:8px;">
        <button type="button" class="success sm" onclick="window.planSaveFact('${esc(it._id)}')">💾 Сохранить факт</button>
      </div>` : ""}
      ${!canFact ? `<div class="muted" style="font-size:12px; margin-top:6px;">
        Факт: вагоны ${it.fact_wagons ?? "—"}${it.wagon_type_fact ? " · " + esc(it.wagon_type_fact) : ""}${it.quality_fact ? " · кач.: " + esc(it.quality_fact) : ""}${it.fact_by ? " · вносит: " + esc(it.fact_by) : ""}
      </div>` : ""}
    </div>`;
  return row;
}

function typeOptions(selected) {
  const types = deps.getRefs().wagon_types || [];
  return `<option value="">— не выбран —</option>` +
    types.map((t) => `<option value="${esc(t)}"${t === selected ? " selected" : ""}>${esc(t)}</option>`).join("");
}

function qualityOptions(selected) {
  const opts = deps.getRefs().quality_options || [];
  return `<option value="">— не выбрано —</option>` +
    opts.map((q) => `<option value="${esc(q)}"${q === selected ? " selected" : ""}>${esc(q)}</option>`).join("");
}

// ---------- Каскад справочников в модалке ----------

function fillSelect(id, values, selected, placeholder = "") {
  const sel = el(id);
  if (!sel) return;
  sel.replaceChildren();
  if (placeholder) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = placeholder;
    sel.appendChild(o);
  }
  for (const v of values) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v;
    if (v === selected) o.selected = true;
    sel.appendChild(o);
  }
}

window.planOnWorkshopChange = () => {
  const refs = deps.getRefs();
  const st = el("plStation").value;
  const ws = el("plfWorkshop").value;
  fillSelect("plfFront", Object.keys(refs.stations?.[st]?.[ws] || {}), "", "-- выберите фронт --");
  window.planOnFrontChange();
};

window.planOnFrontChange = () => {
  const refs = deps.getRefs();
  const st = el("plStation").value, ws = el("plfWorkshop").value, fr = el("plfFront").value;
  const times = refs.stations?.[st]?.[ws]?.[fr] || [];
  fillSelect("plfTime", times, "", "-- выберите окно --");
};

function openModal(prefill = {}) {
  const refs = deps.getRefs();
  const st = el("plStation").value;
  el("plFormErr").textContent = "";
  el("plEditId").value = prefill._id || "";
  el("planModalTitle").textContent = prefill._id ? "Правка заявки плана" : "Новая заявка плана";
  el("plfDate").value = prefill.work_date || el("plDate").value;
  fillSelect("plfWorkshop", Object.keys(refs.stations?.[st] || {}), prefill.workshop || "", "-- выберите цех --");
  window.planOnWorkshopChange();
  if (prefill.front) { el("plfFront").value = prefill.front; window.planOnFrontChange(); }
  if (prefill.schedule_time) el("plfTime").value = prefill.schedule_time;
  el("plfPlanW").value = prefill.plan_wagons ?? "";
  fillSelect("plfWagonType", refs.wagon_types || [], prefill.wagon_type || "", "-- не выбран --");
  fillSelect("plfQuality", refs.quality_options || [], prefill.quality_plan || "", "-- не выбрано --");
  el("plfComment").value = prefill.comment || "";
  el("planFormBackdrop").style.display = "flex";
}

window.planAddRow = () => openModal();

window.planEditRequest = (id) => {
  const it = PL_ITEMS.find((x) => x._id === id);
  if (it) openModal(it);
};

window.planCloseForm = () => { el("planFormBackdrop").style.display = "none"; };

window.planSaveRequest = async () => {
  const errEl = el("plFormErr");
  errEl.textContent = "";
  const payload = {
    station: el("plStation").value,
    work_date: el("plfDate").value,
    workshop: el("plfWorkshop").value,
    front: el("plfFront").value,
    schedule_time: el("plfTime").value,
    plan_wagons: Number(el("plfPlanW").value || 0),
    wagon_type: el("plfWagonType").value,
    quality_plan: el("plfQuality").value,
    comment: el("plfComment").value,
  };
  if (!payload.workshop || !payload.front || !payload.schedule_time || !payload.work_date) {
    errEl.textContent = "Заполните дату, цех, фронт и плановое время.";
    return;
  }
  const id = el("plEditId").value;
  try {
    if (id) {
      await deps.api(`/api/wagon/plan/requests/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Revision": PL_REVISIONS[id] ?? "0" },
        body: JSON.stringify(payload),
      });
    } else {
      await deps.api("/api/wagon/plan/requests", { method: "POST", body: JSON.stringify(payload) });
    }
    window.planCloseForm();
    await planLoad(true);
    deps.reloadJournal();
  } catch (e) {
    errEl.textContent = e.message || "Ошибка сохранения";
  }
};

window.planDeleteRequest = async (id) => {
  if (!confirm("Удалить заявку плана?")) return;
  try {
    await deps.api(`/api/wagon/plan/requests/${id}`, {
      method: "DELETE",
      headers: { "X-Revision": PL_REVISIONS[id] ?? "0" },
    });
    await planLoad(true);
    deps.reloadJournal();
  } catch (e) {
    alert(e.message);
  }
};

window.planToJournal = async (id) => {
  if (!confirm("Перенести заявку в журнал диспетчера (создастся запись «в работе»)?")) return;
  try {
    await deps.api(`/api/wagon/plan/requests/${id}/to-journal`, {
      method: "POST",
      headers: { "X-Revision": PL_REVISIONS[id] ?? "0" },
    });
    await planLoad(true);
    deps.reloadJournal();
  } catch (e) {
    alert(e.message);
  }
};

window.planSaveFact = async (id) => {
  const form = el("factForm_" + id);
  if (!form) return;
  const val = (name) => form.querySelector(`[name="${name}"]`)?.value ?? "";
  const payload = {
    start_at: val("start_at"),
    end_at: val("end_at"),
    fact_wagons: val("fact_wagons") === "" ? null : Number(val("fact_wagons")),
    wagon_type_fact: val("wagon_type_fact"),
    quality_fact: val("quality_fact"),
    fact_comment: val("fact_comment"),
  };
  try {
    await deps.api(`/api/wagon/plan/requests/${id}/fact`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Revision": PL_REVISIONS[id] ?? "0" },
      body: JSON.stringify(payload),
    });
    await planLoad(true);
    deps.reloadJournal();
  } catch (e) {
    alert("Факт не сохранён: " + e.message);
  }
};

// ---------- Инициализация ----------

export function initPlan(d) {
  deps = d;
  const role = d.getUser()?.role;
  // По умолчанию — текущая (дневная) смена; factor сразу видит форму факта
  el("plMode").value = role === "factor" ? "fact" : "day";
  el("plDate").value = localToday();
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
  fillSelect("plStation", stations, "");
  sel.value = prev && stations.includes(prev) ? prev : (stations[0] || "");
  if (sel.value) planLoad(true);
}
