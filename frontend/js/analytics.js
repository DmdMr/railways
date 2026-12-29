import {api} from "./api.js";
let ALL_STATIONS = [];
const escapeText = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function initAnalytics(stations, canExport) {
  ALL_STATIONS = stations;
  renderAnalyticsLayout();
  document.querySelectorAll("#viewAnalytics .exportReport").forEach(el => el.hidden = !canExport);
  renderAnalyticsData();
}

function renderAnalyticsLayout() {
  const container = document.getElementById("viewAnalytics");
  if (!container) return;

  const today = new Date().toLocaleDateString("sv-SE");
  container.innerHTML = `
    <div class="card toolbar">
      <div>
        <label>Период с</label>
        <input type="date" id="anDateFrom" value="${today}" onchange="window.updateAnalytics()" />
      </div>
      <div>
        <label>Период по</label>
        <input type="date" id="anDateTo" value="${today}" onchange="window.updateAnalytics()" />
      </div>
      <div>
        <label>Станция</label>
        <select id="anStation" onchange="window.updateAnalytics()">
          <option value="ALL">Все доступные станции</option>
          ${ALL_STATIONS.map(st => `<option value="${escapeText(st)}">${escapeText(st)}</option>`).join("")}
        </select>
      </div>
      <div style="display:flex; gap:6px;">
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(0)">Сегодня</button>
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(7)">7 дней</button>
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(30)">30 дней</button>
      </div>
      <div class="toolbar-actions">
        <button type="button" class="secondary exportReport" onclick="window.exportAnalyticsCSV()">CSV</button>
        <button type="button" class="secondary exportReport" onclick="window.exportAnalyticsCSV('xlsx')">Excel</button>
      </div>
    </div>

    <div id="anKpiGrid" class="stats-grid"></div>

    <div class="grid-2">
      <div class="card">
        <h3 style="margin-top:0;">Топ-5 причин отклонений</h3>
        <div id="anTopReasons"></div>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Сводка выполнения по цехам (вагоны %)</h3>
        <div id="anWorkshopBars"></div>
      </div>
    </div>

        <!-- ДИАГРАММА ПАРЕТО ПО ПРИЧИНАМ -->
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">
        <div>
          <h3 style="margin:0;">Диаграмма Парето по причинам отклонений</h3>
          <span style="font-size:12px; color:#64748b;">Столбцы — количество случаев, оранжевая линия — накопленный % (красный пунктир — порог 80%)</span>
        </div>
        <div style="min-width:220px;">
          <label>Фильтр диаграммы по цеху</label>
          <select id="anParetoWorkshop" onchange="window.updateParetoOnly()">
            <option value="ALL">Все цеха (по выбранной станции)</option>
          </select>
        </div>
      </div>
      <div id="anParetoContainer" style="position:relative; width:100%; overflow-x:auto;"></div>
    </div>


    <div class="card">
      <h3 style="margin-top:0;">Сводный рапорт по станциям и цехам</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Станция</th>
              <th>Цех</th>
              <th>Всего подач</th>
              <th>По графику (Да)</th>
              <th>График %</th>
              <th>Время (Вып.)</th>
              <th>Время %</th>
              <th>План ваг.</th>
              <th>Факт ваг.</th>
              <th>Вагоны %</th>
              <th>Клиентское соглашение</th>
            </tr>

          </thead>
          <tbody id="anReportBody"></tbody>
        </table>
      </div>
    </div>
  `;
}

window.setAnalyticsPeriod = (daysBack) => {
  const to = new Date();
  const from = new Date();
  from.setDate(to.getDate() - Math.max(0, daysBack - 1));
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  document.getElementById("anDateFrom").value = fmt(from);
  document.getElementById("anDateTo").value = fmt(to);
  renderAnalyticsData();
};

window.updateAnalytics = () => renderAnalyticsData();

function reportParams() {
  const params = new URLSearchParams();
  const station = document.getElementById("anStation").value;
  if (station !== "ALL") params.set("station",station);
  const since = document.getElementById("anDateFrom").value;
  const until = document.getElementById("anDateTo").value;
  if (since) params.set("since",since);
  if (until) params.set("until",until);
  return params;
}

function countReasons(rows) {
  const counts = Object.create(null);
  for (const {reason,n} of rows) counts[reason] = (counts[reason] || 0) + n;
  return counts;
}

let reportRequest;
let reasons = [];
async function renderAnalyticsData() {
  reportRequest?.abort();
  const controller = reportRequest = new AbortController();
  reasons = [];
  for (const id of ["anKpiGrid","anTopReasons","anWorkshopBars","anReportBody","anParetoContainer"])
    document.getElementById(id).replaceChildren();
  const grid = document.getElementById("anKpiGrid");
  grid.textContent = "Загрузка…";
  try {
    const result = await api("/api/wagon/analytics?" + reportParams(), {signal:controller.signal});
    if (controller !== reportRequest) return;
    reasons = result.reasons;
    drawAnalytics(result);
  } catch (err) {
    if (controller === reportRequest) grid.textContent = err.message;
  }
}

function drawAnalytics({groups:groupList, totals}) {
  const {total,schedOk,timeOk,planW,factW} = totals;
  const schedPctNum = total > 0 ? (schedOk / total) * 100 : 0;
  const timePctNum = total > 0 ? (timeOk / total) * 100 : 0;
  const wagonPctNum = planW > 0 ? (factW / planW) * 100 : 0;
  const clientAgreeNum = total > 0 ? (schedPctNum + timePctNum + wagonPctNum) / 3 : 0;

  document.getElementById("anKpiGrid").innerHTML = `
    <div class="stat-box"><div class="title">Подач / уборок за период</div><div class="val num">${total}</div></div>
    <div class="stat-box" style="border-top-color:var(--gain);"><div class="title">Выполнение графика</div><div class="val num pos">${schedPctNum.toFixed(2)}%</div></div>
    <div class="stat-box" style="border-top-color:var(--focus);"><div class="title">Норматив времени</div><div class="val num">${timePctNum.toFixed(2)}%</div></div>
    <div class="stat-box" style="border-top-color:var(--accent);"><div class="title">Вагоны (Факт / План)</div><div class="val num">${factW} / ${planW} (${wagonPctNum.toFixed(2)}%)</div></div>
    <div class="stat-box" style="border-top-color:#a78bfa;"><div class="title">Клиентское соглашение</div><div class="val num">${clientAgreeNum.toFixed(2)}%</div></div>
  `;

  const reasonCounts = countReasons(reasons);
  const top5 = Object.entries(reasonCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const maxReason = top5.length ? top5[0][1] : 1;
  document.getElementById("anTopReasons").innerHTML = top5.length ? top5.map(([name, count]) => `
    <div style="margin-bottom:10px;">
      <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">
        <span>${escapeText(name)}</span><b class="num neg">${count}</b>
      </div>
      <div style="background:var(--line-soft); height:6px; border-radius:3px; overflow:hidden;">
        <div style="background:var(--loss); width:${(count / maxReason) * 100}%; height:100%;"></div>
      </div>
    </div>
  `).join("") : `<p style="color:var(--muted); font-size:13px;">Отклонений за выбранный период не зафиксировано.</p>`;

  document.getElementById("anWorkshopBars").innerHTML = groupList.length ? groupList.map(g => {
    const wPct = g.planW > 0 ? Math.min(100, (g.factW / g.planW) * 100) : 0;
    return `
      <div style="margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">
          <span><b>${escapeText(g.workshop)}</b> <span class="muted">(${escapeText(g.station)})</span></span><b class="num pos">${wPct.toFixed(1)}%</b>
        </div>
        <div style="background:var(--line-soft); height:6px; border-radius:3px; overflow:hidden;">
          <div style="background:var(--gain); width:${wPct}%; height:100%;"></div>
        </div>
      </div>
    `;
  }).join("") : `<p style="color:var(--muted); font-size:13px;">Нет данных за выбранный период.</p>`;

  document.getElementById("anReportBody").innerHTML = groupList.map(g => {
    const gSched = g.total > 0 ? (g.schedOk / g.total) * 100 : 0;
    const gTime = g.total > 0 ? (g.timeOk / g.total) * 100 : 0;
    const gWagon = g.planW > 0 ? (g.factW / g.planW) * 100 : 0;
    const gAgree = g.total > 0 ? ((gSched + gTime + gWagon) / 3).toFixed(2) + "%" : "0.00%";

    return `
      <tr>
        <td>${escapeText(g.station)}</td>
        <td><b>${escapeText(g.workshop)}</b></td>
        <td>${g.total}</td>
        <td>${g.schedOk}</td>
        <td>${gSched.toFixed(2)}%</td>
        <td>${g.timeOk}</td>
        <td>${gTime.toFixed(2)}%</td>
        <td>${g.planW}</td>
        <td>${g.factW}</td>
        <td><b>${gWagon.toFixed(2)}%</b></td>
        <td style="color:#a78bfa;"><b>${gAgree}</b></td>
      </tr>
    `;
  }).join("");

  renderParetoChart(reasons);
}





window.exportAnalyticsCSV = (fmt = "csv") => {
  const params = reportParams();
  params.set("report","true");
  params.set("fmt",fmt);
  window.location.assign("/api/wagon/export?" + params);
};

window.updateParetoOnly = () => renderParetoChart(reasons);

function renderParetoChart(periodRows) {
  const container = document.getElementById("anParetoContainer");
  const wsSelect = document.getElementById("anParetoWorkshop");
  if (!container || !wsSelect) return;

  const currentWs = wsSelect.value || "ALL";
  const workshops = [...new Set(periodRows.map(r => r.workshop).filter(Boolean))];
  wsSelect.innerHTML = `<option value="ALL">Все цеха (${workshops.length})</option>` +
    workshops.map(w => `<option value="${escapeText(w)}" ${w === currentWs ? "selected" : ""}>Цех: ${escapeText(w)}</option>`).join("");

  const activeWs = wsSelect.value;
  const filteredRows = activeWs === "ALL"
    ? periodRows
    : periodRows.filter(r => r.workshop === activeWs);

  const counts = countReasons(filteredRows);
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (sorted.length === 0) {
    container.innerHTML = `<p style="color:var(--muted); font-size:13px; padding:16px 0;">Нет отклонений для построения диаграммы Парето.</p>`;
    return;
  }

  const totalIncidents = sorted.reduce((sum, [, c]) => sum + c, 0);
  const maxCount = sorted[0][1];

  let cum = 0;
  const items = sorted.map(([name, count]) => {
    cum += count;
    const pct = (cum / totalIncidents) * 100;
    return { name, count, cumPct: pct, sharePct: (count / totalIncidents) * 100 };
  });

  const padL = 55, padR = 55, padT = 25, padB = 95;
  const colW = Math.max(75, Math.floor(1100 / items.length));
  const chartW = Math.max(850, items.length * colW);
  const chartH = 260;
  const svgW = padL + chartW + padR;
  const svgH = padT + chartH + padB;

  const yLeft = (val) => padT + chartH - (val / maxCount) * chartH;
  const yRight = (pct) => padT + chartH - (pct / 100) * chartH;

  let gridSvg = "";
  for (let i = 0; i <= 5; i++) {
    const frac = i / 5;
    const y = padT + chartH - frac * chartH;
    const leftVal = Math.round(maxCount * frac);
    const rightVal = Math.round(100 * frac);
    gridSvg += `
      <line x1="${padL}" y1="${y}" x2="${padL + chartW}" y2="${y}" stroke="#212b33" stroke-width="1" />
      <text x="${padL - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#8e9ca5">${leftVal}</text>
      <text x="${padL + chartW + 8}" y="${y + 4}" text-anchor="start" font-size="11" fill="#e3b04b">${rightVal}%</text>
    `;
  }

  const y80 = yRight(80);
  const line80Svg = `
    <line x1="${padL}" y1="${y80}" x2="${padL + chartW}" y2="${y80}" stroke="#ef7b6c" stroke-width="1.5" stroke-dasharray="6,4" />
    <text x="${padL + 6}" y="${y80 - 5}" font-size="11" font-weight="600" fill="#ef7b6c">Порог 80% (ключевые причины)</text>
  `;

  let barsSvg = "";
  let points = [];
  let dotsSvg = "";
  let labelsSvg = "";

  items.forEach((it, idx) => {
    const cx = padL + idx * colW + colW / 2;
    const barW = Math.min(48, colW * 0.62);
    const barX = cx - barW / 2;
    const barY = yLeft(it.count);
    const barH = padT + chartH - barY;
    const ptY = yRight(it.cumPct);

    points.push(`${cx},${ptY}`);
    const shortName = it.name.length > 18 ? it.name.slice(0, 17) + "…" : it.name;

    barsSvg += `
      <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="#6aa3ff" fill-opacity="0.85" rx="3" style="cursor:pointer;">
        <title>${escapeText(it.name)}\nСлучаев: ${it.count} (${it.sharePct.toFixed(1)}%)\nНакопленный итог: ${it.cumPct.toFixed(1)}%</title>
      </rect>
      <text x="${cx}" y="${barY - 5}" text-anchor="middle" font-size="11" font-weight="600" fill="#e8ece9">${it.count}</text>
    `;

    dotsSvg += `
      <circle cx="${cx}" cy="${ptY}" r="4.5" fill="#e3b04b" stroke="#182026" stroke-width="1.5" style="cursor:pointer;">
        <title>${escapeText(it.name)}\nНакопленный %: ${it.cumPct.toFixed(1)}%</title>
      </circle>
    `;

    labelsSvg += `
      <text x="${cx}" y="${padT + chartH + 14}" text-anchor="end" font-size="11" fill="#8e9ca5"
            transform="rotate(-32 ${cx} ${padT + chartH + 14})">
        <title>${escapeText(it.name)}</title>${escapeText(shortName)}
      </text>
    `;
  });

  const polylineSvg = `<polyline fill="none" stroke="#e3b04b" stroke-width="2.5" points="${points.join(" ")}" />`;

  container.innerHTML = `
    <svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%; min-width:760px; height:auto; display:block;">
      ${gridSvg}
      ${barsSvg}
      ${line80Svg}
      ${polylineSvg}
      ${dotsSvg}
      ${labelsSvg}
    </svg>
  `;
}