import {showGrid, deferGrid, clearGrid} from "./grid.js?v=31";
import {watch, editing, compareVersions} from "./live.js?v=31";
import { api } from "./api.js";
import { initAdmin } from "./admin.js";

import { attachPicker, setPickerValue, getPickerValue } from "./datetime_picker.js";
import { initAnalytics } from "./analytics.js";

import { initFeedback, loadFeedback, setFeedbackStation } from "./feedback.js";
import { initPlan, planFillStations, planSyncControls } from "./plan.js?v=32";

function applyTheme(theme) {
  const isLight = theme === "light";
  document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
  localStorage.setItem("wagon_ui_theme", isLight ? "light" : "dark");

  const btn = document.getElementById("btnThemeToggle");
  if (btn) {
    btn.textContent = isLight ? "🌙 Тёмная" : "☀️ Светлая";
  }
}

window.toggleTheme = () => {
  const current = document.documentElement.getAttribute("data-theme") || "dark";
  applyTheme(current === "dark" ? "light" : "dark");
};

applyTheme(localStorage.getItem("wagon_ui_theme") || "dark");



let REFS = { stations: {}, workshops: {}, reasons: [], wagon_types: [] };
function displayFields(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key, typeof value === "string" ? value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") : value
  ]));
}

let ENTRIES = [];
let editRevision, closeRevision;
function versionHeaders(revision) {
  return { "Content-Type": "application/json", "X-Revision": revision ?? "0" };
}
let CURRENT_USER = null;
let CURRENT_STATION = "";



const setText = (id, val) => {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
};



function setupDualScroll() {
  const topWrap = document.getElementById("topScrollWrap");
  const bottomWrap = document.getElementById("bottomScrollWrap");
  const topInner = document.getElementById("topScrollInner");
  const table = document.getElementById("journalMainTable");
  if (!topWrap || !bottomWrap || !topInner || !table) return;

  topInner.style.width = `${table.scrollWidth}px`;

  let syncingTop = false;
  let syncingBottom = false;

  topWrap.onscroll = () => {
    if (syncingTop) { syncingTop = false; return; }
    syncingBottom = true;
    bottomWrap.scrollLeft = topWrap.scrollLeft;
  };

  bottomWrap.onscroll = () => {
    if (syncingBottom) { syncingBottom = false; return; }
    syncingTop = true;
    topWrap.scrollLeft = bottomWrap.scrollLeft;
  };
}

function getAllowedStations() {
  const all = Object.keys(REFS.stations || {});
  if (CURRENT_USER?.role === "admin") return all;
  const stPerms = CURRENT_USER?.permissions?.stations || {};
  return all.filter(st => stPerms[st] === "view" || stPerms[st] === "edit");
}

function canEditStation(station) {
  if (CURRENT_USER?.role === "admin") return true;
  return CURRENT_USER?.permissions?.stations?.[station] === "edit";
}


function renderStationTabs() {
  const allowed = getAllowedStations();
  const bar = document.getElementById("stationTabsBar");
  if (!bar) return;

  if (allowed.length === 0) {
    CURRENT_STATION = "";
    bar.innerHTML = `<div style="color:#dc2626; font-weight:600; padding:8px;">У вас нет доступа ни к одной станции. Обратитесь к администратору.</div>`;
    return;
  }

  if (!CURRENT_STATION || !allowed.includes(CURRENT_STATION)) {
    CURRENT_STATION = allowed[0];
  }

  bar.replaceChildren(...allowed.map(st => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sheet-tab" + (st === CURRENT_STATION ? " active" : "");
    button.textContent = st;
    button.onclick = () => window.selectStation(st);
    return button;
  }));
}


window.selectStation = (st) => {
  CURRENT_STATION = st;
  renderStationTabs();
  populateStaticSelects();
  setFeedbackStation(st);
  watch(CURRENT_STATION, refreshLive, loadPage);
};


window.switchTab = (tab) => {
  document.getElementById("viewJournal").classList.toggle("hidden", tab !== "journal");
  document.getElementById("viewPlan").classList.toggle("hidden", tab !== "plan");
  document.getElementById("viewAnalytics").classList.toggle("hidden", tab !== "analytics");
  document.getElementById("viewAdmin").classList.toggle("hidden", tab !== "admin");
  document.getElementById("viewFeedback").classList.toggle("hidden", tab !== "feedback");
  document.getElementById("tabBtnJournal").className = tab === "journal" ? "" : "secondary";
  document.getElementById("tabBtnPlan").className = tab === "plan" ? "" : "secondary";
  document.getElementById("tabBtnAnalytics").className = tab === "analytics" ? "" : "secondary";
  document.getElementById("tabBtnAdmin").className = tab === "admin" ? "" : "secondary";
  document.getElementById("tabBtnFeedback").className = tab === "feedback" ? "" : "secondary";
  if (tab === "plan") { planSyncControls(); }
  if (tab === "analytics") initAnalytics(getAllowedStations(), CURRENT_USER.role === "admin" || CURRENT_USER.permissions?.can_export);
  if (tab === "feedback") loadFeedback();
};


async function init() {
  try {
    const me = await api("/api/auth/me");
    // Если пользователь не авторизован — показываем окно логина!
    if (!me || !me.is_authenticated) {
      document.getElementById("loginSection").classList.remove("hidden");
      document.getElementById("appSection").classList.add("hidden");
      document.getElementById("navTabs").classList.add("hidden");
      document.getElementById("userPanel").classList.add("hidden");
      return;
    }

    CURRENT_USER = me;

    document.getElementById("loginSection").classList.add("hidden");
    document.getElementById("appSection").classList.remove("hidden");
    document.getElementById("navTabs").classList.remove("hidden");
    document.getElementById("userPanel").classList.remove("hidden");
    document.getElementById("userInfo").textContent = `${CURRENT_USER.username} (${CURRENT_USER.role})`;

    // Вызовите один раз при запуске init():
    attachPicker("closeTaskStart", { withTime: true, onSelect: () => window.updateCloseTaskPreview() });
    attachPicker("closeTaskEnd", { withTime: true, onSelect: () => window.updateCloseTaskPreview() });

    attachPicker("fDate", { withTime: false });
    attachPicker("fStart", { withTime: true, onSelect: () => window.onStartChange() });
    attachPicker("fEnd", { withTime: true, onSelect: () => window.updateFormPreview() });


    if (CURRENT_USER.role === "admin") {
      document.getElementById("tabBtnAdmin").classList.remove("hidden");
    }

    const canSeePlan = ["planner", "factor"].includes(CURRENT_USER.role)
      || getAllowedStations().some(st => canEditStation(st));
    if (canSeePlan) {
      document.getElementById("tabBtnPlan")?.classList.remove("hidden");
    }
    initPlan({
      api, getRefs: () => REFS, getUser: () => CURRENT_USER,
      getStation: () => CURRENT_STATION, canEditStation,
      reloadJournal: () => { if (!document.getElementById("viewJournal").classList.contains("hidden")) loadPage(false, true); },
    });

    const canSeeAnalytics = CURRENT_USER.role === "admin" || !!CURRENT_USER.permissions?.can_view_analytics;
    if (canSeeAnalytics) {
      document.getElementById("tabBtnAnalytics")?.classList.remove("hidden");
    }


    await loadAll();

    await initFeedback(CURRENT_USER, CURRENT_STATION);


    if (CURRENT_USER.role === "admin") {
      initAdmin(REFS, loadAll);
    }
    window.switchTab("journal");

  } catch (err) {
    console.error("Ошибка инициализации:", err);
    document.getElementById("loginSection").classList.remove("hidden");
  }
}




window.login = async () => {
  document.getElementById("loginErr").textContent = "";
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        username: document.getElementById("loginUser").value,
        password: document.getElementById("loginPass").value
      })
    });
    await api("/api/wagon/audit-logs/login", { method: "POST" }).catch(() => {});

    await init();
  } catch (e) {
    document.getElementById("loginErr").textContent = e.message;
  }
};

window.logout = async () => {
  await api("/api/auth/logout", { method: "POST" });
  location.reload();
};

let tasks = {items: [], count: 0};
let summary = {};
let nextCursor = null;
let activeRequest;
let dataReady = false;

function journalParams() {
  const params = new URLSearchParams({station: CURRENT_STATION});
  const fields = {since:"fltDate", until:"fltUntil", workshop:"fltWorkshop",
    front:"fltFront", on_schedule:"fltSched", time_status:"fltTime"};
  for (const [name, id] of Object.entries(fields)) {
    const value = document.getElementById(id).value;
    if (value) params.set(name, value);
  }
  return params;
}

async function loadAll() {
  REFS = await api("/api/wagon/refs");
  renderStationTabs();
  populateStaticSelects();
  planFillStations(getAllowedStations());
  await watch(CURRENT_STATION, refreshLive, loadPage);
}

let retryLive;
function refreshLive() {
  clearTimeout(retryLive);
  if (!dataReady) {
    if (activeRequest) retryLive = setTimeout(refreshLive, 800);
    return;
  }
  loadPage(false, true);
}

async function loadPage(more = false, background = false) {
  if (deferGrid(() => loadPage(more, background))) return;
  const previous = background ? ENTRIES : [];
  activeRequest?.abort();
  const request = activeRequest = new AbortController();
  const opts = {signal: request.signal};
  const bar = document.getElementById("tableLimitBar");
  dataReady = false;
  if (!more && !background) {
    ENTRIES = [];
    tasks = {items: [], count: 0};
    nextCursor = null;
    clearGrid();
    document.getElementById("activeTasksPanel").classList.add("hidden");
    for (const id of ["stTotal","stShown","stSchedPct","stTimePct","stWagonPct","stClientAgree","accQuickMeta"])
      document.getElementById(id)?.replaceChildren("—");
  }
  if (!CURRENT_STATION) {
    activeRequest = null;
    bar.textContent = "Нет доступных станций";
    return;
  }
  if (!background) bar.textContent = "Загрузка…";
  const params = journalParams();
  const page = new URLSearchParams(params);
  page.set("limit", "150");
  if (more) page.set("cursor", nextCursor);
  try {
    const view = more ? null : await api("/api/wagon/view?" + page, opts);
    const result = more ? await api("/api/wagon/entries?" + page, opts) : view.page;
    const metrics = more ? summary : view.summary;
    const unfinished = more ? tasks : view.tasks;
    if (activeRequest !== request) return;
    // Re-read previously loaded pages so a remote edit does not collapse the table.
    while (background && result.next_cursor && result.items.length < previous.length) {
      page.set("cursor", result.next_cursor);
      const extra = await api("/api/wagon/entries?" + page, opts);
      if (activeRequest !== request) return;
      result.items.push(...extra.items);
      result.next_cursor = extra.next_cursor;
    }
    const rows = new Map((more ? ENTRIES : []).map(row => [row._id, row]));
    for (const row of result.items) rows.set(row._id, row);
    if (deferGrid(() => loadPage(more, background))) {dataReady = true; return;}
    ENTRIES = [...rows.values()];
    nextCursor = result.next_cursor;
    summary = metrics;
    tasks = unfinished;
    dataReady = true;
    drawJournal(previous);
    const error = document.getElementById("sheetLoadError");
    if (error) error.hidden = true;
  } catch (err) {
    if (activeRequest !== request) return;
    console.error("Journal load or render failed", err);
    const error = document.getElementById("sheetLoadError");
    if (error) {
      error.textContent = "Не удалось обновить журнал. " + err.message;
      error.hidden = false;
    }
    bar.textContent = err.message + " ";
    const retry = document.createElement("button");
    retry.textContent = "Повторить";
    retry.onclick = () => loadPage(more);
    bar.append(retry);
  } finally {
    if (activeRequest === request) activeRequest = null;
  }
}

window.renderTable = () => loadPage();

function populateStaticSelects() {
  const editableStations = getAllowedStations().filter(st => canEditStation(st));
  const activeWorkshops = Object.keys(REFS.stations?.[CURRENT_STATION] || {});

  fillSelect("fltWorkshop", activeWorkshops, "Все цеха станции");
  const fltFront = document.getElementById("fltFront");
  if (fltFront) {
    fillSelect("fltFront", [], "Все фронты");
    fltFront.disabled = true;
  }

  fillSelect("closeTaskReason", REFS.reasons || [], "-- Без отклонений --");

  fillSelect("fStation", editableStations, "-- Выберите станцию --");
  fillSelect("fReasonSched", REFS.reasons || [], "");
  fillSelect("fReasonProc", REFS.reasons || [], "");
  fillSelect("fReasonReq", REFS.reasons || [], "");
  fillSelect("fWagonType", REFS.wagon_types || [], "");
}




function fillSelect(id, items, emptyLabel) {
  const el = document.getElementById(id);
  if (!el) return;
  el.replaceChildren(new Option(emptyLabel, ""), ...items.map(x => new Option(x, x)));
}

window.onStationChange = () => {
  const st = document.getElementById("fStation").value;
  const workshops = (st && REFS.stations?.[st]) ? Object.keys(REFS.stations[st]) : [];
  fillSelect("fWorkshop", workshops, "-- Выберите цех --");
  fillSelect("fFront", [], "-- Выберите фронт --");
  fillSelect("fSched", [], "-- Выберите время --");
  window.updateFormPreview();
};

window.onWorkshopChange = () => {
  const st = document.getElementById("fStation").value;
  const ws = document.getElementById("fWorkshop").value;
  const fronts = (st && ws && REFS.stations?.[st]?.[ws]) ? Object.keys(REFS.stations[st][ws]) : [];
  fillSelect("fFront", fronts, "-- Выберите фронт --");
  fillSelect("fSched", [], "-- Выберите время --");
  window.updateFormPreview();
};

window.onFilterWorkshopChange = () => {
  const ws = document.getElementById("fltWorkshop").value;
  const fltFront = document.getElementById("fltFront");

  if (!ws) {
    fillSelect("fltFront", [], "Все фронты");
    fltFront.disabled = true;
  } else {
    const fronts = Object.keys(REFS.stations?.[CURRENT_STATION]?.[ws] || {});
    fillSelect("fltFront", fronts, "Все фронты цеха");
    fltFront.disabled = false;
  }

  window.renderTable();
};


window.onFrontChange = () => {
  const st = document.getElementById("fStation").value;
  const ws = document.getElementById("fWorkshop").value;
  const fr = document.getElementById("fFront").value;
  const times = (st && ws && fr && REFS.stations?.[st]?.[ws]?.[fr]) ? REFS.stations[st][ws][fr] : [];
  fillSelect("fSched", times, "-- Выберите время --");
  window.updateFormPreview();
};



let TASK_SOUND_ENABLED = true;
const NOTIFIED_TASKS = new Set(); 

let ACTIVE_TASK_WS_FILTER = "ALL";

window.selectActiveTaskWorkshop = (ws) => {
  ACTIVE_TASK_WS_FILTER = ws;
  drawJournal();
};


// Мягкий двойной перезвон без резких звуков
let taskAudio;
function playGentleChime(isUrgent = false) {
  if (!TASK_SOUND_ENABLED || navigator.userActivation?.hasBeenActive === false) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = taskAudio ??= new AudioCtx();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const notes = isUrgent ? [523.25, 659.25, 587.33] : [523.25, 659.25]; // До5 -> Ми5 (спокойный мажор)

    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine"; // чистая мягкая волна без дребезга
      osc.frequency.value = freq;

      const t0 = ctx.currentTime + i * 0.16;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.07, t0 + 0.03); // тихая комфортная громкость
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.48);
    });
  } catch (e) {
    // Игнорируем, если браузер ещё ждёт первого клика по странице
  }
}

window.toggleTaskSound = () => {
  TASK_SOUND_ENABLED = !TASK_SOUND_ENABLED;
  const btn = document.getElementById("btnToggleSound");
  if (btn) btn.textContent = TASK_SOUND_ENABLED ? "🔔 Звук: Вкл" : "🔕 Звук: Выкл";
  if (TASK_SOUND_ENABLED) playGentleChime(false); // проиграет тестовый мягкий дзынь
};

// Расчёт дедлайна строго от планового времени графика + 30 минут (например 09:00-11:00 -> 11:30)
function getTaskDeadlineInfo(task) {
  if (!task?.schedule_time) return null;
  const baseStr = (task.start_at && task.start_at.trim())
    ? task.start_at
    : (task.work_date ? `${task.work_date}T00:00` : "");
  if (!baseStr) return null;
  const startDt = new Date(baseStr);
  if (isNaN(startDt.getTime())) return null;


  const [sStr, eStr] = task.schedule_time.split("-");
  const [h1, m1] = sStr.split(":").map(Number);
  const [h2, m2] = eStr.split(":").map(Number);
  const planMins = (((h2 * 60 + m2) - (h1 * 60 + m1)) + 1440) % 1440;

  const schedStart = new Date(startDt);
  schedStart.setHours(h1, m1, 0, 0);
  if (startDt.getTime() - schedStart.getTime() < -12 * 3600000) schedStart.setDate(schedStart.getDate() - 1);
  else if (schedStart.getTime() - startDt.getTime() < -12 * 3600000) schedStart.setDate(schedStart.getDate() + 1);

  const schedEnd = new Date(schedStart.getTime() + planMins * 60000);         // напр. 11:00
  const graceDeadline = new Date(schedEnd.getTime() + 30 * 60000);          // напр. 11:30

  const now = Date.now();
  const minsLeftToBase = Math.round((schedEnd.getTime() - now) / 60000);
  const minsLeftToGrace = Math.round((graceDeadline.getTime() - now) / 60000);

  return {
    schedStart,
    schedEnd,
    graceDeadline,
    planMins,
    minsLeftToBase,
    minsLeftToGrace,
    fmtSchedEnd: schedEnd.toTimeString().slice(0, 5),
    fmtGrace: graceDeadline.toTimeString().slice(0, 5),
  };
}






function drawJournal(previous = []) {
  if (deferGrid(() => loadPage(false, true))) return;
  if (!dataReady) return;
  const isAdmin = CURRENT_USER?.role === "admin";
  const canEdit = canEditStation(CURRENT_STATION);
  const canExport = isAdmin || !!CURRENT_USER?.permissions?.can_export;

  document.getElementById("btnAddRecord")?.classList.toggle("hidden", !canEdit);
  document.getElementById("btnImportExcel")?.classList.toggle("hidden", !canEdit);
  document.getElementById("btnExportCsv")?.classList.toggle("hidden", !canExport);
  document.getElementById("thActions")?.classList.remove("hidden");

  // Show journal rows even if a separate task card or KPI fails to render.
  const visibleRows = ENTRIES;
  // 4. Отрисовка строк таблицы (кнопки действий теперь в самом первом столбце слева)
  const tbody = document.getElementById("journalBody");
  showGrid(visibleRows, previous, {
    user: CURRENT_USER.id || CURRENT_USER.username, station: CURRENT_STATION,
    refs: REFS, canEdit, reload: () => loadPage(false,true)
  });
  tbody.onclick = event => {
    const action = event.target.closest("button")?.dataset;
    if (action?.history !== undefined) compareVersions(visibleRows[action.history]._id, null, loadPage, false, canEdit);
    if (action?.edit !== undefined) window.openForm(visibleRows[action.edit]);
    if (action?.remove !== undefined) window.deleteRecord(visibleRows[action.remove]._id);
  };

  // 5. Синхронизация верхнего и нижнего горизонтальных скроллбаров
  setupDualScroll();

  document.getElementById("btnExportXlsx").classList.toggle("hidden", !canExport);
  document.getElementById("stTotal").textContent = tasks.count;
  const openTasks = tasks.items;
  const panel = document.getElementById("activeTasksPanel");
  const grid = document.getElementById("activeTasksGrid");
  if (panel && grid) {
    panel.classList.toggle("hidden", openTasks.length === 0);
    document.getElementById("activeTasksCount").textContent = openTasks.length;
    let shouldChimeWarn = false;
    let shouldChimeUrgent = false;
        // Группируем открытые задачи по цехам
    const wsCounts = Object.create(null);
    openTasks.forEach(t => {
      const w = t.workshop || "Без цеха";
      wsCounts[w] = (wsCounts[w] || 0) + 1;
    });
    const wsNames = Object.keys(wsCounts);

    // Если выбранный ранее цех уже закрыл все задачи — возвращаемся на "ALL"
    if (ACTIVE_TASK_WS_FILTER !== "ALL" && !wsCounts[ACTIVE_TASK_WS_FILTER]) {
      ACTIVE_TASK_WS_FILTER = "ALL";
    }

    const wsTabsEl = document.getElementById("activeTasksWorkshopTabs");
    if (wsTabsEl) {
      if (wsNames.length > 1) {
        wsTabsEl.classList.remove("hidden");
        wsTabsEl.replaceChildren("Цех (" + CURRENT_STATION + ") ");
        for (const name of ["ALL", ...wsNames]) {
          const button = document.createElement("button");
          button.className = "ws-subtab" + (ACTIVE_TASK_WS_FILTER === name ? " active" : "");
          button.textContent = name === "ALL" ? "Все цеха " + openTasks.length : name + " " + wsCounts[name];
          button.onclick = () => window.selectActiveTaskWorkshop(name);
          wsTabsEl.append(button);
        }
      } else {
        wsTabsEl.classList.add("hidden");
        wsTabsEl.innerHTML = "";
      }
    }

    const visibleOpenTasks = ACTIVE_TASK_WS_FILTER === "ALL"
      ? openTasks
      : openTasks.filter(t => (t.workshop || "Без цеха") === ACTIVE_TASK_WS_FILTER);


    grid.innerHTML = visibleOpenTasks.map((row, index) => {
      const t = displayFields(row);
      const info = getTaskDeadlineInfo(t);
      const taskKey = t._id || `${t.workshop}_${t.front}_${t.start_at}`;

      let borderCol = "rgba(227,176,75,0.45)";
      let blinkClass = "";
      let badgeHtml = "";

      if (info) {
        if (info.minsLeftToGrace <= 0) {
          borderCol = "var(--loss)";
          blinkClass = "task-card-blink-urgent";
          badgeHtml = `<div class="task-due-pill bg-red">Истекло (+30 мин до ${info.fmtGrace}) — пора закрывать</div>`;
          if (!NOTIFIED_TASKS.has(taskKey + "_urgent")) {
            NOTIFIED_TASKS.add(taskKey + "_urgent");
            shouldChimeUrgent = true;
          }
        } else if (info.minsLeftToGrace <= 30) {
          borderCol = "#f97316";
          blinkClass = "task-card-blink-warn";
          badgeHtml = `<div class="task-due-pill task-pill-orange">Допуск +30 мин: осталось ${info.minsLeftToGrace} мин (до ${info.fmtGrace})</div>`;
          if (!NOTIFIED_TASKS.has(taskKey + "_warn")) {
            NOTIFIED_TASKS.add(taskKey + "_warn");
            shouldChimeWarn = true;
          }
        } else if (info.minsLeftToBase <= 15) {
          badgeHtml = `<div class="task-due-pill task-pill-orange">До конца графика (${info.fmtSchedEnd}): ${info.minsLeftToBase} мин (+30м до ${info.fmtGrace})</div>`;
        } else {
          badgeHtml = `<div class="muted" style="font-size:11px; margin-top:3px;">График до <b>${info.fmtSchedEnd}</b> • с допуском +30м до <b>${info.fmtGrace}</b></div>`;
        }
      }


      return `
        <div class="${blinkClass}" style="background:var(--surface); border:1px solid ${borderCol}; border-radius:6px; padding:10px 12px; display:flex; justify-content:space-between; align-items:center; gap:10px;">
          <div style="font-size:12px; line-height:1.45;">
            <div><b style="color:var(--text);">${t.workshop}</b> • <span class="muted">${t.front}</span></div>
            <div style="color:var(--muted);">График: <b style="color:var(--text);">${t.schedule_time}</b> | Начало: <b style="color:var(--text);">${t.start_at ? t.start_at.replace("T", " ").slice(0, 16) : "не указано"}</b></div>
            <div style="color:var(--muted);">Вагоны (план/факт): <b style="color:var(--text);">${t.plan_wagons} / ${t.fact_wagons}</b> ${t.wagon_type ? `(${t.wagon_type})` : ""}</div>
            ${badgeHtml}
          </div>
          ${canEdit ? `<button class="success sm" data-finish="${index}">Завершить</button>` : ""}
        </div>
      `;
    }).join("");
    grid.onclick = event => {
      const index = event.target.closest("button")?.dataset.finish;
      if (index !== undefined) window.openFinishModal(visibleOpenTasks[index]);
    };

    if (shouldChimeUrgent) playGentleChime(true);
    else if (shouldChimeWarn) playGentleChime(false);

    

  }

  // 2. Расчёт статистики и KPI
  const {total, schedOk, timeOk, planW:sumPlan, factW:sumFact} = summary;
  document.getElementById("stShown").textContent = total;
  const schedPctNum = total ? (schedOk / total) * 100 : 0;
  const timePctNum = total ? (timeOk / total) * 100 : 0;
  const wagonPctNum = sumPlan > 0 ? (sumFact / sumPlan) * 100 : 0;
  const clientAgreeNum = total ? (schedPctNum + timePctNum + wagonPctNum) / 3 : 0;

  document.getElementById("stSchedPct").textContent = schedPctNum.toFixed(2) + "%";
  document.getElementById("stTimePct").textContent = timePctNum.toFixed(2) + "%";
  document.getElementById("stWagonPct").textContent = wagonPctNum.toFixed(2) + "%";
  document.getElementById("stClientAgree").textContent = clientAgreeNum.toFixed(2) + "%";

  const limitBar = document.getElementById("tableLimitBar");
  limitBar.textContent = "Показано " + visibleRows.length + " из " + total;
  if (nextCursor) {
    const more = document.createElement("button");
    more.className = "secondary sm";
    more.textContent = "Загрузить ещё";
    more.onclick = () => loadPage(true);
    limitBar.append(more);
  }

  const quickMeta = document.getElementById("accQuickMeta");
    if (quickMeta) {
      quickMeta.innerHTML = `
        <span>Записей: <b style="color:var(--text);">${document.getElementById("stShown")?.textContent || 0}</b></span>
        <span>График: <b class="pos">${document.getElementById("stSchedPct")?.textContent || "0%"}</b></span>
        <span>Время: <b style="color:var(--text);">${document.getElementById("stTimePct")?.textContent || "0%"}</b></span>
      `;
    }



};





window.resetFilters = () => {
  document.getElementById("fltDate").value = "";
  document.getElementById("fltUntil").value = "";
  document.getElementById("fltWorkshop").value = "";
  document.getElementById("fltSched").value = "";
  document.getElementById("fltTime").value = "";
  window.onFilterWorkshopChange();
};



  


window.setQuickDate = (offsetDays) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (n) => String(n).padStart(2, "0");
  setPickerValue("fDate", `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
};

window.onStartChange = () => {
  const startVal = getPickerValue("fStart");
  const endInput = document.getElementById("fEnd");
  if (!endInput) return;

  if (!startVal) {
    delete endInput.dataset.min;
    delete endInput.dataset.max;
    window.updateFormPreview();
    return;
  }

  endInput.dataset.min = startVal;

  const startDt = new Date(startVal);
  if (!isNaN(startDt.getTime())) {
    const maxDt = new Date(startDt.getTime() + 24 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    endInput.dataset.max = `${maxDt.getFullYear()}-${pad(maxDt.getMonth() + 1)}-${pad(maxDt.getDate())}T${pad(maxDt.getHours())}:${pad(maxDt.getMinutes())}`;
  }

  const endVal = getPickerValue("fEnd");
  if (endVal && endVal < startVal) {
    setPickerValue("fEnd", startVal);
  }
  window.updateFormPreview();
};

function parseIsoLocal(iso) {
  if (!iso) return null;
  const [dPart, tPart = "00:00"] = iso.split("T");
  const [y, m, d] = dPart.split("-").map(Number);
  const [hh, mm] = tPart.split(":").map(Number);
  return new Date(y, m - 1, d, hh, mm, 0);
}


window.updateFormPreview = () => {
  const sched = document.getElementById("fSched").value;
  const startVal = getPickerValue("fStart");
  const endVal = getPickerValue("fEnd");
  const planW = Number(document.getElementById("fPlanW").value || 0);
  const factW = Number(document.getElementById("fFactW").value || 0);

  const previewBar = document.getElementById("timePreviewBar");
  const wagonBadge = document.getElementById("wagonPctBadge");
  const grpSched = document.getElementById("grpReasonSched");
  const grpProc = document.getElementById("grpReasonProc");
  const grpReq = document.getElementById("grpReasonReq");

  let schedFailed = false;
  let timeFailed = false;

  if (sched && startVal && endVal) {
    const [t1, t2] = sched.split("-");
    const [h1, m1] = t1.split(":").map(Number);
    const [h2, m2] = t2.split(":").map(Number);
    const sMin = h1 * 60 + m1;
    const eMin = h2 * 60 + m2;
    const planMins = (eMin - sMin + 1440) % 1440;

    const sDt = parseIsoLocal(startVal);
    const eDt = parseIsoLocal(endVal);
    const factMins = (sDt && eDt) ? Math.round((eDt - sDt) / 60000) : 0;


    const endClockMin = eDt.getHours() * 60 + eDt.getMinutes();
    const actualFromSchedStart = (endClockMin - sMin + 1440) % 1440;
    const onSched = (actualFromSchedStart - planMins) <= 30;
    const timeOk = factMins >= 0 && factMins <= planMins;

    schedFailed = !onSched;
    timeFailed = !timeOk;

    const fmt = (mins) => `${String(Math.floor(Math.max(0, mins) / 60)).padStart(2, "0")}:${String(Math.max(0, mins) % 60).padStart(2, "0")}`;
    previewBar.innerHTML = `
      <span>План время: <b style="color:var(--text);">${fmt(planMins)}</b></span>
      <span>Факт время: <b style="color:var(--text);">${fmt(factMins)}</b></span>
      <span>По графику: <b style="color:${onSched ? "#5cc8a1" : "#ef7b6c"}">${onSched ? "Да" : "Нет"}</b></span>
      <span>Итог времени: <b style="color:${timeOk ? "#5cc8a1" : "#ef7b6c"}">${timeOk ? "Выполнено" : "Не выполнено"}</b></span>
    `;
  } else {
    previewBar.innerHTML = `<span>Укажите график, начало и конец для расчёта норматива</span>`;
  }

  let wagonFailed = false;
  if (planW > 0) {
    const pct = ((factW / planW) * 100).toFixed(2);
    const ok = factW >= planW;
    wagonFailed = !ok;
    wagonBadge.innerHTML = `<span style="color:${ok ? "#5cc8a1" : "#ef7b6c"}">Выполнение: ${pct}% (${ok ? "Выполнено" : "Не выполнено"})</span>`;
  } else {
    wagonBadge.textContent = "";
  }

  grpSched.classList.toggle("reason-alert", schedFailed);
  grpProc.classList.toggle("reason-alert", timeFailed);
  grpReq.classList.toggle("reason-alert", wagonFailed);
};

window.openForm = (rec = null) => {
  editing(rec?._id ?? null);
  document.getElementById("modalBackdrop").style.display = "flex";
  document.querySelectorAll("#modalBackdrop .field-invalid").forEach(el => {
    el.classList.remove("field-invalid", "field-shake");
  });
  if (!rec) {
    document.getElementById("modalTitle").textContent = "Новая запись";
    document.getElementById("editId").value = "";
    window.setQuickDate(0);
    document.getElementById("fStation").value = CURRENT_STATION;
    window.onStationChange();
    setPickerValue("fStart", "");
    setPickerValue("fEnd", "");
    document.getElementById("fReasonSched").value = "";
    document.getElementById("fReasonProc").value = "";
    document.getElementById("fPlanW").value = 0;
    document.getElementById("fFactW").value = 0;
    document.getElementById("fWagonType").value = "";
    document.getElementById("fReasonReq").value = "";
  } else {
    document.getElementById("modalTitle").textContent = "Редактирование записи";
    document.getElementById("editId").value = rec._id;
    editRevision = rec.revision;
    setPickerValue("fDate", rec.work_date);
    document.getElementById("fStation").value = rec.station || CURRENT_STATION;
    window.onStationChange();
    document.getElementById("fWorkshop").value = rec.workshop;
    window.onWorkshopChange();
    document.getElementById("fFront").value = rec.front;
    window.onFrontChange();
    document.getElementById("fSched").value = rec.schedule_time;
    setPickerValue("fStart", rec.start_at.slice(0, 16));
    setPickerValue("fEnd", rec.end_at.slice(0, 16));
    document.getElementById("fReasonSched").value = rec.reason_schedule || "";
    document.getElementById("fReasonProc").value = rec.reason_process || "";
    document.getElementById("fPlanW").value = rec.plan_wagons;
    document.getElementById("fFactW").value = rec.fact_wagons;
    document.getElementById("fWagonType").value = rec.wagon_type || "";
    document.getElementById("fReasonReq").value = rec.reason_request || "";
  }
  window.onStartChange();
};

window.closeForm = () => {
  editing(null);
  document.getElementById("modalBackdrop").style.display = "none";
};







function markInvalid(el) {
  if (!el) return;
  el.classList.remove("field-shake");
  void el.offsetWidth; // перезапуск анимации
  el.classList.add("field-invalid", "field-shake");
}

window.saveRecord = async () => {
  const editId = document.getElementById("editId").value;
  const elStation = document.getElementById("fStation");
  const elDate = document.getElementById("fDate");
  const elWorkshop = document.getElementById("fWorkshop");
  const elFront = document.getElementById("fFront");
  const elSched = document.getElementById("fSched");
  const elStart = document.getElementById("fStart");
  const elEnd = document.getElementById("fEnd");
  const elPlanW = document.getElementById("fPlanW");
  const elFactW = document.getElementById("fFactW");
  const elWagonType = document.getElementById("fWagonType");
  const workDateIso = getPickerValue("fDate");
  const startAtIso = getPickerValue("fStart");
  const endAtIso = getPickerValue("fEnd");


  // Сбрасываем старую подсветку
  [elStation, elDate, elWorkshop, elFront, elSched, elStart, elPlanW, elWagonType].forEach(el => {
    el?.classList.remove("field-invalid", "field-shake");
  });

  const planWVal = elPlanW.value.trim();
  const planWNum = parseInt(planWVal, 10);

  const checks = [
    { el: elStation, ok: !!elStation.value.trim(), name: "Станция" },
    { el: elDate, ok: !!workDateIso, name: "Дата смены" },
    { el: elWorkshop, ok: !!elWorkshop.value.trim(), name: "Цех" },
    { el: elFront, ok: !!elFront.value.trim(), name: "Фронт работ" },
    { el: elSched, ok: !!elSched.value.trim(), name: "Время по графику" },
  ];



  const failed = checks.filter(c => !c.ok);
  if (failed.length > 0) {
    failed.forEach(c => markInvalid(c.el));
    failed[0].el?.focus();
    return alert("Заполните обязательные поля:\n• " + failed.map(c => c.name).join("\n• "));
  }

    const nowMs = Date.now();
  const minAllowedMs = nowMs - 24 * 3600 * 1000;
  const maxAllowedMs = nowMs + 24 * 3600 * 1000;

  const startMs = new Date(startAtIso).getTime();
  if (!isNaN(startMs) && (startMs < minAllowedMs || startMs > maxAllowedMs)) {
    markInvalid(elStart);
    elStart.focus();
    return alert("«Начало обработки» должно быть в пределах ±24 часов от текущего момента!");
  }

  const workDayStart = new Date(workDateIso + "T00:00:00").getTime();
  const workDayEnd = new Date(workDateIso + "T23:59:59").getTime();
  if (!isNaN(workDayStart) && (workDayEnd < minAllowedMs || workDayStart > maxAllowedMs)) {
    markInvalid(elDate);
    elDate.focus();
    return alert("«Дата смены» может быть выбрана только в пределах ±24 часов от текущего времени (вчера, сегодня или завтра)!");
  }


  const payload = {
    station: elStation.value,
    work_date: workDateIso,
    workshop: elWorkshop.value,
    front: elFront.value,
    schedule_time: elSched.value,
    start_at: startAtIso,
    end_at: endAtIso || "",
    plan_wagons: planWNum,
    fact_wagons: parseInt(elFactW.value || "0", 10),
    wagon_type: elWagonType.value,
    reason_schedule: document.getElementById("fReasonSched").value,
    reason_process: document.getElementById("fReasonProc").value,
    reason_request: document.getElementById("fReasonReq").value,
  };


  try {
    if (editId) {
      await api(`/api/wagon/entries/${editId}`, { method: "PUT", headers: versionHeaders(editRevision), body: JSON.stringify(payload) });
    } else {
      await api("/api/wagon/entries", { method: "POST", body: JSON.stringify(payload) });
    }
    closeForm();
    await loadPage();
  } catch (e) {
    if (e.status === 409 && editId) return compareVersions(editId, payload, loadPage);
    alert(e.message);
  }
};







window.deleteRecord = async (id) => {
  if (!confirm("Удалить эту запись?")) return;
  try {
    await api(`/api/wagon/entries/${id}`, { method: "DELETE", headers: versionHeaders(ENTRIES.find(r => r._id === id)?.revision) });
    await loadPage();
  } catch (e) {
    alert(e.message);
  }
};

window.exportCSV = (fmt = "csv") => {
  const params = journalParams();
  params.set("fmt",fmt);
  window.location.assign("/api/wagon/export?" + params);
};

window.onStartChange = () => {
  const startInput = document.getElementById("fStart");
  const endInput = document.getElementById("fEnd");
  if (!startInput || !endInput) return;

  if (!startInput.value) {
    endInput.removeAttribute("min");
    endInput.removeAttribute("max");
    return;
  }

  // Min = exact start time
  endInput.min = startInput.value;

  // Max = start time + 24 hours
  const startDt = new Date(startInput.value);
  if (!isNaN(startDt.getTime())) {
    const maxDt = new Date(startDt.getTime() + 24 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    endInput.max = `${maxDt.getFullYear()}-${pad(maxDt.getMonth() + 1)}-${pad(maxDt.getDate())}T${pad(maxDt.getHours())}:${pad(maxDt.getMinutes())}`;
  }

  // If end time is already filled and falls outside [min, max], reset or clamp it
  if (endInput.value && endInput.value < endInput.min) {
    endInput.value = endInput.min;
  }
};






let ACTIVE_CLOSE_TASK = null;







function evalCloseTaskRules(task, startIso, endIso, planWNum, factWNum) {
  const startDt = new Date(startIso);
  const endDt = new Date(endIso);
  if (endDt < startDt) endDt.setDate(endDt.getDate() + 1);

  const [sStr, eStr] = task.schedule_time.split("-");
  const [h1, m1] = sStr.split(":").map(Number);
  const [h2, m2] = eStr.split(":").map(Number);
  const planMins = (((h2 * 60 + m2) - (h1 * 60 + m1)) + 1440) % 1440;

  const schedStart = new Date(startDt);
  schedStart.setHours(h1, m1, 0, 0);
  if (startDt.getTime() - schedStart.getTime() < -12 * 3600000) schedStart.setDate(schedStart.getDate() - 1);
  else if (schedStart.getTime() - startDt.getTime() < -12 * 3600000) schedStart.setDate(schedStart.getDate() + 1);

  const schedEnd = new Date(schedStart.getTime() + planMins * 60000);
  const allowedStart = new Date(schedStart.getTime() - 30 * 60000);
  const allowedEnd = new Date(schedEnd.getTime() + 30 * 60000);

  const factMins = Math.round((endDt - startDt) / 60000);
  const onSched = startDt >= allowedStart && endDt <= allowedEnd;
  const timeOk = factMins <= planMins;
  const wagonOk = factWNum >= planWNum;

  return { planMins, factMins, onSched, timeOk, wagonOk, planW: planWNum };
}

window.updateCloseTaskPreview = () => {
  if (!ACTIVE_CLOSE_TASK) return;
  const startIso = getPickerValue("closeTaskStart");
  const endIso = getPickerValue("closeTaskEnd");
  const planW = parseInt(document.getElementById("closeTaskPlanW").value || "0", 10);
  const factW = parseInt(document.getElementById("closeTaskFactW").value || "0", 10);
  const bar = document.getElementById("closeTaskPreviewBar");

  const grpSched = document.getElementById("closeGrpSched");
  const grpProc = document.getElementById("closeGrpProc");
  const grpReq = document.getElementById("closeGrpReq");

  if (!startIso || !endIso) {
    bar.innerHTML = `<span>Укажите начало и конец обработки для расчёта норматива</span>`;
    return;
  }

  const res = evalCloseTaskRules(ACTIVE_CLOSE_TASK, startIso, endIso, planW, factW);
  const fmt = (m) => `${Math.floor(m / 60)}ч ${String(m % 60).padStart(2, "0")}м`;

  bar.innerHTML = `
    <span>План: <b>${fmt(res.planMins)}</b></span>
    <span>Факт: <b>${fmt(res.factMins)}</b></span>
    <span>По графику (±30м): <b style="color:${res.onSched ? "#5cc8a1" : "#ef7b6c"}">${res.onSched ? "Да" : "Нет"}</b></span>
    <span>Время обработки: <b style="color:${res.timeOk ? "#5cc8a1" : "#ef7b6c"}">${res.timeOk ? "Выполнено" : "Превышено"}</b></span>
    <span>Вагоны: <b style="color:${res.wagonOk ? "#5cc8a1" : "#ef7b6c"}">${factW} / ${planW}</b></span>
  `;

  grpSched.classList.toggle("hidden", res.onSched);
  grpProc.classList.toggle("hidden", res.timeOk);
  grpReq.classList.toggle("hidden", res.wagonOk);
};

window.closeFinishModal = () => {
  editing(null);
  ACTIVE_CLOSE_TASK = null;
  document.getElementById("closeTaskBackdrop").style.display = "none";
};

window.openFinishModal = (task, reviewing = false) => {
  editing(task._id);
  ACTIVE_CLOSE_TASK = task;
  document.getElementById("closeTaskId").value = task._id;
  closeRevision = task.revision;
  document.getElementById("closeTaskSummary").textContent =
    [task.station, task.workshop, task.front, task.schedule_time].join(" · ");

  const now = new Date();
  const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  // Если начало не было указано при создании — подставляем дату смены + начало графика
  let defaultStart = task.start_at || "";
  if (!defaultStart && task.work_date && task.schedule_time) {
    const sTime = task.schedule_time.split("-")[0] || "08:00";
    defaultStart = `${task.work_date}T${sTime}`;
  }

  setPickerValue("closeTaskStart", defaultStart);
  setPickerValue("closeTaskEnd", reviewing ? (task.end_at || "") : localNow);

  const planVal = Number(task.plan_wagons || 0);
  document.getElementById("closeTaskPlanW").value = planVal > 0 ? planVal : "";
  document.getElementById("closeTaskFactW").value = reviewing || task.fact_wagons > 0 ? task.fact_wagons : (planVal > 0 ? planVal : 0);

  const wtSelect = document.getElementById("closeTaskWagonType");
  fillSelect("closeTaskWagonType", REFS.wagon_types || [], "-- Выберите род ПС --");
  wtSelect.value = task.wagon_type || "";
  for (const id of ["closeReasonSched","closeReasonProc","closeReasonReq"])
    fillSelect(id, REFS.reasons || [], "-- Выберите причину --");

  document.getElementById("closeReasonSched").value = task.reason_schedule || "";
  document.getElementById("closeReasonProc").value = task.reason_process || "";
  document.getElementById("closeReasonReq").value = task.reason_request || "";

  document.getElementById("closeTaskBackdrop").style.display = "flex";
  window.updateCloseTaskPreview();
};

window.confirmCloseTask = async () => {
  const id = document.getElementById("closeTaskId").value;
  const start_at = getPickerValue("closeTaskStart");
  const end_at = getPickerValue("closeTaskEnd");
  const planRaw = document.getElementById("closeTaskPlanW").value.trim();
  const plan_wagons = parseInt(planRaw, 10);
  const fact_wagons = parseInt(document.getElementById("closeTaskFactW").value || "0", 10);
  const wagon_type = document.getElementById("closeTaskWagonType").value.trim();

  const missing = [];
  if (!start_at) missing.push("Начало обработки");
  if (!end_at) missing.push("Конец обработки");
  if (!planRaw || isNaN(plan_wagons) || plan_wagons <= 0) missing.push("План вагонов (больше 0)");
  if (!wagon_type) missing.push("Род состава");

  if (missing.length > 0) {
    return alert("Заполните обязательные поля для закрытия:\n• " + missing.join("\n• "));
  }

  const res = evalCloseTaskRules(ACTIVE_CLOSE_TASK, start_at, end_at, plan_wagons, fact_wagons);
  const reason_schedule = res.onSched ? "" : document.getElementById("closeReasonSched").value;
  const reason_process = res.timeOk ? "" : document.getElementById("closeReasonProc").value;
  const reason_request = res.wagonOk ? "" : document.getElementById("closeReasonReq").value;

  if (!res.onSched && !reason_schedule) missing.push("Причина (невыполнение графика)");
  if (!res.timeOk && !reason_process) missing.push("Причина (превышение времени обработки)");
  if (!res.wagonOk && !reason_request) missing.push("Причина (невыполнение заявки по вагонам)");

  if (missing.length > 0) {
    return alert("Укажите обязательные причины отклонений:\n• " + missing.join("\n• "));
  }

  const draft = {start_at, end_at, plan_wagons, fact_wagons, wagon_type,
    reason_schedule, reason_process, reason_request};
  try {
    await api(`/api/wagon/entries/${id}/close`, {
      headers: versionHeaders(closeRevision), method: "POST", body: JSON.stringify(draft),
    });
    closeFinishModal();
    await loadPage();
  } catch (e) {
    if (e.status === 409) return compareVersions(id, draft, loadPage, true);
    alert(e.message);
  }
};





let IMPORT_ROWS = [];

window.handleExcelImport = async (event) => {
  const file = event.target.files?.[0];
  if (!file || !CURRENT_STATION) return;

  const formData = new FormData();
  formData.append("station", CURRENT_STATION);
  formData.append("file", file);

  try {
    const res = await fetch("/api/wagon/import-excel/preview", {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Ошибка чтения Excel");

    IMPORT_ROWS = data.rows || [];
    document.getElementById("impStationName").textContent = `${CURRENT_STATION} (лист: ${data.sheet_used})`;
    document.getElementById("excelPreviewBackdrop").style.display = "flex";
    renderExcelPreview();
  } catch (e) {
    alert(e.message);
  } finally {
    event.target.value = "";
  }
};

function validateImportRow(r) {
  const errs = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.work_date || "")) errs.push("Неверная дата (нужно ГГГГ-ММ-ДД)");
  if (!r.workshop) errs.push("Не указан цех");
  if (!r.front) errs.push("Не указан фронт");
  if (!/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(r.schedule_time || "")) errs.push("Неверный график (ЧЧ:ММ-ЧЧ:ММ)");
  if (!r.start_at) errs.push("Не указано начало");
  if (r.start_at && r.end_at) {
    const s = parseIsoLocal(r.start_at);
    const e = parseIsoLocal(r.end_at);
    if (!s || !e) errs.push("Ошибка формата даты/времени");
    else if (e < s) errs.push("Конец раньше начала!");
    else if (e - s > 24 * 3600 * 1000) errs.push("Больше 24 часов!");
  }
  r.errors = errs;
}

function renderExcelPreview() {
  IMPORT_ROWS.forEach(validateImportRow);
  const errCount = IMPORT_ROWS.filter(r => r.errors.length > 0).length;
  const okCount = IMPORT_ROWS.length - errCount;

  document.getElementById("impSummaryBar").innerHTML = `
    Найдено строк: <b>${IMPORT_ROWS.length}</b> •
    <span style="color:#5cc8a1;">Готово к загрузке: <b>${okCount}</b></span> •
    <span style="color:#ef7b6c;">С ошибками (исправьте в таблице или удалите): <b>${errCount}</b></span>
  `;

  const tbody = document.getElementById("impPreviewBody");
  tbody.innerHTML = IMPORT_ROWS.map((r, idx) => {
    const hasErr = r.errors.length > 0;
    return `
      <tr style="background:${hasErr ? "rgba(239, 123, 108, 0.12)" : "var(--bg)"};">
        <td>${r.excel_row}</td>
        <td style="min-width:180px; color:${hasErr ? "#ef7b6c" : "#5cc8a1"}; font-weight:600;">
          ${hasErr ? r.errors.join("; ") : "ОК"}
        </td>
        <td><input value="${r.work_date || ""}" style="width:105px; padding:3px;" onchange="editImportCell(${idx}, 'work_date', this.value)" /></td>
        <td><input value="${r.workshop || ""}" style="width:85px; padding:3px;" onchange="editImportCell(${idx}, 'workshop', this.value)" /></td>
        <td><input value="${r.front || ""}" style="width:150px; padding:3px;" onchange="editImportCell(${idx}, 'front', this.value)" /></td>
        <td><input value="${r.schedule_time || ""}" style="width:95px; padding:3px;" onchange="editImportCell(${idx}, 'schedule_time', this.value)" /></td>
        <td><input value="${r.start_at || ""}" style="width:135px; padding:3px;" onchange="editImportCell(${idx}, 'start_at', this.value)" /></td>
        <td><input value="${r.end_at || ""}" style="width:135px; padding:3px;" onchange="editImportCell(${idx}, 'end_at', this.value)" /></td>
        <td><input type="number" value="${r.plan_wagons}" style="width:55px; padding:3px;" onchange="editImportCell(${idx}, 'plan_wagons', Number(this.value))" /></td>
        <td><input type="number" value="${r.fact_wagons}" style="width:55px; padding:3px;" onchange="editImportCell(${idx}, 'fact_wagons', Number(this.value))" /></td>
        <td><button class="danger sm" onclick="removeImportRow(${idx})">✕</button></td>
      </tr>
    `;
  }).join("");
}

window.editImportCell = (idx, field, val) => {
  IMPORT_ROWS[idx][field] = typeof val === "string" ? val.trim() : val;
  renderExcelPreview();
};

window.removeImportRow = (idx) => {
  IMPORT_ROWS.splice(idx, 1);
  renderExcelPreview();
};

window.removeInvalidImportRows = () => {
  IMPORT_ROWS = IMPORT_ROWS.filter(r => r.errors.length === 0);
  renderExcelPreview();
};

window.closeExcelPreview = () => {
  document.getElementById("excelPreviewBackdrop").style.display = "none";
  IMPORT_ROWS = [];
};

window.commitExcelImport = async () => {
  const validRows = IMPORT_ROWS.filter(r => r.errors.length === 0);
  if (validRows.length === 0) return alert("Нет корректных строк для загрузки!");

  try {
    const res = await api("/api/wagon/import-excel/commit", {
      method: "POST",
      body: JSON.stringify({ station: CURRENT_STATION, rows: validRows }),
    });
    alert(`Успешно загружено строк в станцию "${CURRENT_STATION}": ${res.inserted}`);
    window.closeExcelPreview();
    await loadAll();
  } catch (e) {
    alert(e.message);
  }
};


setInterval(() => {
  drawJournal();
}, 60000);

// Повтор мягкого звука каждые 15 секунд, пока есть открытые задачи в зоне +30 мин или с просрочкой
setInterval(() => {
  if (!TASK_SOUND_ENABLED || !Array.isArray(ENTRIES)) return;

  const openTasks = tasks.items.filter(
    r => r.station === CURRENT_STATION && (!r.end_at || !r.end_at.trim())
  );

  let hasUrgent = false;
  let hasWarn = false;

  for (const t of openTasks) {
    const info = getTaskDeadlineInfo(t);
    if (!info) continue;
    if (info.minsLeftToGrace <= 0) {
      hasUrgent = true;
      break;
    }
    if (info.minsLeftToGrace <= 30) {
      hasWarn = true;
    }
  }

  if (hasUrgent) {
    playGentleChime(true);
  } else if (hasWarn) {
    playGentleChime(false);
  }
}, 15000);

window.toggleKpiAccordion = () => {
  const shell = document.getElementById("kpiFilterAccordion");
  const body = document.getElementById("kpiFilterBody");
  if (!shell || !body) return;

  const willOpen = body.classList.contains("hidden");
  body.classList.toggle("hidden", !willOpen);
  shell.classList.toggle("is-open", willOpen);
  localStorage.setItem("wagon_kpi_acc_open", willOpen ? "1" : "0");
};

// Восстанавливаем состояние аккордеона при загрузке (по умолчанию свернут)
if (localStorage.getItem("wagon_kpi_acc_open") === "1") {
  document.getElementById("kpiFilterBody")?.classList.remove("hidden");
  document.getElementById("kpiFilterAccordion")?.classList.add("is-open");
}



document.getElementById("modalBackdrop")?.addEventListener("input", (e) => {
  e.target?.classList?.remove("field-invalid", "field-shake");
});
document.getElementById("modalBackdrop")?.addEventListener("change", (e) => {
  e.target?.classList?.remove("field-invalid", "field-shake");
});



init();


