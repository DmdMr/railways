const MONTHS_RU = ["Январь","Февраль","Март","Апрель","Май","Июнь","Июль","Август","Сентябрь","Октябрь","Ноябрь","Декабрь"];
const DOW_RU = ["Пн","Вт","Ср","Чт","Пт","Сб","Вс"];
const pad = (n) => String(n).padStart(2, "0");

let popover = null;


function isWithin24HoursRange(inputId, dateObj, checkTime = false) {

  if (inputId !== "fDate" && inputId !== "fStart" && inputId !== "closeTaskStart") return true;

  const now = new Date();
  const minMs = now.getTime() - 24 * 3600 * 1000;
  const maxMs = now.getTime() + 24 * 3600 * 1000;

  if (!checkTime) {
    // Для сетки календаря: разрешаем день, если хотя бы часть суток попадает в [now - 24ч, now + 24ч]
    const dayStart = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), 0, 0, 0).getTime();
    const dayEnd = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), 23, 59, 59).getTime();
    return dayEnd >= minMs && dayStart <= maxMs;
  }

  // Для точного времени (fStart): строго от (сейчас - 24ч) до (сейчас + 24ч)
  const t = dateObj.getTime();
  return t >= minMs && t <= maxMs;
}



export function attachPicker(inputId, { withTime = true, onSelect = null } = {}) {
  const input = document.getElementById(inputId);
  if (!input) return;

  // Делаем поле текстовым с красивым отображением, но храним ISO в dataset.iso
  input.type = "text";
  input.readOnly = true;
  input.style.cursor = "pointer";
  input.placeholder = withTime ? "дд.мм.гггг чч:мм" : "дд.мм.гггг";

  input.addEventListener("click", (e) => {
    e.stopPropagation();
    openPopover(input, withTime, onSelect);
  });
}

export function setPickerValue(inputId, isoStr) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.dataset.iso = isoStr || "";
  if (!isoStr) {
    input.value = "";
    return;
  }
  const [datePart, timePart] = isoStr.split("T");
  const [y, m, d] = datePart.split("-");
  input.value = timePart ? `${d}.${m}.${y} ${timePart.slice(0, 5)}` : `${d}.${m}.${y}`;
}

export function getPickerValue(inputId) {
  const input = document.getElementById(inputId);
  return input ? (input.dataset.iso || "") : "";
}

function closePopover() {
  if (popover) {
    popover.remove();
    popover = null;
  }
}

document.addEventListener("click", (e) => {
  if (popover && !popover.contains(e.target)) closePopover();
});

function openPopover(input, withTime, onSelect) {
  closePopover();

  const now = new Date();
  let selDate = input.dataset.iso ? new Date(input.dataset.iso) : new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), 0);
  if (isNaN(selDate.getTime())) selDate = now;

  let viewYear = selDate.getFullYear();
  let viewMonth = selDate.getMonth();
  let hour = selDate.getHours();
  let minute = selDate.getMinutes();
  let step = "date"; // "date" | "hour" | "minute"

  popover = document.createElement("div");
  popover.className = "dt-picker-popover";
  popover.addEventListener("click", (e) => e.stopPropagation());

  const rect = input.getBoundingClientRect();
  popover.style.top = `${Math.min(window.innerHeight - 380, rect.bottom + 6)}px`;
  popover.style.left = `${Math.min(window.innerWidth - 325, rect.left)}px`;

  function commit() {
    const dateIso = `${selDate.getFullYear()}-${pad(selDate.getMonth() + 1)}-${pad(selDate.getDate())}`;
    const fullIso = withTime ? `${dateIso}T${pad(hour)}:${pad(minute)}` : dateIso;

    if ((input.id === "fStart" || input.id === "closeTaskStart") && withTime) {
      const chosenDt = new Date(selDate.getFullYear(), selDate.getMonth(), selDate.getDate(), hour, minute, 0);
      if (!isWithin24HoursRange("fStart", chosenDt, true)) {
        alert("Время начала обработки должно быть в пределах ±24 часов от текущего момента!");
        return;
      }
    }

    setPickerValue(input.id, fullIso);
    if (onSelect) onSelect(fullIso);
    closePopover();
  }


  function render() {
    const dateLabel = `${pad(selDate.getDate())}.${pad(selDate.getMonth() + 1)}.${selDate.getFullYear()}`;
    popover.innerHTML = `
      <div class="dt-picker-header">
        <div>
          <div style="font-size:11px; opacity:0.8; cursor:pointer;" id="pkStepDate">${dateLabel}</div>
          ${withTime ? `
            <div class="dt-picker-time-display">
              <span id="pkStepHour" class="${step === "hour" ? "active" : ""}">${pad(hour)}</span>:<span id="pkStepMin" class="${step === "minute" ? "active" : ""}">${pad(minute)}</span>
            </div>` : `<div style="font-size:16px; font-weight:700;">Выбор даты</div>`}
        </div>
        ${withTime ? `<button type="button" class="sm" style="background:#334155;" id="pkToggleMode">${step === "date" ? "Часы 🕒" : "Календарь 📅"}</button>` : ""}
      </div>
      <div class="dt-picker-body" id="pkBody"></div>
      <div class="dt-picker-footer">
        <button type="button" class="secondary sm" id="pkNow">${withTime ? "Сейчас" : "Сегодня"}</button>
        <div style="display:flex; gap:6px;">
          <button type="button" class="secondary sm" id="pkCancel">Отмена</button>
          <button type="button" class="success sm" id="pkOk">ОК</button>
        </div>
      </div>
    `;

    popover.querySelector("#pkStepDate").onclick = () => { step = "date"; render(); };
    if (withTime) {
      popover.querySelector("#pkStepHour").onclick = () => { step = "hour"; render(); };
      popover.querySelector("#pkStepMin").onclick = () => { step = "minute"; render(); };
      popover.querySelector("#pkToggleMode").onclick = () => { step = step === "date" ? "hour" : "date"; render(); };
    }
    popover.querySelector("#pkNow").onclick = () => {
      const n = new Date();
      selDate = n; viewYear = n.getFullYear(); viewMonth = n.getMonth();
      hour = n.getHours(); minute = n.getMinutes();
      commit();
    };
    popover.querySelector("#pkCancel").onclick = closePopover;
    popover.querySelector("#pkOk").onclick = commit;

    const body = popover.querySelector("#pkBody");
    if (step === "date") renderCalendar(body);
    else renderClock(body);
  }

  function renderCalendar(body) {
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startOffset = (firstDay.getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

    const minIso = input.dataset.min || "";
    const maxIso = input.dataset.max || "";

    let cells = DOW_RU.map(d => `<div class="dt-cal-dow">${d}</div>`).join("");
    for (let i = 0; i < startOffset; i++) cells += `<div></div>`;

    for (let d = 1; d <= daysInMonth; d++) {
      const isoDay = `${viewYear}-${pad(viewMonth + 1)}-${pad(d)}`;
      const isSelected = selDate.getFullYear() === viewYear && selDate.getMonth() === viewMonth && selDate.getDate() === d;
      const outOf24h = !isWithin24HoursRange(input.id, new Date(viewYear, viewMonth, d), false);
      const isDisabled = (minIso && isoDay < minIso.slice(0, 10)) || (maxIso && isoDay > maxIso.slice(0, 10)) || outOf24h;
      cells += `<div class="dt-cal-day ${isSelected ? "selected" : ""} ${isDisabled ? "disabled" : ""}" data-day="${d}">${d}</div>`;
    }


    body.innerHTML = `
      <div class="dt-cal-nav">
        <button type="button" class="secondary sm" id="calPrev">‹</button>
        <span>${MONTHS_RU[viewMonth]} ${viewYear}</span>
        <button type="button" class="secondary sm" id="calNext">›</button>
      </div>
      <div class="dt-cal-grid">${cells}</div>
    `;

    body.querySelector("#calPrev").onclick = () => { viewMonth--; if (viewMonth < 0) { viewMonth = 11; viewYear--; } render(); };
    body.querySelector("#calNext").onclick = () => { viewMonth++; if (viewMonth > 11) { viewMonth = 0; viewYear++; } render(); };
    body.querySelectorAll(".dt-cal-day:not(.disabled)").forEach(el => {
      el.onclick = () => {
        selDate = new Date(viewYear, viewMonth, Number(el.dataset.day));
        if (withTime) { step = "hour"; render(); }
        else commit();
      };
    });
  }

  function renderClock(body) {
    const isHour = step === "hour";
    const angle = isHour ? (hour % 12) * 30 : minute * 6;
    const handLen = isHour && hour >= 12 ? 56 : 84;

    let numsHtml = "";
    if (isHour) {
      // Внешний круг: 12, 1..11 (или 00, 1..11), внутренний: 12..23
      for (let h = 0; h < 24; h++) {
        const isInner = h >= 12;
        const r = isInner ? 58 : 88;
        const deg = (h % 12) * 30 - 90;
        const rad = (deg * Math.PI) / 180;
        const x = 110 + r * Math.cos(rad);
        const y = 110 + r * Math.sin(rad);
        numsHtml += `<div class="clock-num ${isInner ? "inner" : ""} ${hour === h ? "active" : ""}" style="left:${x}px; top:${y}px;" data-val="${h}">${pad(h)}</div>`;
      }
    } else {
      for (let m = 0; m < 60; m += 5) {
        const deg = m * 6 - 90;
        const rad = (deg * Math.PI) / 180;
        const x = 110 + 88 * Math.cos(rad);
        const y = 110 + 88 * Math.sin(rad);
        numsHtml += `<div class="clock-num ${minute === m ? "active" : ""}" style="left:${x}px; top:${y}px;" data-val="${m}">${pad(m)}</div>`;
      }
    }

 


        body.innerHTML = `
      <div style="text-align:center; font-size:11px; color:#64748b; margin-bottom:6px;">
        ${isHour
          ? "Выберите час (внешний круг 00–11, внутренний 12–23)"
          : `<div style="display:flex; justify-content:center; align-items:center; gap:8px;">
               <button type="button" class="secondary sm" id="minMinus">−1 мин</button>
               <input type="number" id="minExactInput" min="0" max="59" value="${minute}" style="width:62px; text-align:center; padding:3px; font-weight:700;" />
               <button type="button" class="secondary sm" id="minPlus">+1 мин</button>
             </div>`
        }
      </div>
      <div class="clock-face">
        <div class="clock-hand" style="height:${handLen}px; transform:translateX(-50%) rotate(${angle}deg);"></div>
        <div class="clock-center"></div>
        ${numsHtml}
      </div>
    `;

    if (!isHour) {
      const exactInput = body.querySelector("#minExactInput");
      body.querySelector("#minMinus").onclick = () => { minute = (minute + 59) % 60; render(); };
      body.querySelector("#minPlus").onclick = () => { minute = (minute + 1) % 60; render(); };
      exactInput.onchange = () => {
        const v = Math.max(0, Math.min(59, Number(exactInput.value) || 0));
        minute = v;
        render();
      };
    }

    body.querySelectorAll(".clock-num").forEach(el => {
      el.onclick = () => {
        const val = Number(el.dataset.val);
        if (isHour) {
          hour = val;
          step = "minute";
          render();
        } else {
          minute = val;
          commit();
        }
      };
    });
  }

  document.body.appendChild(popover);
  render();
}

