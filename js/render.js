import { PRESETS_COLLAPSED_LIMIT } from "./config.js";
import { readPresets, writePresets, presetId, presetLabel } from "./state.js";
import {
  buildIntervals,
  formatHmFromDate,
  halfHourArray,
  hasDaySchedule,
  parseDtekDateTime,
  getTodayAndNextSlots,
} from "./schedule.js";

export function setNote(message) {
  const element = document.getElementById("addrNote");
  if (!element) return;
  element.textContent = message || "";
  element.classList.toggle("visible", Boolean(message));
}

export function setBanner(message, isWarn = false) {
  const element = document.getElementById("statusBanner");
  if (!element) return;
  element.textContent = message || "";
  element.classList.toggle("visible", Boolean(message));
  element.classList.toggle("is-warn", Boolean(message) && Boolean(isWarn));
}

export function getActiveQueue(state, liveData) {
  if (state.selectionMode === "queue") return state.manualQueue || "GPV4.1";
  if (state.detectedQueue) return state.detectedQueue;
  const reasons = liveData?.house_data?.sub_type_reason;
  return Array.isArray(reasons) && reasons[0] ? reasons[0] : "";
}

export function renderSavedPresets({ state, onSelect, onDelete, onToggle, expanded }) {
  const bar = document.getElementById("savedPresetsBar");
  if (!bar) return;

  const presets = readPresets();
  bar.replaceChildren();
  if (!presets.length) return;

  const shouldToggle = presets.length > PRESETS_COLLAPSED_LIMIT;
  const visible = shouldToggle && !expanded ? presets.slice(0, PRESETS_COLLAPSED_LIMIT) : presets;

  visible.forEach((preset) => {
    const wrapper = document.createElement("div");
    wrapper.className = "preset-wrap";

    const selectButton = document.createElement("button");
    selectButton.type = "button";
    selectButton.className = "preset-pill";
    const active = preset.mode === "queue"
      ? state.selectionMode === "queue" && (state.manualQueue || "GPV4.1") === preset.queue
      : state.selectionMode !== "queue"
        && (state.city || "").toLocaleLowerCase() === (preset.city || "").toLocaleLowerCase()
        && (state.street || "").toLocaleLowerCase() === (preset.street || "").toLocaleLowerCase()
        && (state.house || "").toLocaleLowerCase() === (preset.house || "").toLocaleLowerCase();
    if (active) selectButton.classList.add("active");

    const label = document.createElement("span");
    label.className = "preset-label";
    label.textContent = presetLabel(preset);
    selectButton.appendChild(label);
    selectButton.addEventListener("click", () => onSelect(preset));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "preset-del";
    deleteButton.title = "Удалить";
    deleteButton.setAttribute("aria-label", `Удалить ${presetLabel(preset)}`);
    deleteButton.textContent = "✕";
    deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = presetId(preset);
      writePresets(readPresets().filter((item) => presetId(item) !== id));
      onDelete?.();
    });

    wrapper.append(selectButton, deleteButton);
    bar.appendChild(wrapper);
  });

  if (shouldToggle) {
    const toggleButton = document.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = "preset-more-btn";
    toggleButton.textContent = expanded ? "Свернуть" : `+${presets.length - PRESETS_COLLAPSED_LIMIT}`;
    toggleButton.addEventListener("click", () => onToggle?.());
    bar.appendChild(toggleButton);
  }
}

export function populateQueueSelectOptions(factObject, preferredValue = "") {
  const select = document.getElementById("gpvSelect");
  if (!select) return;
  const factData = factObject?.data || {};
  const keys = Object.keys(factData).sort((a, b) => Number(a) - Number(b));
  const firstDay = keys[0] ? factData[keys[0]] : null;
  if (!firstDay || typeof firstDay !== "object") return;

  const queues = Object.keys(firstDay)
    .filter((key) => key.startsWith("GPV"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!queues.length) return;

  const currentValue = preferredValue || select.value || "GPV4.1";
  const fragment = document.createDocumentFragment();
  queues.forEach((queue) => {
    const option = document.createElement("option");
    option.value = queue;
    option.textContent = `Очередь ${queue.replace("GPV", "")} (${queue})`;
    fragment.appendChild(option);
  });
  select.replaceChildren(fragment);
  select.value = queues.includes(currentValue) ? currentValue : queues[0];
}

export function syncHeaderAndFinder({ state, liveData, onPresetsChanged }) {
  const isQueue = state.selectionMode === "queue";
  const isGeo = state.selectionMode === "geo";
  document.getElementById("modeManualBtn")?.classList.toggle("active", !isQueue && !isGeo);
  document.getElementById("modeQueueBtn")?.classList.toggle("active", isQueue);
  document.getElementById("modeGeoBtn")?.classList.toggle("active", isGeo);

  const addressBox = document.getElementById("addressFieldsBox");
  const queueBox = document.getElementById("queueSelectBox");
  if (addressBox) addressBox.style.display = isQueue ? "none" : "grid";
  if (queueBox) queueBox.style.display = isQueue ? "grid" : "none";

  const queue = getActiveQueue(state, liveData);
  const title = document.getElementById("addrTitle");
  if (title) {
    if (isQueue) title.textContent = queue ? `График очереди ${queue}` : "Выбор очереди GPV";
    else title.textContent = [state.city, state.street, state.house].filter(Boolean).join(", ") || "Выберите адрес или очередь";
  }

  const queueChipText = document.getElementById("queueChipText");
  const queueDisplay = document.getElementById("queueDisplay");
  if (queueChipText) queueChipText.textContent = queue ? `Очередь ${queue}` : "-------";
  if (queueDisplay) queueDisplay.textContent = queue ? `Очередь: ${queue}` : "Очередь: -------";
  onPresetsChanged?.();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function highlightMatch(value, query) {
  const text = String(value);
  const needle = (query || "").trim();
  if (!needle) return escapeHtml(text);
  const index = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (index < 0) return escapeHtml(text);
  return `${escapeHtml(text.slice(0, index))}<strong>${escapeHtml(text.slice(index, index + needle.length))}</strong>${escapeHtml(text.slice(index + needle.length))}`;
}

export function setupAutocomplete(inputId, dropId, clearButtonId, getOptions, onPick) {
  const input = document.getElementById(inputId);
  const drop = document.getElementById(dropId);
  const clearButton = document.getElementById(clearButtonId);
  if (!input || !drop || !clearButton) return;

  function renderDrop() {
    const query = input.value.trim().toLocaleLowerCase();
    const options = [...new Set(getOptions() || [])]
      .filter((item) => typeof item === "string" && (!query || item.toLocaleLowerCase().includes(query)))
      .slice(0, 40);

    drop.replaceChildren();
    if (!options.length) {
      drop.classList.remove("open");
      return;
    }

    const fragment = document.createDocumentFragment();
    options.forEach((item) => {
      const option = document.createElement("div");
      option.className = "ac-item";
      option.setAttribute("role", "option");
      option.innerHTML = highlightMatch(item, input.value);
      option.addEventListener("mousedown", (event) => {
        event.preventDefault();
        input.value = item;
        drop.classList.remove("open");
        onPick?.(item);
      });
      fragment.appendChild(option);
    });
    drop.appendChild(fragment);
    drop.classList.add("open");
  }

  input.addEventListener("focus", renderDrop);
  input.addEventListener("input", renderDrop);
  input.addEventListener("blur", () => window.setTimeout(() => drop.classList.remove("open"), 150));
  clearButton.addEventListener("click", () => {
    input.value = "";
    input.focus();
    renderDrop();
    onPick?.(null);
  });
}

export function renderTabs(fact, selectedTs, onSelect) {
  const box = document.getElementById("dayTabs");
  if (!box) return selectedTs;
  box.replaceChildren();

  const factData = fact?.data || {};
  const keys = Object.keys(factData).sort((a, b) => Number(a) - Number(b));
  let nextSelectedTs = selectedTs;
  if (!nextSelectedTs || !factData[nextSelectedTs]) {
    nextSelectedTs = String(fact?.today || keys[0] || "");
  }

  [0, 1].forEach((index) => {
    const timestamp = keys[index] || null;
    const label = index === 0 ? "Сегодня" : "Завтра";
    const button = document.createElement("button");
    button.className = `day-tab${timestamp && nextSelectedTs === timestamp ? " active" : ""}`;
    button.disabled = !timestamp;
    button.textContent = timestamp
      ? `${label} (${new Date(Number(timestamp) * 1000).toLocaleDateString("uk-UA", { day: "2-digit", month: "2-digit" })})`
      : `${label} (нет)`;
    if (timestamp) button.addEventListener("click", () => onSelect(timestamp));
    box.appendChild(button);
  });
  return nextSelectedTs;
}

export function renderScaleAndHours({ fact, queue, house, selectedTs }) {
  const barsElement = document.getElementById("bars24");
  const intervalsElement = document.getElementById("intervalsList");
  if (!barsElement || !intervalsElement) return;
  barsElement.replaceChildren();
  intervalsElement.replaceChildren();

  const factData = fact?.data || {};
  const keys = Object.keys(factData).sort((a, b) => Number(a) - Number(b));
  const activeDay = selectedTs && factData[selectedTs] ? selectedTs : String(fact?.today || keys[0] || "");
  const dayHours = (queue && factData?.[activeDay]?.[queue]) || {};
  const hasSchedule = hasDaySchedule(dayHours);
  const now = new Date();
  const isToday = activeDay === String(fact?.today || keys[0] || "");
  const currentHour = now.getHours() + 1;

  if (!hasSchedule) {
    document.getElementById("intervalsCount").textContent = "—";
    document.getElementById("noLightHours").textContent = house?.end_date ? `До ${house.end_date}` : "Без света: — ч.";

    if (house?.sub_type) {
      const info = document.createElement("div");
      info.className = "interval-item off";
      const text = document.createElement("span");
      text.textContent = `${house.sub_type}${house.end_date ? ` (до ${house.end_date})` : ""}`;
      const badge = document.createElement("span");
      badge.className = "interval-badge";
      badge.textContent = "Статус";
      info.append(text, badge);
      intervalsElement.appendChild(info);
    }

    for (let hour = 1; hour <= 24; hour += 1) {
      const segment = document.createElement("div");
      segment.className = `bar-seg${isToday && hour === currentHour ? " now" : ""}`;
      barsElement.appendChild(segment);
    }
    return;
  }

  const slots = halfHourArray(dayHours);
  const intervals = buildIntervals(slots);
  document.getElementById("intervalsCount").textContent = `${intervals.length} отр.`;

  intervals.forEach((item) => {
    const row = document.createElement("div");
    row.className = `interval-item ${item.isOn ? "on" : "off"}`;
    const text = document.createElement("span");
    text.textContent = item.text;
    const badge = document.createElement("span");
    badge.className = "interval-badge";
    badge.textContent = item.isOn ? "Свет" : "Откл.";
    row.append(text, badge);
    intervalsElement.appendChild(row);
  });

  let offHalfHours = 0;
  for (let hour = 1; hour <= 24; hour += 1) {
    const code = dayHours[String(hour)] || "yes";
    if (code === "no" || code === "maybe") offHalfHours += 2;
    else if (["first", "second", "mfirst", "msecond"].includes(code)) offHalfHours += 1;

    const kind = code === "no" ? "off" : code === "yes" ? "on" : "part";
    const segment = document.createElement("div");
    segment.className = `bar-seg${kind === "off" ? " off" : kind === "part" ? " part" : ""}${isToday && hour === currentHour ? " now" : ""}`;
    barsElement.appendChild(segment);
  }

  const hoursOff = (offHalfHours / 2).toFixed(1).replace(/\.0$/, "");
  document.getElementById("noLightHours").textContent = `Без света: ${hoursOff} ч.`;
}

function resetHeroStatus() {
  document.getElementById("heroCard")?.classList.remove("is-off");
  const tag = document.getElementById("statusTag");
  if (tag) tag.textContent = "СТАТУС —";
  document.getElementById("reasonLine").textContent = "";
  document.getElementById("winBadge").textContent = "--:-- — --:--";
  document.getElementById("nextLabel").textContent = "До следующего изменения:";
  document.getElementById("bigTimer").textContent = "--:--:--";
  document.getElementById("barLeftText").textContent = "-------";
  document.getElementById("barPctText").textContent = "0%";
  document.getElementById("barFill").style.width = "0%";
}

export function tick({ fact, queue, house }) {
  const now = new Date();
  const hero = document.getElementById("heroCard");
  const tag = document.getElementById("statusTag");
  const reasonLine = document.getElementById("reasonLine");
  const nextLabel = document.getElementById("nextLabel");
  const bigTimer = document.getElementById("bigTimer");
  const barLeftText = document.getElementById("barLeftText");
  const barPctText = document.getElementById("barPctText");
  const barFill = document.getElementById("barFill");
  const winBadge = document.getElementById("winBadge");

  const { hasSchedule, slots } = getTodayAndNextSlots(fact, queue);
  const startDate = parseDtekDateTime(house?.start_date);
  const endDate = parseDtekDateTime(house?.end_date);

  if (!hasSchedule && (house?.sub_type || endDate)) {
    const isOff = Boolean(house?.sub_type || (endDate && endDate > now));
    hero?.classList.toggle("is-off", isOff);
    tag.innerHTML = isOff ? '<span class="pulse"></span>СВЕТА НЕТ' : '<span class="pulse"></span>СВЕТ ЕСТЬ';
    reasonLine.textContent = house?.sub_type || "";
    winBadge.textContent = startDate && endDate
      ? `${formatHmFromDate(startDate)} — ${formatHmFromDate(endDate)}`
      : endDate ? `до ${formatHmFromDate(endDate)}` : "--:-- — --:--";

    if (endDate && endDate > now) {
      const secondsLeft = Math.max(0, Math.floor((endDate - now) / 1000));
      const hours = String(Math.floor(secondsLeft / 3600)).padStart(2, "0");
      const minutes = String(Math.floor((secondsLeft % 3600) / 60)).padStart(2, "0");
      const seconds = String(secondsLeft % 60).padStart(2, "0");
      let percent = 0;
      if (startDate && endDate > startDate) {
        const total = Math.max(1, Math.floor((endDate - startDate) / 1000));
        percent = Math.min(100, Math.max(0, Math.round(((total - secondsLeft) / total) * 100)));
      }
      nextLabel.textContent = "Ориентировочно до включения:";
      bigTimer.textContent = `${hours}:${minutes}:${seconds}`;
      barLeftText.textContent = `Включение в ${formatHmFromDate(endDate)}`;
      barPctText.textContent = `${percent}%`;
      barFill.style.width = `${percent}%`;
    } else {
      bigTimer.textContent = "--:--:--";
      barLeftText.textContent = house?.end_date ? `До ${house.end_date}` : "-------";
      barPctText.textContent = "0%";
      barFill.style.width = "0%";
    }
    return;
  }

  if (!hasSchedule) {
    resetHeroStatus();
    return;
  }

  reasonLine.textContent = house?.sub_type ? `Статус: ${house.sub_type}` : "";
  const currentIndex = now.getHours() * 2 + (now.getMinutes() >= 30 ? 1 : 0);
  const isOn = Boolean(slots[currentIndex]);
  hero?.classList.toggle("is-off", !isOn);
  tag.innerHTML = isOn ? '<span class="pulse"></span>СВЕТ ЕСТЬ' : '<span class="pulse"></span>СВЕТА НЕТ';

  let startIndex = currentIndex;
  while (startIndex > 0 && slots[startIndex - 1] === isOn) startIndex -= 1;
  let changeIndex = -1;
  for (let index = currentIndex + 1; index < slots.length; index += 1) {
    if (slots[index] !== isOn) {
      changeIndex = index;
      break;
    }
  }

  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const segmentStart = new Date(midnight.getTime() + startIndex * 30 * 60 * 1000);
  const segmentEnd = new Date(midnight.getTime() + (changeIndex !== -1 ? changeIndex : slots.length) * 30 * 60 * 1000);
  winBadge.textContent = `${formatHmFromDate(segmentStart)} — ${formatHmFromDate(segmentEnd)}`;

  if (changeIndex !== -1) {
    const secondsLeft = Math.max(0, Math.floor((segmentEnd - now) / 1000));
    const totalSeconds = Math.max(1, Math.floor((segmentEnd - segmentStart) / 1000));
    const percent = Math.min(100, Math.max(0, Math.round(((totalSeconds - secondsLeft) / totalSeconds) * 100)));
    const hours = String(Math.floor(secondsLeft / 3600)).padStart(2, "0");
    const minutes = String(Math.floor((secondsLeft % 3600) / 60)).padStart(2, "0");
    const seconds = String(secondsLeft % 60).padStart(2, "0");
    const changeTime = formatHmFromDate(segmentEnd);

    nextLabel.textContent = isOn ? "До следующего отключения:" : "До включения света:";
    bigTimer.textContent = `${hours}:${minutes}:${seconds}`;
    barLeftText.textContent = isOn ? `Отключение в ${changeTime}` : `Включение в ${changeTime}`;
    barPctText.textContent = `${percent}%`;
    barFill.style.width = `${percent}%`;
  } else {
    nextLabel.textContent = "Ближайших изменений:";
    bigTimer.textContent = "—:—:—";
    barLeftText.textContent = isOn ? "Отключений в графике нет" : "-------";
    barPctText.textContent = "100%";
    barFill.style.width = "100%";
  }
}
