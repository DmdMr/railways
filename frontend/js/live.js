import { api } from "./api.js";

const byId = id => document.getElementById(id);
let channel, retry, debounce, heartbeat;
let activeStation, editId, editors = [], reloadRows, pending = false;

function status(text, users = []) {
  const badge = byId("liveStatus");
  badge.textContent = text;
  badge.title = users.join(", ");
}

function paintEditors() {
  for (const el of document.querySelectorAll("[data-presence]")) {
    const names = editors.filter(e => e.id === el.dataset.presence).map(e => e.name);
    el.textContent = names.length ? "Редактирует: " + [...new Set(names)].join(", ") : "";
  }
}

export function markRows(rows, previous) {
  const old = new Map(previous.map(row => [row._id, row.revision]));
  document.querySelectorAll("#journalBody tr[data-index]").forEach(tr => {
    const index = Number(tr.dataset.index);
    const row = rows[index];
    if (!row) return;
    const tag = document.createElement("small");
    tag.dataset.presence = row._id;
    tag.className = "editingNote";
    tr.cells[0]?.append(tag);
    if (previous.length && (!old.has(row._id) || old.get(row._id) !== row.revision)) {
      tr.classList.add("changedRow");
    }
  });
  paintEditors();
}

function invalidate(rows) {
  pending ||= rows;
  if (debounce) return;
  debounce = setTimeout(() => {
    debounce = null;
    if (pending) reloadRows?.();
    pending = false;
    if (!byId("viewAnalytics").classList.contains("hidden")) window.updateAnalytics();
  }, 350 + Math.random() * 300);
}

function disconnect() {
  channel?.close();
  channel = null;
  clearTimeout(retry);
  clearTimeout(heartbeat);
  clearTimeout(debounce);
  debounce = null;
  pending = false;
  editors = [];
  paintEditors();
}

function connect(initial = null) {
  disconnect();
  if (!activeStation || !window.EventSource) {
    status("Без синхронизации");
    return;
  }
  status("Подключение…");
  const params = new URLSearchParams({station:activeStation});
  if (editId) params.set("editing",editId);
  const source = channel = new EventSource("/api/wagon/live?" + params);
  async function lost() {
    if (channel !== source) return;
    disconnect();
    status("Восстановление связи…");
    retry = setTimeout(connect, 3500);
    try {
      const me = await api("/api/auth/me");
      if (!me.is_authenticated && !channel) {
        clearTimeout(retry);
        status("Войдите снова");
        if (!editId && byId("modalBackdrop").style.display !== "flex") location.reload();
      }
    } catch { /* Retry the stream after network recovery. */ }
  }
  heartbeat = setTimeout(lost, 35000);
  source.onerror = lost;
  source.onopen = () => {
    if (channel !== source) return;
    if (typeof initial === "function" && initial()) return;
    invalidate(true);
  };
  source.onmessage = event => {
    if (channel !== source) return;
    clearTimeout(heartbeat);
    heartbeat = setTimeout(lost, 35000);
    const payload = JSON.parse(event.data);
    if (payload.expired || payload.refs) {
      disconnect();
      status("Обновите страницу");
      if (!editId && byId("modalBackdrop").style.display !== "flex") location.reload();
      else alert("Сеанс, права или справочники изменены. Скопируйте черновик и обновите страницу.");
      return;
    }
    status("На станции: " + payload.users.length, payload.users);
    editors = payload.editors;
    paintEditors();
    if (payload.refresh || payload.analytics) invalidate(payload.refresh);
  };
}

export function watch(station, refresh, load) {
  reloadRows = refresh;
  activeStation = station;
  editId = null;
  // Start one snapshot once subscribed. Fall back when a proxy delays SSE.
  return new Promise(resolve => {
    let started = false;
    function start() {
      if (started) return false;
      started = true;
      if (station === activeStation) resolve(load());
      else resolve();
      return true;
    }
    connect(start);
    setTimeout(start, station && window.EventSource ? 250 : 0);
  });
}

export function editing(id) {
  if (id === editId) return;
  editId = id;
  connect();
}

window.addEventListener("pagehide", disconnect);
window.addEventListener("pageshow", event => { if (event.persisted) connect(); });
window.addEventListener("online", connect);

function element(type, text) {
  const node = document.createElement(type);
  node.textContent = text;
  return node;
}

export async function compareVersions(id, draft, reload, closing = false, canEdit = true) {
  try {
    const {current, versions, labels} = await api("/api/wagon/entries/" + encodeURIComponent(id) + "/history");
    const dialog = byId("versions");
    const back = element("button", "Закрыть");
    back.onclick = () => dialog.close();
    dialog.replaceChildren(back, element("h2",draft ? "Конфликт изменений" : "История записи"));
    const select = document.createElement("select");
    const history = versions.filter(v => (v.record.revision ?? "0") !== (current.revision ?? "0"));
    if (!draft && !history.length) {
      dialog.append(element("p", "Предыдущих версий нет."));
    }
    if (draft) {
      dialog.append(element("p","Выберите правки, которые нужно перенести в последнюю версию. Закрытие окна сохраняет черновик в форме."));
    } else if (history.length) {
      history.forEach((v,i) => select.add(new Option(
        new Date(v.at).toLocaleString("ru-RU") + " · " + v.actor + " · " + v.action, i)));
      dialog.append(select);
    }
    const details = document.createElement("div");
    dialog.append(details);
    function draw() {
      const candidate = draft || history[Number(select.value)]?.record;
      const table = document.createElement("table");
      const header = table.insertRow();
      const actor = current.updated_by || current.created_by || "—";
      for (const title of ["Поле","Сохранено · " + actor,draft ? "Мои правки" : "Архив"]) {
        header.append(element("th",title));
      }
      const choices = [];
      for (const [key,label] of Object.entries(labels)) {
        const row = table.insertRow();
        row.insertCell().textContent = label;
        const now = current[key] ?? "";
        row.insertCell().textContent = now;
        const cell = row.insertCell();
        const value = candidate?.[key] ?? now;
        if (String(value) !== String(now)) {
          cell.className = "different";
          if (draft) {
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.setAttribute("aria-label", label);
            cell.append(checkbox);
            choices.push({key,value,checkbox});
          }
        }
        cell.append(String(value));
      }
      details.replaceChildren(table);
      if (!candidate || !canEdit) return;
      const apply = element("button",draft ? "Проверить в форме" : "Восстановить версию");
      apply.onclick = async () => {
        if (draft) {
          const row = {...current};
          for (const {key,value,checkbox} of choices) if (checkbox.checked) row[key] = value;
          dialog.close();
          if (closing) window.openFinishModal(row, true);
          else window.openForm(row);
          return;
        }
        if (!confirm("Сохранить выбранную версию вместо текущей?")) return;
        apply.disabled = true;
        try {
          await api("/api/wagon/entries/" + encodeURIComponent(id), {
            method:"PUT", headers:{"Content-Type":"application/json","X-Revision":current.revision ?? "0"},
            body:JSON.stringify(candidate)
          });
          dialog.close();
          await reload();
        } catch (error) {
          alert(error.message);
          apply.disabled = false;
        }
      };
      details.append(apply);
    }
    select.onchange = draw;
    draw();
    dialog.showModal();
  } catch (error) {
    alert(error.message);
  }
}
