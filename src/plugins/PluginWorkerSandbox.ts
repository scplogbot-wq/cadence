import type { Track } from "../api/bridge";
import { sanitizeExternalUrl, sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";
import type { PluginHttpRequest, PluginHttpResponse } from "./types";

export interface PluginResolvedStream { url: string; mimeType?: string; bitrate?: number; qualityLabel?: string; }

const WORKER_PREAMBLE = `"use strict";
(() => {
  let _rpcSeq = 1, _provider = null, _initError = null;
  const _hostPending = new Map();
  const _postMessage = self.postMessage.bind(self);
  const _addEventListener = self.addEventListener.bind(self);
  const _hostCall = (method, params) => new Promise((resolve, reject) => {
    const id = _rpcSeq++; _hostPending.set(id, { resolve, reject });
    _postMessage({ dir: "to-host", id, method, params });
  });
  const cadence = Object.freeze({
    http: Object.freeze({ fetch: (req) => _hostCall("http.fetch", req) }),
    registerProvider: (impl) => { _provider = impl; },
    log: (...args) => _postMessage({ dir: "log", message: args.map(String).join(" ") }),
  });
  _addEventListener("message", async (ev) => {
    const m = ev.data;
    if (!m || typeof m !== "object") return;
    if (m.dir === "host-reply") {
      const p = _hostPending.get(m.id);
      if (!p) return;
      _hostPending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      return;
    }
    if (m.dir !== "to-plugin") return;
    const reply = (result, error) => _postMessage({ dir: "plugin-reply", id: m.id, result, error });
    try {
      if (m.method === "init") { if (_initError) throw new Error(_initError); reply({ ok: true, hasProvider: Boolean(_provider) }); }
      else if (m.method === "search") {
        if (!_provider || typeof _provider.search !== "function") return reply([]);
        const out = await _provider.search(m.params.query, m.params.settings || {});
        reply(Array.isArray(out) ? out : []);
      } else if (m.method === "resolveStream") {
        if (!_provider || typeof _provider.resolveStream !== "function") throw new Error("Plugin does not implement resolveStream()");
        reply(await _provider.resolveStream(m.params.track, m.params.settings || {}));
      } else if (m.method === "testConnection") {
        if (_provider && typeof _provider.testConnection === "function") {
          reply(await _provider.testConnection(m.params.settings || {}));
        } else if (_provider && typeof _provider.search === "function") {
          await _provider.search("a", m.params.settings || {});
          reply({ ok: true, detail: "Provider responded cleanly." });
        } else {
          throw new Error("Plugin does not implement testConnection()");
        }
      } else throw new Error("Unknown plugin RPC method: " + m.method);
    } catch (err) { reply(null, err instanceof Error ? err.message : String(err)); }
  });
  const _blockedCtor = function BlockedConstructor() {
    throw new TypeError("Dynamic code evaluation is disabled in plugin sandbox");
  };
  for (const proto of [
    Function.prototype,
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ]) {
    try { Object.defineProperty(proto, "constructor", { value: _blockedCtor, writable: false, configurable: false }); } catch (_) {}
  }
  try { Object.defineProperty(self, "cadence", { value: cadence, writable: false, configurable: false }); } catch (_) {}
  const _blockedGlobals = [
    "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "Worker", "SharedWorker",
    "BroadcastChannel", "caches", "indexedDB", "WebTransport", "RTCPeerConnection", "RTCDataChannel",
    "navigator", "eval", "Function", "postMessage", "onmessage", "onmessageerror",
    "addEventListener", "removeEventListener", "dispatchEvent", "close",
  ];
  const _protoChain = [];
  for (let _cur = self; _cur && _cur !== Object.prototype; _cur = Object.getPrototypeOf(_cur)) {
    _protoChain.push(_cur);
  }
  for (const _target of _protoChain) {
    for (const k of _blockedGlobals) {
      if (_target === self || Object.prototype.hasOwnProperty.call(_target, k)) {
        try { Object.defineProperty(_target, k, { value: undefined, writable: false, configurable: false }); } catch (_) {}
      }
    }
  }
  try {
    (function (cadence) {
      "use strict";
`;

const WORKER_EPILOGUE = `
    })(cadence);
  } catch (_e) {
    _initError = _e instanceof Error ? _e.message : String(_e);
  }
})();
`;

const buildScript = (src: string) => `${WORKER_PREAMBLE}\n${src}\n${WORKER_EPILOGUE}`;

export class PluginWorkerSandbox {
  readonly pluginId: string;
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private rpcSeq = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>();
  private httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>;
  private readyPromise: Promise<void>;

  constructor(pluginId: string, source: string, httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>) {
    this.pluginId = pluginId;
    this.httpHandler = httpHandler;
    const url = URL.createObjectURL(new Blob([buildScript(source)], { type: "application/javascript" }));
    this.blobUrl = url;
    const worker = new Worker(url);
    this.worker = worker;

    worker.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { dir?: string; id?: number; method?: string; params?: unknown; result?: unknown; error?: string };
      if (!m || typeof m !== "object" || typeof m.id !== "number") return;
      if (m.dir === "plugin-reply") {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id); window.clearTimeout(p.timer);
        m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      } else if (m.dir === "to-host") {
        const id = m.id;
        if (m.method === "http.fetch") {
          void this.httpHandler(m.params as PluginHttpRequest)
            .then((result) => this.worker?.postMessage({ dir: "host-reply", id, result }))
            .catch((e) => this.worker?.postMessage({ dir: "host-reply", id, error: e instanceof Error ? e.message : String(e) }));
        } else this.worker?.postMessage({ dir: "host-reply", id, error: `Disallowed host call: ${String(m.method)}` });
      }
    };
    worker.onerror = (ev) => {
      this.revokeBlobUrl();
      this.rejectAll(new Error(ev.message || "Plugin worker runtime error"));
    };
    this.readyPromise = this.call("init", {}, 6000)
      .then(() => undefined)
      .finally(() => this.revokeBlobUrl());
    this.readyPromise.catch(() => {});
  }

  private revokeBlobUrl(): void {
    if (this.blobUrl) {
      try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ }
      this.blobUrl = null;
    }
  }

  private call<T>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.worker) return reject(new Error(`Plugin sandbox '${this.pluginId}' is not running.`));
      const id = this.rpcSeq++;
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Plugin '${this.pluginId}' timed out on ${method}()`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker.postMessage({ dir: "to-plugin", id, method, params });
    });
  }

  async search(query: string, settings: Record<string, unknown>, opts?: { allowLocalArtwork?: boolean; proxyBase?: string }): Promise<Track[]> {
    await this.readyPromise;
    const raw = await this.call<Track[]>("search", { query, settings });
    if (!Array.isArray(raw)) return [];
    const prefix = `${this.pluginId}:`;
    const proxyClean = (opts?.proxyBase || "").replace(/\/+$/, "");
    return raw.slice(0, 50).map((t) => {
      let artworkUrl = "";
      if (typeof t.artworkUrl === "string" && t.artworkUrl.trim()) {
        const httpsUrl = sanitizeSafeImageUrl(t.artworkUrl);
        if (httpsUrl) {
          artworkUrl = httpsUrl;
        } else if (opts?.allowLocalArtwork && proxyClean) {
          const httpUrl = sanitizeExternalUrl(t.artworkUrl, { allowHttp: true, maxLen: 2048 });
          if (httpUrl) artworkUrl = `${proxyClean}/artwork?url=${encodeURIComponent(httpUrl)}`;
        }
      }
      const rawSid = sanitizeSingleLine(String(t.sourceId || ""), 240);
      const sourceId = rawSid ? (rawSid.startsWith(prefix) ? rawSid : `${prefix}${rawSid}`) : "";
      return {
        id: sanitizeSingleLine(String(t.id || `plugin:${this.pluginId}:${Math.random().toString(36).slice(2)}`), 160),
        title: sanitizeSingleLine(String(t.title || "Untitled"), 240) || "Untitled",
        artist: sanitizeSingleLine(String(t.artist || "Unknown Artist"), 240) || "Unknown Artist",
        album: sanitizeSingleLine(String(t.album || ""), 240),
        durationMs: Number.isFinite(Number(t.durationMs)) && Number(t.durationMs) >= 0 ? Math.round(Number(t.durationMs)) : 0,
        artworkUrl,
        provider: "plugin",
        sourceId,
        externalUrl: typeof t.externalUrl === "string" ? sanitizeExternalUrl(t.externalUrl, { allowHttp: false }) ?? "" : "",
      };
    });
  }

  async resolveStream(track: Track, settings: Record<string, unknown>): Promise<PluginResolvedStream> {
    await this.readyPromise;
    return this.call<PluginResolvedStream>("resolveStream", { track, settings });
  }

  async testConnection(settings: Record<string, unknown>): Promise<{ ok: boolean; detail: string }> {
    await this.readyPromise;
    return this.call<{ ok: boolean; detail: string }>("testConnection", { settings }, 12_000);
  }

  private rejectAll(err: Error): void {
    this.pending.forEach((p) => { window.clearTimeout(p.timer); p.reject(err); });
    this.pending.clear();
  }

  terminate(): void {
    this.revokeBlobUrl();
    this.rejectAll(new Error("Plugin sandbox terminated"));
    if (this.worker) { this.worker.terminate(); this.worker = null; }
  }
}
