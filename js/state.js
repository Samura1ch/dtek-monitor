import { DEFAULT_DTEK_API_URL, STATE_KEY, PRESETS_CACHE_KEY } from "./config.js";

const DEFAULT_STATE = Object.freeze({
  selectionMode: "manual",
  detectedQueue: "",
  manualQueue: "GPV4.1",
  city: "",
  street: "",
  house: "",
  finderOpen: true,
  apiUrl: DEFAULT_DTEK_API_URL,
});

function readJson(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    // Storage quota / private mode errors must not break schedule rendering.
    console.warn(`[DTEK] Не удалось сохранить ${key}:`, error?.message || error);
    return false;
  }
}

export function readState() {
  const stored = readJson(STATE_KEY, {});
  const state = { ...DEFAULT_STATE, ...(stored && typeof stored === "object" ? stored : {}) };
  if (!["manual", "queue", "geo"].includes(state.selectionMode)) state.selectionMode = "manual";
  if (typeof state.apiUrl !== "string" || !state.apiUrl.trim()) state.apiUrl = DEFAULT_DTEK_API_URL;
  return state;
}

export function writeState(patch) {
  const next = { ...readState(), ...patch };
  writeJson(STATE_KEY, next);
  return next;
}

export function readPresets() {
  const value = readJson(PRESETS_CACHE_KEY, []);
  return Array.isArray(value) ? value : [];
}

export function writePresets(list) {
  return writeJson(PRESETS_CACHE_KEY, Array.isArray(list) ? list : []);
}

export function presetId(preset) {
  if (preset?.mode === "queue") return `queue::${preset.queue || ""}`;
  return `addr::${(preset?.city || "").trim().toLocaleLowerCase()}::${(preset?.street || "").trim().toLocaleLowerCase()}::${(preset?.house || "").trim().toLocaleLowerCase()}`;
}

export function presetLabel(preset) {
  if (preset?.mode === "queue") return preset.queue || "Очередь";
  const shortStreet = (preset?.street || "").replace(/^(вул\.|просп\.|пров\.|бул\.)\s*/i, "");
  return [shortStreet, preset?.house].filter(Boolean).join(", ") || preset?.city || "Адрес";
}

