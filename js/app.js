import {
  DEFAULT_DTEK_API_URL,
  MAX_PRESETS,
  SCHEDULE_REFRESH_INTERVAL_MS,
  VISIBILITY_REFRESH_MIN_INTERVAL_MS,
} from "./config.js";
import { readState, writeState, readPresets, writePresets, presetId, presetLabel } from "./state.js";
import {
  saveScheduleToCache,
  loadScheduleFromCache,
  saveFactToCache,
  loadFactFromCache,
  saveDirectoryToCache,
  loadDirectoryFromCache,
  clearScheduleCache,
} from "./cache.js";
import { normalizeApiBase, requestJson } from "./api.js";
import {
  getActiveQueue,
  populateQueueSelectOptions,
  renderSavedPresets,
  renderScaleAndHours,
  renderTabs,
  setBanner,
  setNote,
  setupAutocomplete,
  syncHeaderAndFinder,
  tick,
} from "./render.js";
import { beginLoading, finishLoading, cancelLoading } from "./loading.js";

let liveData = null;
let knownHouses = [];
let selectedTs = null;
let activeController = null;
let activeRequestId = 0;
let activeLoadingToken = null;
let liveDirectory = {};
let presetsExpanded = false;
let directoryRequestPromise = null;
let lastScheduleRequestAt = 0;
let deferredInstallPrompt = null;

function initPwa() {
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./service-worker.js").catch((error) => {
        console.warn("[DTEK] Не удалось зарегистрировать Service Worker:", error?.message || error);
      });
    }, { once: true });
  }

  const installButton = document.getElementById("installBtn");
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    if (installButton) installButton.style.display = "inline-flex";
  });

  installButton?.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      await deferredInstallPrompt.userChoice;
    } finally {
      deferredInstallPrompt = null;
      installButton.style.display = "none";
    }
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    if (installButton) installButton.style.display = "none";
  });
}

function renderSavedPresetsBar() {
  renderSavedPresets({
    state: readState(),
    expanded: presetsExpanded,
    onSelect: (preset) => {
      if (preset.mode === "queue") {
        const select = document.getElementById("gpvSelect");
        if (select) select.value = preset.queue;
        writeState({ selectionMode: "queue", manualQueue: preset.queue });
        syncUi();
        loadScheduleForQueue(preset.queue);
        return;
      }

      const city = preset.city || "";
      const street = preset.street || "";
      const house = preset.house || "";
      document.getElementById("cityInput").value = city;
      document.getElementById("streetInput").value = street;
      document.getElementById("houseInput").value = house;
      knownHouses = [];
      writeState({ selectionMode: "manual", city, street, house });
      syncUi();
      loadScheduleForAddress(city, street, house);
    },
    onDelete: () => renderSavedPresetsBar(),
    onToggle: () => {
      presetsExpanded = !presetsExpanded;
      renderSavedPresetsBar();
    },
  });
}

function syncUi() {
  syncHeaderAndFinder({
    state: readState(),
    liveData,
    onPresetsChanged: renderSavedPresetsBar,
  });
}

function renderAll() {
  const state = readState();
  const queue = getActiveQueue(state, liveData);
  selectedTs = renderTabs(liveData?.fact, selectedTs, (timestamp) => {
    selectedTs = timestamp;
    renderAll();
  });
  const house = state.selectionMode === "queue" ? {} : (liveData?.house_data || {});
  renderScaleAndHours({ fact: liveData?.fact, queue, house, selectedTs });
  tick({ fact: liveData?.fact, queue, house });
}

function formatCacheTime(timestamp) {
  if (!timestamp) return "-------";
  return new Date(timestamp).toLocaleString("uk-UA", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function applyJsonPayload(json, city, street, house, fromCacheAt = null) {
  const isQueueMode = readState().selectionMode === "queue";
  const housesObject = json?.data && typeof json.data === "object" ? json.data : {};
  knownHouses = Object.keys(housesObject).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const houseInfo = !isQueueMode && house ? (housesObject[house] || null) : null;
  const reasons = Array.isArray(houseInfo?.sub_type_reason) ? houseInfo.sub_type_reason : [];
  const detectedQueue = reasons[0] || "";
  if (!isQueueMode) writeState({ detectedQueue });

  liveData = {
    house_data: houseInfo || {},
    fact: json?.fact || {},
    preset: json?.preset || {},
  };
  populateQueueSelectOptions(liveData.fact, readState().manualQueue || "GPV4.1");

  const timeLabel = fromCacheAt
    ? `Кэш от ${formatCacheTime(fromCacheAt)}`
    : `Обновлено: ${new Date().toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit" })}`;
  document.getElementById("updatedLine").textContent = `${timeLabel} · ДТЭК от ${json?.fact?.update || "-------"}`;

  if (!isQueueMode && house && !houseInfo) {
    setNote(knownHouses.length
      ? `Дом «${house}» не найден. Выберите номер из списка подсказок в поле дома.`
      : "");
  } else {
    setNote("");
  }

  syncUi();
  renderAll();
}

function cancelActiveScheduleRequest() {
  activeRequestId += 1;
  activeController?.abort();
  activeController = null;
  document.getElementById("applyAddrBtn").disabled = false;
  if (activeLoadingToken) cancelLoading(activeLoadingToken);
  activeLoadingToken = null;
}

function describeRequestError(error) {
  if (error?.timedOut) return "таймаут ожидания ответа прокси";
  if (error?.status) return `HTTP ${error.status}`;
  if (error?.name === "AbortError") return "запрос отменён";
  return error?.message || "ошибка сети";
}

async function runScheduleRequest({ path, method, body, endpoint, label, cached, cacheWriter, apply }) {
  cancelActiveScheduleRequest();
  const requestId = ++activeRequestId;
  const controller = new AbortController();
  activeController = controller;
  const button = document.getElementById("applyAddrBtn");
  button.disabled = true;
  lastScheduleRequestAt = Date.now();

  const loadingToken = beginLoading(label, endpoint);
  activeLoadingToken = loadingToken;
  const startedAt = performance.now();
  let success = false;

  const options = {
    method,
    signal: controller.signal,
  };
  if (body !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }

  try {
    const json = await requestJson(path, options, { endpoint });
    if (requestId !== activeRequestId) return;

    if (!json || typeof json !== "object" || !json.fact) {
      throw new Error("Прокси вернул ответ без блока fact");
    }

    cacheWriter?.(json);
    apply(json, null);
    setBanner(`График обновлён (${formatCacheTime(Date.now())})`, false);
    success = true;
  } catch (error) {
    if (requestId !== activeRequestId) return;
    if (error?.name === "AbortError") return;

    const reason = describeRequestError(error);
    if (cached?.json) {
      apply(cached.json, cached.savedAt);
      setBanner(`Не удалось обновить (${reason}). Показан сохранённый график от ${formatCacheTime(cached.savedAt)}.`, true);
    } else {
      setBanner(`Не удалось получить данные (${reason}). Попробуйте ещё раз.`, true);
    }
  } finally {
    const durationMs = performance.now() - startedAt;
    finishLoading(loadingToken, { success, durationMs });
    if (requestId === activeRequestId) {
      activeController = null;
      activeLoadingToken = null;
      button.disabled = false;
    }
  }
}

async function loadScheduleForQueue(queueCode) {
  const queue = queueCode || "GPV4.1";
  const cached = loadFactFromCache();
  if (cached) {
    applyJsonPayload(cached.json, "", "", "", cached.savedAt);
    setBanner(`Загружаем актуальный график для ${queue}... (показан кэш от ${formatCacheTime(cached.savedAt)})`, true);
  } else {
    setBanner(`Загружаем график для ${queue}...`, false);
  }
  setNote("");

  await runScheduleRequest({
    path: "/fact",
    method: "GET",
    endpoint: "fact",
    label: "Обновляем график очереди…",
    cached,
    cacheWriter: saveFactToCache,
    apply: (json, cacheTime) => applyJsonPayload(json, "", "", "", cacheTime),
  });
}

async function loadScheduleForAddress(city, street, house) {
  if (!city || !street) {
    setNote("Укажите населённый пункт и улицу.");
    return;
  }

  const cached = loadScheduleFromCache(city, street, house);
  if (cached) {
    applyJsonPayload(cached.json, city, street, house, cached.savedAt);
    setBanner(`Загружаем актуальный график... (показан кэш от ${formatCacheTime(cached.savedAt)})`, true);
  } else {
    setBanner("Загружаем график...", false);
  }
  setNote("");

  await runScheduleRequest({
    path: "/",
    method: "POST",
    body: { city, street },
    endpoint: "schedule",
    label: "Получаем график по адресу…",
    cached,
    cacheWriter: (json) => {
      saveScheduleToCache(city, street, house, json);
      saveFactToCache(json);
    },
    apply: (json, cacheTime) => applyJsonPayload(json, city, street, house, cacheTime),
  });
}

async function loadDirectory(forceRefresh = false) {
  if (!forceRefresh) {
    const cached = loadDirectoryFromCache(false);
    if (cached) {
      liveDirectory = cached;
      return cached;
    }
  }
  if (directoryRequestPromise) return directoryRequestPromise;

  directoryRequestPromise = (async () => {
    try {
      const payload = await requestJson("/directory", { method: "GET" }, { endpoint: "directory" });
      if (payload?.streets && typeof payload.streets === "object") {
        liveDirectory = payload.streets;
        saveDirectoryToCache(payload.streets);
      } else {
        throw new Error("Прокси вернул пустой справочник улиц");
      }
      return liveDirectory;
    } catch (error) {
      const fallback = loadDirectoryFromCache(true);
      if (fallback) {
        liveDirectory = fallback;
        return fallback;
      }
      console.warn("[DTEK] Не удалось загрузить справочник:", error?.message || error);
      return null;
    } finally {
      directoryRequestPromise = null;
    }
  })();

  return directoryRequestPromise;
}

function refreshCurrentSelection() {
  const state = readState();
  if (state.selectionMode === "queue") {
    loadScheduleForQueue(state.manualQueue || "GPV4.1");
  } else if (state.selectionMode === "manual" && state.city && state.street) {
    loadScheduleForAddress(state.city, state.street, state.house);
  }
}

function initializeInputs() {
  const state = readState();
  document.getElementById("cityInput").value = state.city || "";
  document.getElementById("streetInput").value = state.street || "";
  document.getElementById("houseInput").value = state.house || "";
  document.getElementById("gpvSelect").value = state.manualQueue || "GPV4.1";
  if (state.finderOpen === false) document.getElementById("finderCollapse").classList.add("is-collapsed");
}

function bindEvents() {
  document.getElementById("savePresetBtn").addEventListener("click", () => {
    const state = readState();
    let preset;
    if (state.selectionMode === "queue") {
      const queue = document.getElementById("gpvSelect").value || state.manualQueue || "GPV4.1";
      preset = { mode: "queue", queue };
    } else {
      const city = document.getElementById("cityInput").value.trim();
      const street = document.getElementById("streetInput").value.trim();
      const house = document.getElementById("houseInput").value.trim();
      if (!city || !street) {
        setBanner("Сначала укажите город и улицу или выберите очередь GPV.", true);
        return;
      }
      preset = { mode: "manual", city, street, house };
    }

    const id = presetId(preset);
    const next = readPresets().filter((item) => presetId(item) !== id);
    next.unshift(preset);
    writePresets(next.slice(0, MAX_PRESETS));
    renderSavedPresetsBar();
    setBanner(`Сохранено: ${presetLabel(preset)}`, false);
  });

  setupAutocomplete("cityInput", "cityDrop", "clearCityBtn", () => Object.keys(liveDirectory), () => {
    document.getElementById("streetInput").value = "";
    document.getElementById("houseInput").value = "";
    knownHouses = [];
  });
  setupAutocomplete("streetInput", "streetDrop", "clearStreetBtn", () => {
    const city = document.getElementById("cityInput").value.trim();
    return liveDirectory[city] || Object.values(liveDirectory).flat();
  }, () => {
    document.getElementById("houseInput").value = "";
    knownHouses = [];
  });
  setupAutocomplete("houseInput", "houseDrop", "clearHouseBtn", () => knownHouses, null);

  document.getElementById("modeManualBtn").addEventListener("click", () => {
    cancelActiveScheduleRequest();
    writeState({ selectionMode: "manual" });
    syncUi();
    setBanner("");
    setNote("");
    renderAll();
  });

  document.getElementById("modeQueueBtn").addEventListener("click", () => {
    const select = document.getElementById("gpvSelect");
    const chosen = select.value || readState().manualQueue || "GPV4.1";
    cancelActiveScheduleRequest();
    writeState({ selectionMode: "queue", manualQueue: chosen });
    syncUi();
    setBanner("");
    setNote("");
    if (liveData?.fact?.data) {
      populateQueueSelectOptions(liveData.fact, chosen);
      renderAll();
    } else {
      loadScheduleForQueue(chosen);
    }
  });

  document.getElementById("gpvSelect").addEventListener("change", () => {
    const chosen = document.getElementById("gpvSelect").value;
    cancelActiveScheduleRequest();
    writeState({ selectionMode: "queue", manualQueue: chosen });
    syncUi();
    if (liveData?.fact?.data) renderAll();
    else loadScheduleForQueue(chosen);
  });

  document.getElementById("modeGeoBtn").addEventListener("click", () => {
    cancelActiveScheduleRequest();
    writeState({ selectionMode: "geo" });
    syncUi();
    setBanner("Автоподбор по геолокации пока недоступен (заглушка).", true);
    renderAll();
  });

  document.getElementById("finderToggleBtn").addEventListener("click", () => {
    const wrapper = document.getElementById("finderCollapse");
    const isCollapsed = wrapper.classList.contains("is-collapsed");
    wrapper.classList.toggle("is-collapsed", !isCollapsed);
    writeState({ finderOpen: isCollapsed });
  });

  const settingsModal = document.getElementById("settingsModal");
  document.getElementById("settingsBtn").addEventListener("click", () => {
    document.getElementById("apiUrlInput").value = readState().apiUrl || DEFAULT_DTEK_API_URL;
    settingsModal.classList.add("open");
  });
  document.getElementById("closeSettingsBtn").addEventListener("click", () => settingsModal.classList.remove("open"));
  settingsModal.addEventListener("click", (event) => {
    if (event.target === settingsModal) settingsModal.classList.remove("open");
  });

  document.getElementById("saveSettingsBtn").addEventListener("click", async () => {
    let nextUrl;
    try {
      nextUrl = normalizeApiBase(document.getElementById("apiUrlInput").value || DEFAULT_DTEK_API_URL);
    } catch (error) {
      setBanner(error.message || "Некорректный URL прокси.", true);
      return;
    }
    cancelActiveScheduleRequest();
    writeState({ apiUrl: nextUrl });
    settingsModal.classList.remove("open");
    setBanner("Настройки сохранены. Обновляем справочник и график…");
    await loadDirectory(true);
    refreshCurrentSelection();
  });

  document.getElementById("clearCacheBtn").addEventListener("click", () => {
    clearScheduleCache();
    liveDirectory = {};
    setBanner("Локальный кэш очищен.");
  });

  document.getElementById("applyAddrBtn").addEventListener("click", () => {
    const state = readState();
    if (state.selectionMode === "queue") {
      const chosen = document.getElementById("gpvSelect").value || "GPV4.1";
      writeState({ selectionMode: "queue", manualQueue: chosen });
      syncUi();
      loadScheduleForQueue(chosen);
      return;
    }

    const city = document.getElementById("cityInput").value.trim();
    const street = document.getElementById("streetInput").value.trim();
    const house = document.getElementById("houseInput").value.trim();
    writeState({ selectionMode: "manual", city, street, house });
    syncUi();
    loadScheduleForAddress(city, street, house);
  });
}

async function initialize() {
  initPwa();
  initializeInputs();
  bindEvents();
  syncUi();
  renderAll();
  window.setInterval(() => {
    const state = readState();
    const queue = getActiveQueue(state, liveData);
    const house = state.selectionMode === "queue" ? {} : (liveData?.house_data || {});
    tick({ fact: liveData?.fact, queue, house });
  }, 1000);

  const cachedDirectory = loadDirectoryFromCache(true);
  if (cachedDirectory) liveDirectory = cachedDirectory;
  loadDirectory(false);

  const initialState = readState();
  if (initialState.selectionMode === "queue") {
    loadScheduleForQueue(initialState.manualQueue || "GPV4.1");
  } else if (initialState.selectionMode === "manual" && initialState.city && initialState.street) {
    loadScheduleForAddress(initialState.city, initialState.street, initialState.house);
  }

  // One permanent refresh loop reads the current selection every time. It also
  // continues working when the user changes between address and GPV modes.
  window.setInterval(() => {
    if (document.visibilityState === "visible") refreshCurrentSelection();
  }, SCHEDULE_REFRESH_INTERVAL_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastScheduleRequestAt >= VISIBILITY_REFRESH_MIN_INTERVAL_MS) {
      refreshCurrentSelection();
    }
  });
}

initialize().catch((error) => {
  console.error("[DTEK] Ошибка инициализации приложения:", error);
  setBanner("Не удалось запустить приложение. Обновите страницу и проверьте подключение.", true);
});
