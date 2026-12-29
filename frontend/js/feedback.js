import { api } from "./api.js";

let FEEDBACK_LIST = [];
let FB_USER = null;
let FB_STATION = "";
let FB_FILTER = "all"; // "all" | "open" | "answered"

export async function initFeedback(user, currentStation = "") {
  FB_USER = user;
  FB_STATION = currentStation;
  await loadFeedback();
}

export function setFeedbackStation(st) {
  FB_STATION = st;
}

export async function loadFeedback() {
  try {
    FEEDBACK_LIST = await api("/api/wagon/feedback");
  } catch (e) {
    console.error("Ошибка загрузки обратной связи:", e);
    FEEDBACK_LIST = [];
  }
  updateFeedbackBadge();
  renderFeedbackView();
}

function updateFeedbackBadge() {
  const badge = document.getElementById("fbBadge");
  if (!badge) return;
  const isAdmin = FB_USER?.role === "admin";
  // Для админа считаем неотвеченные, для пользователя — отвеченные
  const count = isAdmin
    ? FEEDBACK_LIST.filter(x => !x.reply).length
    : FEEDBACK_LIST.filter(x => !!x.reply).length;

  badge.textContent = count;
  badge.classList.toggle("hidden", count === 0);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderFeedbackView() {
  const box = document.getElementById("viewFeedback");
  if (!box) return;

  const isAdmin = FB_USER?.role === "admin";
  const openCount = FEEDBACK_LIST.filter(x => !x.reply).length;
  const ansCount = FEEDBACK_LIST.filter(x => !!x.reply).length;

  const filtered = FEEDBACK_LIST.filter(item => {
    if (FB_FILTER === "open") return !item.reply;
    if (FB_FILTER === "answered") return !!item.reply;
    return true;
  });

  box.innerHTML = `
    <div style="max-width: 960px; margin: 0 auto;">
      <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px; margin-bottom:18px;">
        <div>
          <h2>Проблемы и решения</h2>
          <p class="muted" style="margin:4px 0 0;">
            ${isAdmin
              ? "Обращения пользователей по работе журнала и ваши ответы"
              : "Опишите проблему, ошибку или предложение в свободной форме — администратор ответит здесь"}
          </p>
        </div>
        <div style="display:flex; gap:6px;">
          <button type="button" class="${FB_FILTER === "all" ? "btn-primary" : "secondary"} sm" onclick="window.setFbFilter('all')">Все (${FEEDBACK_LIST.length})</button>
          <button type="button" class="${FB_FILTER === "open" ? "btn-primary" : "secondary"} sm" onclick="window.setFbFilter('open')">Без ответа (${openCount})</button>
          <button type="button" class="${FB_FILTER === "answered" ? "btn-primary" : "secondary"} sm" onclick="window.setFbFilter('answered')">С ответом (${ansCount})</button>
        </div>
      </div>

        <div class="card" style="border-left: 3px solid var(--accent);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <h3>Новое обращение / задача</h3>
          ${FB_STATION ? `<span class="badge-chip">Станция: ${escapeHtml(FB_STATION)}</span>` : ""}
        </div>
        <textarea id="fbNewMessage" rows="3" oninput="window.autoGrowTextarea(this)" placeholder="Напишите в свободной форме, что работает не так или что стоит улучшить..."></textarea>
        <div style="display:flex; justify-content:flex-end; margin-top:10px;">
          <button type="button" class="btn-primary" onclick="window.submitFeedback()">Отправить сообщение</button>
        </div>
      </div>


      <div style="display:grid; gap:12px;">
        ${filtered.length === 0 ? `
          <div class="card" style="text-align:center; color:var(--muted); padding:28px;">
            Пока нет обращений в этой категории.
          </div>
        ` : filtered.map(item => `
          <div class="card" style="margin-bottom:0; border-left: 3px solid ${item.reply ? "var(--gain)" : "var(--accent)"};">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
              <div style="display:flex; align-items:center; gap:8px;">
                <b>${escapeHtml(item.username)}</b>
                ${item.station ? `<span class="badge-chip">${escapeHtml(item.station)}</span>` : ""}
                <span class="muted" style="font-size:12px;">${escapeHtml(item.created_at)}</span>
              </div>
              <span class="${item.reply ? "bg-green" : "bg-yellow"}" style="padding:2px 8px; border-radius:4px; font-size:11px;">
                ${item.reply ? "Решено / Есть ответ" : "Ожидает ответа"}
              </span>
            </div>

            <div style="white-space:pre-wrap; line-height:1.55; color:var(--text);">${escapeHtml(item.message)}</div>

            ${item.reply ? `
              <div style="margin-top:12px; padding:10px 12px; background:var(--bg); border:1px solid var(--line); border-left:3px solid var(--gain); border-radius:6px;">
                <div style="display:flex; justify-content:space-between; font-size:11px; color:var(--gain); margin-bottom:4px;">
                  <b>Ответ администратора (${escapeHtml(item.replied_by || "admin")})</b>
                  <span class="muted">${escapeHtml(item.replied_at)}</span>
                </div>
                <div style="white-space:pre-wrap; line-height:1.55; color:var(--text);">${escapeHtml(item.reply)}</div>
              </div>
            ` : ""}

            ${isAdmin ? `
              <div style="margin-top:12px; padding-top:10px; border-top:1px solid var(--line-soft);">
                <textarea id="fbReply_${item.id}" rows="2" oninput="window.autoGrowTextarea(this)" placeholder="Напишите ответ пользователю в свободной форме...">${escapeHtml(item.reply || "")}</textarea>
                <div style="display:flex; justify-content:flex-end; margin-top:8px;">
                  <button type="button" class="success sm" onclick="window.sendFeedbackReply('${item.id}')">
                    ${item.reply ? "Обновить ответ" : "Отправить ответ"}
                  </button>
                </div>
              </div>
            ` : ""}
          </div>
        `).join("")}
      </div>
    </div>
  `;

  box.querySelectorAll("textarea").forEach(window.autoGrowTextarea);

}

window.setFbFilter = (flt) => {
  FB_FILTER = flt;
  renderFeedbackView();
};

window.submitFeedback = async () => {
  const el = document.getElementById("fbNewMessage");
  const message = (el?.value || "").trim();
  if (!message) return alert("Введите текст сообщения!");
  try {
    await api("/api/wagon/feedback", {
      method: "POST",
      body: JSON.stringify({ message, station: FB_STATION }),
    });
    el.value = "";
    await loadFeedback();
  } catch (e) {
    alert(e.message);
  }
};

window.sendFeedbackReply = async (ticketId) => {
  const el = document.getElementById(`fbReply_${ticketId}`);
  const reply = (el?.value || "").trim();
  if (!reply) return alert("Введите текст ответа!");
  try {
    await api(`/api/wagon/feedback/${ticketId}/reply`, {
      method: "POST",
      body: JSON.stringify({ reply }),
    });
    await loadFeedback();
  } catch (e) {
    alert(e.message);
  }
};


window.autoGrowTextarea = (el) => {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
};
