import { getEstimatedDuration } from "./diagnostics.js";

let activeToken = null;
let updateTimer = null;
let hideTimer = null;
let tokenSequence = 0;

function getElements() {
  return {
    panel: document.getElementById("loadingProgress"),
    label: document.getElementById("loadingLabel"),
    percent: document.getElementById("loadingPercent"),
    track: document.getElementById("loadingProgressTrack"),
    fill: document.getElementById("loadingProgressFill"),
    phase: document.getElementById("loadingPhase"),
    remaining: document.getElementById("loadingRemaining"),
  };
}

function formatSeconds(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest ? `${minutes} мин. ${rest} сек.` : `${minutes} мин.`;
  }
  return `${seconds} сек.`;
}

function renderProgress(token) {
  if (!token || activeToken?.id !== token.id) return;
  const elements = getElements();
  if (!elements.panel) return;

  const elapsed = performance.now() - token.startedAt;
  // Fetch does not expose server-side phases or a reliable total. This is a
  // time-based estimate and deliberately stops at 95% until the response arrives.
  const percent = Math.min(95, Math.max(2, Math.round((elapsed / token.estimateMs) * 90)));
  const remaining = token.estimateMs - elapsed;

  elements.fill.style.width = `${percent}%`;
  elements.percent.textContent = `≈${percent}%`;
  elements.track?.setAttribute("aria-valuenow", String(percent));

  if (elapsed < 1500) {
    elements.phase.textContent = "Отправляем запрос прокси…";
  } else if (remaining > 0) {
    elements.phase.textContent = "Ожидаем ответ прокси и данные ДТЭК…";
  } else {
    elements.phase.textContent = "Ожидание дольше обычного — сервер ещё обрабатывает запрос…";
  }

  elements.remaining.textContent = remaining > 0
    ? `Оценочно осталось: ${formatSeconds(remaining)}`
    : "Остаток времени уточняется…";
}

export function beginLoading(label, endpoint) {
  if (updateTimer) window.clearInterval(updateTimer);
  if (hideTimer) window.clearTimeout(hideTimer);

  const token = {
    id: ++tokenSequence,
    endpoint,
    startedAt: performance.now(),
    estimateMs: getEstimatedDuration(endpoint),
  };
  activeToken = token;

  const elements = getElements();
  elements.panel?.classList.remove("is-error");
  if (elements.panel) elements.panel.hidden = false;
  if (elements.label) elements.label.textContent = label || "Загружаем актуальную информацию…";
  if (elements.fill) elements.fill.style.width = "0%";
  if (elements.percent) elements.percent.textContent = "≈0%";
  if (elements.phase) elements.phase.textContent = "Отправляем запрос прокси…";
  if (elements.remaining) elements.remaining.textContent = `Оценка: до ${formatSeconds(token.estimateMs)}`;
  elements.track?.setAttribute("aria-valuenow", "0");

  renderProgress(token);
  updateTimer = window.setInterval(() => renderProgress(token), 250);
  return token;
}

export function finishLoading(token, { success = true, durationMs = 0 } = {}) {
  if (!token || activeToken?.id !== token.id) return;
  if (updateTimer) window.clearInterval(updateTimer);
  updateTimer = null;

  const elements = getElements();
  const elapsedLabel = formatSeconds(durationMs);
  if (success) {
    if (elements.fill) elements.fill.style.width = "100%";
    if (elements.percent) elements.percent.textContent = "100%";
    if (elements.label) elements.label.textContent = "Информация успешно обновлена";
    if (elements.phase) elements.phase.textContent = `Полное время запроса: ${elapsedLabel}`;
    if (elements.remaining) elements.remaining.textContent = "Готово";
    elements.track?.setAttribute("aria-valuenow", "100");
    elements.panel?.classList.remove("is-error");
  } else {
    elements.panel?.classList.add("is-error");
    if (elements.label) elements.label.textContent = "Не удалось получить свежие данные";
    if (elements.phase) elements.phase.textContent = `Ожидание завершилось через ${elapsedLabel}`;
    if (elements.remaining) elements.remaining.textContent = "Проверяем сохранённый график…";
  }

  activeToken = null;
  hideTimer = window.setTimeout(() => {
    if (elements.panel) elements.panel.hidden = true;
    hideTimer = null;
  }, success ? 2200 : 3200);
}

export function cancelLoading(token) {
  if (!token || activeToken?.id !== token.id) return;
  if (updateTimer) window.clearInterval(updateTimer);
  if (hideTimer) window.clearTimeout(hideTimer);
  updateTimer = null;
  hideTimer = null;
  activeToken = null;
  const panel = document.getElementById("loadingProgress");
  if (panel) panel.hidden = true;
}
