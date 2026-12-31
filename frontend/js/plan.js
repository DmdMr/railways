// Форма плана цехов на собрании: заявка (план) + факт второй группой.
// Модуль инициализируется из journal.js через initPlan(deps).

const esc = (v) => String(v ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">");

let deps = null;          // { getRefs, getUser, getStation, reloadJournal }
let PL_ITEMS = [];        // заявки за выбранную дату
let PL_REVISIONS = {};    // _id -> revision (оптимистичная блокировка)
let PL_LOADED_DATE = "";

const STATUS_LABELS = {
  planned: "Запланирована",
  in_progress: "В работе",
  done: "Завершена",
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

// ---------- Загрузка ----------

async function planLoad(silent = false) {
  const station = el("plStation").value;
  const workDate = el("plDate").value;
  if (!station || !workDate) return;
  try {
    const data = await deps.api(`/api/wagon/plan/requests?station=${encodeURIComponent(station)}&work_date=${workDate}`);
    PL_ITEMS = (data.items || []).filter((it) => it.work_date === workDate);
    PL_REVISIONS = Object.fromEntries(PL_ITEMS.map((it) => [it._id, it.revision ?? "0"]));
    PL_LOADED_DATE = workDate;
    planRender();
  } catch (e) {
    if (!silent) alert("Не удалось загрузить план: " + e.message);
  }
}

window.planLoad = () => planLoad();

// ---------- Рендер списков ----------

function planRender() {
  const wrap = el("plGroups");
  const hint = el("plEmptyHint");
  if (!wrap) return;
  const mode = el("plMode").value;
  const editable = planCanEdit();

  // Группировка: цех -> заявки
  const byWs = new Map();
  for (const it of PL_ITEMS) {
    if (!byWs.has(it.workshop)) byWs.set(it.workshop, []);
    byWs.get(it.workshop).push(it);
  }

  const totalPlan = PL_ITEMS.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
  const withFact = PL_ITEMS.filter((i) => i.fact_wagons !== null && i.fact_wagons !== undefined).length;
  const summary = el("plSummaryBar");
  if (summary) {
    summary.textContent = PL_ITEMS.length
      ? `Заявок: ${PL_ITEMS.length} • Цехов: ${byWs.size} • План вагонов: ${totalPlan} • Факт внесён: ${withFact}/${PL_ITEMS.length}`
      : "";
  }
  hint.classList.toggle("hidden", PL_ITEMS.length > 0);

  wrap.replaceChildren(...[...byWs.entries()].map(([ws, items]) => {
    const card = document.createElement("div");
    card.className = "plan-ws-card";
    const wsPlan = items.reduce((s, i) => s + (Number(i.plan_wagons) || 0), 0);
    const head = document.createElement("div");
    head.className = "plan-ws-head";
    head.innerHTML = `<strong>${esc(ws)}</strong><span class="muted">заявок: ${items.length}, план вагонов: ${wsPlan}</span>`;
    card.appendChild(head);

    const list = document.createElement("div");
    list.className = "plan-rows";
    for (const it of items) list.appendChild(mode === "fact" ? factRow(it, editable) : planRow(it, editable));
    card.appendChild(list);
    return card;
  }));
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
      <div><strong>${esc(it.front)}</strong> · ${esc(it.schedule_time)} ${badge(it)}${pct}</div>
      <div class="muted" style="font-size:12px;">
        План: ${esc(it.plan_wagons)} ваг.${it.wagon_type ? " · " + esc(it.wagon_type) : ""}${it.quality_plan ? " · качество: " + esc(it.quality_plan) : ""}${it.comment ? " · " + esc(it.comment) : ""}
      </div>
    </div>
    <div class="plan-row-actions">
      ${editable && it.status !== "moved" ? `
        <button type="button" class="secondary sm" onclick="window.planEditRequest('${esc(it._id)}')">✏️ Правка</button>
        <button type="button" class="secondary sm" onclick="window.planToJournal('${esc(it._id)}')" title="Создать запись журнала «в работе»">→ В журнал</button>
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
      <div><strong>${esc(it.workshop)} · ${esc(it.front)}</strong> · график ${esc(it.schedule_time)} ${badge(it)}</div>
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
  const now = new Date();
  el("plDate").value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const role = d.getUser()?.role;
  // Режим по умолчанию: factor сразу видит форму факта
  if (role === "factor") el("plMode").value = "fact";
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
