import { AsyncLocalStorage } from "node:async_hooks";

// Service shutdown must cancel all outstanding requests, including retries and
// provider fallbacks. Ordinary CLI calls keep their own per-request timeouts.
const signals = new AsyncLocalStorage();
export const withMarketSignal = (signal, work) => signals.run(signal, work);
export function marketFetch(url, options) {
  const signal = signals.getStore();
  if (!signal) return fetch(url, options);
  signal.throwIfAborted();
  return fetch(url, { ...options, signal: AbortSignal.any([signal, options.signal]) });
}
