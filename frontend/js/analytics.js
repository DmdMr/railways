let ALL_ENTRIES = [];
let ALL_STATIONS = [];

export function initAnalytics(entries, refs) {
  ALL_ENTRIES = entries || [];
  ALL_STATIONS = Object.keys(refs?.stations || {});
  renderAnalyticsLayout();
  renderAnalyticsData();
}

function renderAnalyticsLayout() {
  const container = document.getElementById("viewAnalytics");
  if (!container) return;

  const today = new Date().toISOString().slice(0, 10);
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
          ${ALL_STATIONS.map(st => `<option value="${st}">${st}</option>`).join("")}
        </select>
      </div>
      <div style="display:flex; gap:6px;">
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(0)">Сегодня</button>
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(7)">7 дней</button>
        <button type="button" class="secondary" onclick="window.setAnalyticsPeriod(30)">30 дней</button>
      </div>
      <div class="toolbar-actions">
        <button type="button" class="secondary" onclick="window.exportAnalyticsCSV()">Экспорт рапорта (CSV)</button>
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
  from.setDate(to.getDate() - daysBack);
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  document.getElementById("anDateFrom").value = fmt(from);
  document.getElementById("anDateTo").value = fmt(to);
  renderAnalyticsData();
};

window.updateAnalytics = () => renderAnalyticsData();

function getAnalyticsGroups() {
  const dFrom = document.getElementById("anDateFrom")?.value || "";
  const dTo = document.getElementById("anDateTo")?.value || "";
  const stFilter = document.getElementById("anStation")?.value || "ALL";

  const rows = ALL_ENTRIES.filter(r => {
    const st = r.station || "Станция 1";
    return (stFilter === "ALL" || st === stFilter) &&
      (!dFrom || r.work_date >= dFrom) &&
      (!dTo || r.work_date <= dTo);
  });

  const groups = {};
  rows.forEach(r => {
    const key = `${r.station || "Станция 1"}|||${r.workshop}`;
    if (!groups[key]) {
      groups[key] = {
        station: r.station || "Станция 1",
        workshop: r.workshop,
        total: 0,
        schedOk: 0,
        timeOk: 0,
        planW: 0,
        factW: 0
      };
    }
    const g = groups[key];
    g.total++;
    if (r.on_schedule === "Да") g.schedOk++;
    if (r.time_status === "Выполнено") g.timeOk++;
    g.planW += (r.plan_wagons || 0);
    g.factW += (r.fact_wagons || 0);
  });

  return { rows, groupList: Object.values(groups) };
}



function renderAnalyticsData() {
  const { rows, groupList } = getAnalyticsGroups();

  const total = rows.length;
  const schedOk = rows.filter(r => r.on_schedule === "Да").length;
  const timeOk = rows.filter(r => r.time_status === "Выполнено").length;
  const planW = rows.reduce((s, r) => s + (r.plan_wagons || 0), 0);
  const factW = rows.reduce((s, r) => s + (r.fact_wagons || 0), 0);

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

  const reasonCounts = {};
  rows.forEach(r => {
    [r.reason_schedule, r.reason_process, r.reason_request].forEach(reason => {
      if (reason && reason.trim()) {
        reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
      }
    });
  });

  const top5 = Object.entries(reasonCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const maxReason = top5.length ? top5[0][1] : 1;
  document.getElementById("anTopReasons").innerHTML = top5.length ? top5.map(([name, count]) => `
    <div style="margin-bottom:10px;">
      <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">
        <span>${name}</span><b class="num neg">${count}</b>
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
          <span><b>${g.workshop}</b> <span class="muted">(${g.station})</span></span><b class="num pos">${wPct.toFixed(1)}%</b>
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
        <td>${g.station}</td>
        <td><b>${g.workshop}</b></td>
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

  renderParetoChart(rows);
}





window.exportAnalyticsCSV = () => {
  const { groupList } = getAnalyticsGroups();
  const headers = [
    "Станция", "Цех", "Всего подач", "По графику (Да)", "График %",
    "Время (Вып.)", "Время %", "План ваг.", "Факт ваг.", "Вагоны %",
    "Клиентское соглашение"
  ];
  const lines = [headers.join(";")];

  groupList.forEach(g => {
    const gSched = g.total > 0 ? (g.schedOk / g.total) * 100 : 0;
    const gTime = g.total > 0 ? (g.timeOk / g.total) * 100 : 0;
    const gWagon = g.planW > 0 ? (g.factW / g.planW) * 100 : 0;
    const gAgree = g.total > 0 ? ((gSched + gTime + gWagon) / 3).toFixed(2) + "%" : "0.00%";

    lines.push([
      g.station, g.workshop, g.total, g.schedOk, gSched.toFixed(2) + "%",
      g.timeOk, gTime.toFixed(2) + "%", g.planW, g.factW, gWagon.toFixed(2) + "%", gAgree
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(";"));
  });

  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "wagon_report.csv";
  a.click();
};



window.updateParetoOnly = () => {
  const { rows } = getAnalyticsGroups();
  renderParetoChart(rows);
};

function renderParetoChart(periodRows) {
  const container = document.getElementById("anParetoContainer");
  const wsSelect = document.getElementById("anParetoWorkshop");
  if (!container || !wsSelect) return;

  const currentWs = wsSelect.value || "ALL";
  const workshops = [...new Set(periodRows.map(r => r.workshop).filter(Boolean))];
  wsSelect.innerHTML = `<option value="ALL">Все цеха (${workshops.length})</option>` +
    workshops.map(w => `<option value="${w}" ${w === currentWs ? "selected" : ""}>Цех: ${w}</option>`).join("");

  const activeWs = wsSelect.value;
  const filteredRows = activeWs === "ALL"
    ? periodRows
    : periodRows.filter(r => r.workshop === activeWs);

  const counts = {};
  filteredRows.forEach(r => {
    [r.reason_schedule, r.reason_process, r.reason_request].forEach(reason => {
      if (reason && reason.trim()) {
        counts[reason] = (counts[reason] || 0) + 1;
      }
    });
  });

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
        <title>${it.name}\nСлучаев: ${it.count} (${it.sharePct.toFixed(1)}%)\nНакопленный итог: ${it.cumPct.toFixed(1)}%</title>
      </rect>
      <text x="${cx}" y="${barY - 5}" text-anchor="middle" font-size="11" font-weight="600" fill="#e8ece9">${it.count}</text>
    `;

    dotsSvg += `
      <circle cx="${cx}" cy="${ptY}" r="4.5" fill="#e3b04b" stroke="#182026" stroke-width="1.5" style="cursor:pointer;">
        <title>${it.name}\nНакопленный %: ${it.cumPct.toFixed(1)}%</title>
      </circle>
    `;

    labelsSvg += `
      <text x="${cx}" y="${padT + chartH + 14}" text-anchor="end" font-size="11" fill="#8e9ca5"
            transform="rotate(-32 ${cx} ${padT + chartH + 14})">
        <title>${it.name}</title>${shortName}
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