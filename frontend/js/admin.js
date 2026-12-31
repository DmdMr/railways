import { api } from "./api.js";

let REFS = { stations: {}, reasons: [], wagon_types: [] };
let AUDIT_LOGS = [];
let onRefsUpdatedCallback = null;

export function initAdmin(refs, onUpdated) {
  REFS = JSON.parse(JSON.stringify(refs || { stations: {}, reasons: [], wagon_types: [] }));
  if (!REFS.stations) REFS.stations = {};
  onRefsUpdatedCallback = onUpdated;

  loadUsersList();
  renderStationsTree();
  renderReasonsAndWagons();
  loadAuditLogs();
}



window.stylePermSelect = (el) => {
  if (!el) return;
  const colors = {
    edit: { bg: "rgba(92, 200, 161, 0.16)", border: "rgba(92, 200, 161, 0.45)", text: "#5cc8a1" },
    view: { bg: "rgba(227, 176, 75, 0.16)", border: "rgba(227, 176, 75, 0.45)", text: "#e3b04b" },
    none: { bg: "rgba(239, 123, 108, 0.14)", border: "rgba(239, 123, 108, 0.4)", text: "#ef7b6c" },
  };
  const c = colors[el.value] || colors.none;
  el.style.backgroundColor = c.bg;
  el.style.borderColor = c.border;
  el.style.color = c.text;
  el.style.fontWeight = "600";
};

window.switchAdminSubTab = (sub) => {
  const tabs = ["users", "stations", "refs", "audit"];
  const mapDiv = {
    users: "adminSubUsers",
    stations: "adminSubStations",
    refs: "adminSubRefs",
    audit: "adminSubAudit",
  };
  const mapBtn = {
    users: "admTabUsers",
    stations: "admTabStations",
    refs: "admTabRefs",
    audit: "admTabAudit",
  };

  tabs.forEach(t => {
    document.getElementById(mapDiv[t])?.classList.toggle("hidden", t !== sub);
    const btn = document.getElementById(mapBtn[t]);
    if (btn) btn.className = t === sub ? "" : "secondary";
  });

  if (sub === "audit") loadAuditLogs();
};

/* =========================================================
   1. ВКЛАДКА: ПОЛЬЗОВАТЕЛИ И ПРАВА ДОСТУПА
   ========================================================= */
export async function loadUsersList() {
  const box = document.getElementById("adminSubUsers");
  if (!box) return;

  let users = [];
  let loadError = "";
  try {
    const res = await api("/api/wagon/users");
    users = Array.isArray(res) ? res : (res.users || []);
  } catch (e) {
    loadError = e.message;
  }

  const stationNames = Object.keys(REFS.stations || {});

  

  box.innerHTML = `
    <div class="card">
      <h3 style="margin-top:0; margin-bottom:14px;">Пользователи и права доступа по станциям</h3>
      <div style="display:flex; gap:8px; margin-bottom:16px; flex-wrap:wrap;">
        <input id="newUserLogin" placeholder="Логин" style="max-width:170px;" />
        <input id="newUserPass" type="password" placeholder="Пароль (мин. 8 симв.)" style="max-width:190px;" />
        <select id="newUserRole" style="max-width:220px;">
          <option value="editor">Диспетчер журнала (editor)</option>
          <option value="planner">План цехов (planner)</option>
          <option value="factor">Ввод факта (factor)</option>
          <option value="viewer">Только просмотр (viewer)</option>
          <option value="admin">Администратор (admin)</option>
        </select>
        <button class="btn-primary" onclick="adminCreateUser()">+ Создать пользователя</button>
      </div>

      ${loadError ? `<p style="color:var(--loss); font-size:12px;">Ошибка: ${loadError}</p>` : `
      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr>
              <th>Логин</th>
              <th>Роль</th>
              ${stationNames.map(st => `<th>${st}</th>`).join("")}
              <th>Аналитика</th>
              <th>Экспорт</th>
              <th>Действия</th>
            </tr>
          </thead>
          <tbody>
            ${users.map(u => {
              const uid = u.id || u._id;
              const isAdm = u.role === "admin";
              const stPerms = u.permissions?.stations || {};
              const canAnalyt = isAdm || !!u.permissions?.can_view_analytics;
              const canExp = isAdm || !!u.permissions?.can_export;

              return `
                <tr>
                  <td><b>${u.username}</b></td>
                  <td>
                    ${isAdm ? `<span class="muted">${u.role}</span>` : `
                    <select id="role_${uid}" style="padding:4px 6px; font-size:12px; border-radius:5px;">
                      ${["editor","planner","factor","viewer"].map(r => `<option value="${r}"${u.role === r ? " selected" : ""}>${r}</option>`).join("")}
                    </select>
                    <button class="sm secondary" onclick="adminSaveUserRole('${uid}')" title="Сохранить роль">✔</button>`}
                  </td>
                  ${stationNames.map(st => {
                    if (isAdm) return `<td><span class="bg-green" style="padding:3px 8px; border-radius:4px;">Полный</span></td>`;
                    const val = stPerms[st] || "none";
                    const initStyle = val === "edit"
                        ? "background:rgba(var(--gain-rgb), 0.16); border-color:rgba(var(--gain-rgb), 0.45); color:var(--gain); font-weight:600;"
                        : val === "view"
                          ? "background:rgba(var(--accent-rgb), 0.16); border-color:rgba(var(--accent-rgb), 0.45); color:var(--accent); font-weight:600;"
                          : "background:rgba(var(--loss-rgb), 0.14); border-color:rgba(var(--loss-rgb), 0.4); color:var(--loss); font-weight:600;";
                      return `
                      <td>
                        <select id="perm_${uid}_${st}" onchange="stylePermSelect(this)" style="padding:4px 8px; min-height:28px; font-size:12px; border-radius:5px; ${initStyle}">
                          <option value="none" style="background:#182026; color:#ef7b6c;" ${val === "none" ? "selected" : ""}>Нет доступа</option>
                          <option value="view" style="background:#182026; color:#e3b04b;" ${val === "view" ? "selected" : ""}>Просмотр</option>
                          <option value="edit" style="background:#182026; color:#5cc8a1;" ${val === "edit" ? "selected" : ""}>Ввод и ред.</option>
                        </select>
                      </td>`;
                  }).join("")}
                  <td><input type="checkbox" id="analyt_${uid}" ${canAnalyt ? "checked" : ""} ${isAdm ? "disabled" : ""} /></td>
                  <td><input type="checkbox" id="exp_${uid}" ${canExp ? "checked" : ""} ${isAdm ? "disabled" : ""} /></td>
                  <td>
                    <div style="display:flex; gap:6px; justify-content:center;">
                      ${isAdm ? "" : `<button class="sm success" onclick="adminSaveUserPerms('${uid}')">Сохранить</button>`}
                      <button class="sm secondary" onclick="adminResetPassword('${uid}', '${u.username}')">Пароль</button>
                    </div>
                  </td>
                </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`}
    </div>`;
}


window.adminResetPassword = async (userId, username) => {
  const newPassword = prompt(`Введите новый пароль для пользователя "${username}" (минимум 8 символов):`);
  if (!newPassword) return;
  if (newPassword.trim().length < 8) {
    return alert("Пароль должен быть не короче 8 символов!");
  }
  try {
    await api(`/api/wagon/users/${userId}/reset-password`, {
      method: "POST",
      body: JSON.stringify({ new_password: newPassword.trim() }),
    });
    alert(`Пароль для "${username}" успешно обновлён!`);
  } catch (e) {
    alert(e.message);
  }
};

window.adminCreateUser = async () => {
  const username = document.getElementById("newUserLogin").value.trim();
  const password = document.getElementById("newUserPass").value.trim();
  const role = document.getElementById("newUserRole").value;
  if (!username || !password) return alert("Введите логин и пароль!");
  try {
    await api("/api/users", { method: "POST", body: JSON.stringify({ username, password, role }) });
    await loadUsersList();
  } catch (e) {
    alert(e.message);
  }
};

window.adminSaveUserRole = async (userId) => {
  const sel = document.getElementById(`role_${userId}`);
  if (!sel) return;
  try {
    await api(`/api/users/${userId}`, { method: "PATCH", body: JSON.stringify({ role: sel.value }) });
    await loadUsersList();
  } catch (e) {
    alert(e.message);
  }
};

window.adminSaveUserPerms = async (userId) => {
  const stationNames = Object.keys(REFS.stations || {});
  const stations = {};
  stationNames.forEach(st => {
    const el = document.getElementById(`perm_${userId}_${st}`);
    if (el) stations[st] = el.value;
  });

  const payload = {
    stations,
    can_view_analytics: document.getElementById(`analyt_${userId}`)?.checked || false,
    can_export: document.getElementById(`exp_${userId}`)?.checked || false,
  };

  try {
    await api(`/api/wagon/users/${userId}/permissions`, { method: "PATCH", body: JSON.stringify(payload) });
    alert("Права пользователя сохранены!");
  } catch (e) {
    alert(e.message);
  }
};

/* =========================================================
   2. ВКЛАДКА: СТАНЦИИ, ЦЕХА, ФРОНТЫ И ГРАФИКИ
   ========================================================= */
function renderStationsTree() {
  const box = document.getElementById("adminSubStations");
  if (!box) return;

  let html = `
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:14px;">
        <h3 style="margin:0;">Станции → Цеха → Фронты → Время по графику</h3>
        <div style="display:flex; gap:8px;">
          <button class="secondary" onclick="adminResetDefaultRefs()">Загрузить 8 станций по умолчанию</button>
          <button class="success" onclick="adminSaveAllRefs()">Сохранить изменения</button>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-bottom:16px;">
        <input id="newStationName" placeholder="Новая станция..." style="max-width:280px;" />
        <button class="btn-primary" onclick="adminAddStation()">+ Добавить станцию</button>
      </div>`;

  for (const [stName, workshops] of Object.entries(REFS.stations || {})) {
    const safeSt = stName.replace(/'/g, "\\'");
    html += `
      <div style="border:1px solid var(--line); border-left:3px solid var(--accent); border-radius:8px; padding:14px; margin-bottom:14px; background:var(--bg);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <strong style="font-size:15px; color:var(--accent);">Станция: ${stName}</strong>
          <div style="display:flex; gap:6px;">
            <button class="secondary sm" onclick="adminRenameStation('${safeSt}')">Переименовать</button>
            <button class="danger sm" onclick="adminDelStation('${safeSt}')">Удалить станцию</button>
          </div>
        </div>
        <div style="display:flex; gap:8px; margin-bottom:12px;">
          <input id="newWs_${stName}" placeholder="Новый цех для ${stName}..." style="max-width:300px;" />
          <button class="sm" onclick="adminAddWorkshop('${safeSt}')">+ Добавить цех</button>
        </div>`;

    for (const [wsName, fronts] of Object.entries(workshops || {})) {
      const safeWs = wsName.replace(/'/g, "\\'");
      html += `
        <div style="margin-left:14px; border:1px solid var(--line-soft); border-radius:6px; padding:10px 12px; margin-bottom:8px; background:var(--surface);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong style="font-size:13px; color:var(--text);">Цех: ${wsName}</strong>
            <button class="danger sm" onclick="adminDelWorkshop('${safeSt}', '${safeWs}')">Удалить цех</button>
          </div>
          <div style="display:flex; gap:8px; margin-bottom:8px;">
            <input id="newFr_${stName}_${wsName}" placeholder="Новый фронт / путь..." style="max-width:320px;" />
            <button class="secondary sm" onclick="adminAddFront('${safeSt}', '${safeWs}')">+ Добавить фронт</button>
          </div>`;

      for (const [frName, times] of Object.entries(fronts || {})) {
        const safeFr = frName.replace(/'/g, "\\'");
        html += `
          <div style="margin-left:14px; padding:8px 10px; background:var(--raised); border:1px solid var(--line); border-radius:6px; margin-bottom:6px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <span style="color:var(--muted);">Фронт: <b style="color:var(--text);">${frName}</b></span>
              <button class="danger sm" onclick="adminDelFront('${safeSt}', '${safeWs}', '${safeFr}')">Удалить фронт</button>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
              ${(times || []).map((t, idx) => `
                <span class="badge-chip">${t} <a href="#" onclick="adminDelTime('${safeSt}', '${safeWs}', '${safeFr}', ${idx}); return false;">×</a></span>
              `).join("")}
              <input id="newTime_${stName}_${wsName}_${frName}" placeholder="08:00-10:00" style="width:110px; min-height:26px; padding:3px 8px;" />
              <button class="sm" onclick="adminAddTime('${safeSt}', '${safeWs}', '${safeFr}')">+ Время</button>
            </div>
          </div>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
  }
  html += `</div>`;
  box.innerHTML = html;
}




/* =========================================================
   3. ВКЛАДКА: ПРИЧИНЫ ОТКЛОНЕНИЙ И РОД ПС
   ========================================================= */
function renderReasonsAndWagons() {
  const box = document.getElementById("adminSubRefs");
  if (!box) return;

  box.innerHTML = `
    <div style="display:flex; justify-content:flex-end; margin-bottom:12px;">
      <button class="success" onclick="adminSaveAllRefs()">Сохранить причины и род ПС</button>
    </div>
    <div class="grid-2">
      <div class="card">
        <h3 style="margin-top:0; margin-bottom:12px;">Причины отклонений</h3>
        <div style="display:flex; gap:8px; margin-bottom:12px;">
          <input id="newReasonText" placeholder="Текст новой причины..." />
          <button class="btn-primary" onclick="adminAddReason()">+ Добавить</button>
        </div>
        <ul style="padding-left:18px; margin:0; max-height:420px; overflow-y:auto;">
          ${(REFS.reasons || []).map((r, i) => `
            <li style="margin-bottom:8px; font-size:13px; color:var(--text);">
              ${r}
              <a href="#" style="color:var(--loss); margin-left:6px; text-decoration:none; font-weight:600;" onclick="adminDelReason(${i}); return false;">[удалить]</a>
            </li>
          `).join("")}
        </ul>
      </div>
      <div class="card">
        <h3 style="margin-top:0; margin-bottom:12px;">Род подвижного состава</h3>
        <div style="display:flex; gap:8px; margin-bottom:12px;">
          <input id="newWagonType" placeholder="Например: ПВ, Хоппер..." style="max-width:220px;" />
          <button class="btn-primary" onclick="adminAddWagon()">+ Добавить</button>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:8px;">
          ${(REFS.wagon_types || []).map((w, i) => `
            <span class="badge-chip">${w} <a href="#" onclick="adminDelWagon(${i}); return false;">×</a></span>
          `).join("")}
        </div>
      </div>
    </div>`;
}

/* =========================================================
   4. ВКЛАДКА: ЖУРНАЛ АУДИТА (ЛОГИ ДЕЙСТВИЙ)
   ========================================================= */
export async function loadAuditLogs() {
  const box = document.getElementById("adminSubAudit");
  if (!box) return;

  try {
    AUDIT_LOGS = await api("/api/wagon/audit-logs");
  } catch (e) {
    box.innerHTML = `<div class="card" style="color:var(--loss);">Ошибка загрузки логов: ${e.message}</div>`;
    return;
  }

  const users = [...new Set(AUDIT_LOGS.map(l => l.username).filter(Boolean))];
  const actions = [...new Set(AUDIT_LOGS.map(l => l.action).filter(Boolean))];

  box.innerHTML = `
    <div class="card toolbar">
      <div>
        <label>Пользователь</label>
        <select id="logFltUser" onchange="renderAuditTable()">
          <option value="">Все пользователи</option>
          ${users.map(u => `<option value="${u}">${u}</option>`).join("")}
        </select>
      </div>
      <div>
        <label>Действие</label>
        <select id="logFltAction" onchange="renderAuditTable()">
          <option value="">Все действия</option>
          ${actions.map(a => `<option value="${a}">${a}</option>`).join("")}
        </select>
      </div>
      <div style="min-width:220px;">
        <label>Поиск (IP, цех, фронт, поле)</label>
        <input id="logFltSearch" placeholder="Например: 192.168 или ДЦ..." oninput="renderAuditTable()" />
      </div>
      <div class="toolbar-actions">
        <button class="secondary" onclick="loadAuditLogs()">Обновить логи</button>
      </div>
    </div>

    <div class="card" style="padding:12px;">
      <div class="table-sticky-wrap">
        <table>
          <thead>
            <tr>
              <th>Дата и время</th>
              <th>Пользователь</th>
              <th>IP-адрес</th>
              <th>Действие</th>
              <th>Станция</th>
              <th>Объект</th>
              <th>Детали / Изменения (Было → Стало)</th>
            </tr>
          </thead>
          <tbody id="auditLogsBody"></tbody>
        </table>
      </div>
    </div>`;

  window.renderAuditTable();
}

window.renderAuditTable = () => {
  const uFlt = document.getElementById("logFltUser")?.value || "";
  const aFlt = document.getElementById("logFltAction")?.value || "";
  const qFlt = (document.getElementById("logFltSearch")?.value || "").trim().toLowerCase();

  const filtered = AUDIT_LOGS.filter(l => {
    const matchUser = !uFlt || l.username === uFlt;
    const matchAct = !aFlt || l.action === aFlt;
    const hay = `${l.ip} ${l.station} ${l.target} ${l.details} ${l.user_agent}`.toLowerCase();
    const matchQ = !qFlt || hay.includes(qFlt);
    return matchUser && matchAct && matchQ;
  });

  const actionColor = (act) => {
    if (act.includes("Удаление")) return "bg-red";
    if (act.includes("Изменение") || act.includes("прав")) return "bg-yellow";
    if (act.includes("Создание") || act.includes("Завершение") || act.includes("Импорт")) return "bg-green";
    return "";
  };

  const tbody = document.getElementById("auditLogsBody");
  if (!tbody) return;

  tbody.innerHTML = filtered.map(l => `
    <tr>
      <td style="white-space:nowrap;">${l.timestamp}</td>
      <td><b>${l.username}</b> <span style="font-size:11px; color:var(--muted);">(${l.role})</span></td>
      <td style="font-family:monospace; font-size:12px;" title="${l.user_agent || ""}">${l.ip}</td>
      <td class="${actionColor(l.action)}"><b>${l.action}</b></td>
      <td>${l.station || "—"}</td>
      <td>${l.target || "—"}</td>
      <td style="max-width:420px; white-space:normal; font-size:12px; color:var(--text);">${l.details || ""}</td>
    </tr>
  `).join("");
};















/* =========================================================
   ОБРАБОТЧИКИ ДЕРЕВА СТАНЦИЙ И СПРАВОЧНИКОВ
   ========================================================= */
window.adminAddStation = () => {
  const name = document.getElementById("newStationName").value.trim();
  if (!name) return;
  if (REFS.stations[name]) return alert("Такая станция уже существует!");
  REFS.stations[name] = {};
  renderStationsTree();
};

window.adminDelStation = (st) => {
  if (!confirm(`Удалить станцию "${st}" и все её цеха?`)) return;
  delete REFS.stations[st];
  renderStationsTree();
};

window.adminRenameStation = async (oldName) => {
  const newName = prompt(`Введите новое название для станции "${oldName}":`, oldName);
  if (!newName || !newName.trim() || newName.trim() === oldName) return;
  const trimmed = newName.trim();
  if (REFS.stations[trimmed]) return alert("Станция с таким названием уже существует!");

  try {
    const res = await api("/api/wagon/stations/rename", {
      method: "POST",
      body: JSON.stringify({ old_name: oldName, new_name: trimmed }),
    });
    REFS.stations = res.stations;
    renderStationsTree();
    await loadUsersList();
    if (onRefsUpdatedCallback) await onRefsUpdatedCallback();
    alert(`Станция переименована в "${trimmed}"!`);
  } catch (e) {
    alert(e.message);
  }
};

window.adminAddWorkshop = (st) => {
  const name = document.getElementById(`newWs_${st}`).value.trim();
  if (!name) return;
  if (REFS.stations[st][name]) return alert("Такой цех уже есть на этой станции!");
  REFS.stations[st][name] = {};
  renderStationsTree();
};

window.adminDelWorkshop = (st, ws) => {
  if (!confirm(`Удалить цех "${ws}"?`)) return;
  delete REFS.stations[st][ws];
  renderStationsTree();
};

window.adminAddFront = (st, ws) => {
  const name = document.getElementById(`newFr_${st}_${ws}`).value.trim();
  if (!name) return;
  if (REFS.stations[st][ws][name]) return alert("Такой фронт уже есть в этом цеху!");
  REFS.stations[st][ws][name] = [];
  renderStationsTree();
};

window.adminDelFront = (st, ws, fr) => {
  if (!confirm(`Удалить фронт "${fr}"?`)) return;
  delete REFS.stations[st][ws][fr];
  renderStationsTree();
};

window.adminAddTime = (st, ws, fr) => {
  const val = document.getElementById(`newTime_${st}_${ws}_${fr}`).value.trim();
  if (!val) return;
  if (!/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(val)) {
    return alert("Введите время в формате ЧЧ:ММ-ЧЧ:ММ (например: 08:00-10:30)");
  }
  REFS.stations[st][ws][fr].push(val);
  renderStationsTree();
};

window.adminDelTime = (st, ws, fr, idx) => {
  REFS.stations[st][ws][fr].splice(idx, 1);
  renderStationsTree();
};

window.adminAddReason = () => {
  const val = document.getElementById("newReasonText").value.trim();
  if (!val) return;
  REFS.reasons.push(val);
  renderReasonsAndWagons();
};

window.adminDelReason = (idx) => {
  REFS.reasons.splice(idx, 1);
  renderReasonsAndWagons();
};

window.adminAddWagon = () => {
  const val = document.getElementById("newWagonType").value.trim();
  if (!val) return;
  REFS.wagon_types.push(val);
  renderReasonsAndWagons();
};

window.adminDelWagon = (idx) => {
  REFS.wagon_types.splice(idx, 1);
  renderReasonsAndWagons();
};

window.adminSaveAllRefs = async () => {
  try {
    await api("/api/wagon/refs", { method: "PUT", body: JSON.stringify(REFS) });
    alert("Справочники успешно сохранены!");
    await loadUsersList();
    if (onRefsUpdatedCallback) await onRefsUpdatedCallback();
  } catch (e) {
    alert(e.message);
  }
};

window.adminResetDefaultRefs = async () => {
  if (!confirm("Заменить текущий список станций, цехов и графиков на стандартный справочник (8 станций)?")) return;
  try {
    const res = await api("/api/wagon/refs/reset-defaults", { method: "POST" });
    REFS = { stations: res.stations, reasons: res.reasons, wagon_types: res.wagon_types };
    renderStationsTree();
    renderReasonsAndWagons();
    await loadUsersList();
    if (onRefsUpdatedCallback) await onRefsUpdatedCallback();
    alert("Справочник по 8 станциям успешно загружен!");
  } catch (e) {
    alert(e.message);
  }
};


