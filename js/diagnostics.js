import { LOAD_METRICS_KEY, MAX_LOAD_METRICS } from "./config.js";

function readMetrics() {
  try {
    const value = JSON.parse(localStorage.getItem(LOAD_METRICS_KEY) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function getRecentLoadMetrics() {
  return readMetrics();
}

// Keeps a private local history of end-to-end browser -> Render proxy -> DTEK timings.
// Address values and response bodies are deliberately not recorded.
export function recordLoadMetric(metric) {
  const entry = {
    at: new Date().toISOString(),
    endpoint: String(metric.endpoint || "unknown"),
    durationMs: Math.max(0, Math.round(metric.durationMs || 0)),
    ok: Boolean(metric.ok),
    status: Number.isFinite(metric.status) ? metric.status : null,
    outcome: String(metric.outcome || (metric.ok ? "success" : "error")),
  };

  const metrics = [...readMetrics(), entry].slice(-MAX_LOAD_METRICS);
  try {
    localStorage.setItem(LOAD_METRICS_KEY, JSON.stringify(metrics));
  } catch (error) {
    console.warn("[DTEK diagnostics] Не удалось сохранить метрику:", error?.message || error);
  }
  console.debug(`[DTEK timing] ${entry.endpoint}: ${(entry.durationMs / 1000).toFixed(2)} сек.`, entry.outcome);
  return entry;
}

export function getEstimatedDuration(endpoint) {
  const all = readMetrics();
  const lastSuccess = [...all].reverse().find((item) => item.endpoint === endpoint && item.ok);
  if (!lastSuccess) return 60_000;

  // After a long idle period Render may need to wake up; use a cold-start estimate.
  const ageMs = Date.now() - new Date(lastSuccess.at).getTime();
  if (!Number.isFinite(ageMs) || ageMs > 12 * 60_000) return 60_000;

  const recent = all
    .filter((item) => item.endpoint === endpoint && item.ok)
    .slice(-7)
    .map((item) => item.durationMs)
    .filter((duration) => duration > 0)
    .sort((a, b) => a - b);

  if (!recent.length) return 15_000;
  const median = recent[Math.floor(recent.length / 2)];
  return Math.min(30_000, Math.max(3_000, median * 1.8));
}

if (typeof window !== "undefined") {
  // Hidden developer helper: run window.DTEK_DIAGNOSTICS.recent() in DevTools.
  Object.defineProperty(window, "DTEK_DIAGNOSTICS", {
    configurable: false,
    enumerable: false,
    value: Object.freeze({ recent: getRecentLoadMetrics }),
  });
}
