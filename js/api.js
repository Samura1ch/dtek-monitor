import { DEFAULT_DTEK_API_URL, REQUEST_TIMEOUT_MS } from "./config.js";
import { readState } from "./state.js";
import { recordLoadMetric } from "./diagnostics.js";

export function normalizeApiBase(url) {
  const candidate = (url || DEFAULT_DTEK_API_URL).trim().replace(/\/+$/, "");
  const parsed = new URL(candidate);
  if (!(["http:", "https:"].includes(parsed.protocol))) {
    throw new Error("URL прокси должен начинаться с http:// или https://");
  }
  return candidate;
}

export class ApiRequestError extends Error {
  constructor(message, { status = null, timedOut = false, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ApiRequestError";
    this.status = status;
    this.timedOut = timedOut;
  }
}

export async function requestJson(path, options = {}, { endpoint = path } = {}) {
  const apiBase = normalizeApiBase(readState().apiUrl);
  const url = path.startsWith("http") ? path : `${apiBase}${path}`;
  const parentSignal = options.signal;
  const controller = new AbortController();
  let timeoutFired = false;
  const startedAt = performance.now();
  let status = null;
  let outcome = "success";

  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  }

  const timeoutId = window.setTimeout(() => {
    timeoutFired = true;
    controller.abort(new DOMException("Request timed out", "TimeoutError"));
  }, REQUEST_TIMEOUT_MS);

  try {
    const { signal: _ignoredSignal, ...fetchOptions } = options;
    const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    status = response.status;
    if (!response.ok) {
      throw new ApiRequestError(`HTTP ${response.status}`, { status: response.status });
    }

    try {
      return await response.json();
    } catch (error) {
      outcome = "invalid-json";
      throw new ApiRequestError("Прокси вернул некорректный JSON", { status, cause: error });
    }
  } catch (error) {
    if (timeoutFired) {
      outcome = "timeout";
      throw new ApiRequestError("Превышено время ожидания ответа прокси", { status, timedOut: true, cause: error });
    }
    if (error?.name === "AbortError" || parentSignal?.aborted) {
      outcome = "cancelled";
      throw error;
    }
    outcome = error?.status ? `http-${error.status}` : "network-error";
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    parentSignal?.removeEventListener("abort", abortFromParent);
    recordLoadMetric({
      endpoint,
      durationMs: performance.now() - startedAt,
      ok: outcome === "success",
      status,
      outcome,
    });
  }
}
