import {
  SCHEDULE_CACHE_PREFIX,
  FACT_CACHE_KEY,
  DIRECTORY_CACHE_KEY,
  DIRECTORY_CACHE_TTL_MS,
} from "./config.js";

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
    console.warn(`[DTEK] Не удалось сохранить ${key}:`, error?.message || error);
    return false;
  }
}

export function getScheduleCacheKey(city, street, house) {
  return [
    SCHEDULE_CACHE_PREFIX,
    (city || "").trim().toLocaleLowerCase(),
    (street || "").trim().toLocaleLowerCase(),
    (house || "").trim().toLocaleLowerCase(),
  ].join("::");
}

export function saveScheduleToCache(city, street, house, json) {
  return writeJson(getScheduleCacheKey(city, street, house), { savedAt: Date.now(), json });
}

export function loadScheduleFromCache(city, street, house) {
  const parsed = readJson(getScheduleCacheKey(city, street, house));
  return parsed && parsed.json && typeof parsed.json === "object" ? parsed : null;
}

export function saveFactToCache(json) {
  return writeJson(FACT_CACHE_KEY, { savedAt: Date.now(), json });
}

export function loadFactFromCache() {
  const parsed = readJson(FACT_CACHE_KEY);
  return parsed && parsed.json && typeof parsed.json === "object" ? parsed : null;
}

export function saveDirectoryToCache(streets) {
  return writeJson(DIRECTORY_CACHE_KEY, { savedAt: Date.now(), streets });
}

export function loadDirectoryFromCache(allowExpired = false) {
  const parsed = readJson(DIRECTORY_CACHE_KEY);
  if (!parsed || !parsed.streets || typeof parsed.streets !== "object") return null;
  const isFresh = Date.now() - Number(parsed.savedAt || 0) < DIRECTORY_CACHE_TTL_MS;
  if (!isFresh && !allowExpired) return null;
  return parsed.streets;
}

export function clearScheduleCache() {
  const keysToRemove = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && (key.startsWith(SCHEDULE_CACHE_PREFIX) || key === DIRECTORY_CACHE_KEY || key === FACT_CACHE_KEY)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));
  } catch (error) {
    console.warn("[DTEK] Не удалось полностью очистить кэш:", error?.message || error);
  }
}
