import type { Track } from "../api/bridge";
import { sanitizeExternalUrl, sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";
import type { PluginHttpRequest, PluginHttpResponse } from "./types";

export interface PluginResolvedStream {
  url: string;
  mimeType?: string;
  bitrate?: number;
  qualityLabel?: string;
}

const WORKER_PREAMBLE = `
"use strict";
let _rpcSeq = 1;
const _hostPending = new Map();
let _provider = null;
let _initError = null;

function _hostCall(method, params) {
  return new Promise((resolve, reject) => {
    const id = _rpcSeq++;
    _hostPending.set(id, { resolve, reject });
    self.postMessage({ dir: "to-host", id, method, params });
  });
}

const cadence = Object.freeze({
  http: Object.freeze({
    fetch: (req) => _hostCall("http.fetch", req),
  }),
  registerProvider: (impl) => {
    _provider = impl;
  },
  log: (...args) => {
    self.postMessage({ dir: "log", message: args.map(String).join(" ") });
  },
});

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.dir === "host-reply") {
    const p = _hostPending.get(msg.id);
    if (!p) return;
    _hostPending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
    return;
  }
  if (msg.dir === "to-plugin") {
    const reply = (result, error) => self.postMessage({ dir: "plugin-reply", id: msg.id, result, error });
    try {
      if (msg.method === "init") {
        if (_initError) throw new Error(_initError);
        reply({ ok: true, hasProvider: Boolean(_provider) });
      } else if (msg.method === "search") {
        if (!_provider || typeof _provider.search !== "function") {
          reply([]);
          return;
        }
        const out = await _provider.search(msg.params.query, msg.params.settings || {});
        reply(Array.isArray(out) ? out : []);
      } else if (msg.method === "resolveStream") {
        if (!_provider || typeof _provider.resolveStream !== "function") {
          throw new Error("Plugin does not implement resolveStream()");
        }
        const out = await _provider.resolveStream(msg.params.track, msg.params.settings || {});
        reply(out);
      } else {
        throw new Error("Unknown plugin RPC method: " + msg.method);
      }
    } catch (err) {
      reply(null, err instanceof Error ? err.message : String(err));
    }
  }
};

// Lock direct network, IPC, storage, worker-spawning, and dynamic-eval globals BEFORE plugin code runs
for (const k of [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "caches",
  "indexedDB",
  "WebTransport",
  "RTCPeerConnection",
  "RTCDataChannel",
  "navigator",
  "eval",
  "Function",
]) {
  try {
    Object.defineProperty(self, k, { value: undefined, writable: false, configurable: false });
  } catch (_) {}
}
`;

function buildSandboxedWorkerScript(source: string): string {
  return `${WORKER_PREAMBLE}\ntry {\n(function(cadence) {\n"use strict";\n${source}\n})(cadence);\n} catch (_e) {\n  _initError = _e instanceof Error ? _e.message : String(_e);\n}\n`;
}

export class PluginWorkerSandbox {
  readonly pluginId: string;
  private worker: Worker | null = null;
  private rpcSeq = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: number }
  >();
  private httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>;
  private readyPromise: Promise<void>;

  constructor(
    pluginId: string,
    source: string,
    httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>,
  ) {
    this.pluginId = pluginId;
    this.httpHandler = httpHandler;
    const blob = new Blob([buildSandboxedWorkerScript(source)], {
      type: "application/javascript",
    });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    this.worker = worker;

    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as {
        dir?: string;
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: string;
      };
      if (!msg || typeof msg !== "object") return;
      if (msg.dir === "plugin-reply" && typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        window.clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg.result);
      } else if (msg.dir === "to-host" && typeof msg.id === "number") {
        const id = msg.id;
        if (msg.method === "http.fetch") {
          void this.httpHandler(msg.params as PluginHttpRequest)
            .then((res) => this.worker?.postMessage({ dir: "host-reply", id, result: res }))
            .catch((err) =>
              this.worker?.postMessage({
                dir: "host-reply",
                id,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
        } else {
          this.worker?.postMessage({
            dir: "host-reply",
            id,
            error: `Disallowed host call: ${String(msg.method)}`,
          });
        }
      }
    };

    worker.onerror = (ev) => {
      const msg = ev.message || "Plugin worker runtime error";
      this.rejectAll(new Error(msg));
    };

    this.readyPromise = this.call("init", {}, 6000).then(() => undefined);
  }

  private call<T>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.worker) {
        reject(new Error(`Plugin sandbox '${this.pluginId}' is not running.`));
        return;
      }
      const id = this.rpcSeq++;
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Plugin '${this.pluginId}' timed out on ${method}()`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.worker.postMessage({ dir: "to-plugin", id, method, params });
    });
  }

  async search(query: string, settings: Record<string, unknown>): Promise<Track[]> {
    await this.readyPromise;
    const raw = await this.call<Track[]>("search", { query, settings });
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 50).map((t) => ({
      id: sanitizeSingleLine(
        String(t.id || `plugin:${this.pluginId}:${Math.random().toString(36).slice(2)}`),
        160,
      ),
      title: sanitizeSingleLine(String(t.title || "Untitled"), 240) || "Untitled",
      artist: sanitizeSingleLine(String(t.artist || "Unknown Artist"), 240) || "Unknown Artist",
      album: sanitizeSingleLine(String(t.album || ""), 240),
      durationMs: Math.max(0, Number(t.durationMs) || 0),
      artworkUrl: typeof t.artworkUrl === "string" ? sanitizeSafeImageUrl(t.artworkUrl) : "",
      provider: "plugin",
      sourceId: sanitizeSingleLine(String(t.sourceId || ""), 240),
      externalUrl:
        typeof t.externalUrl === "string"
          ? sanitizeExternalUrl(t.externalUrl, { allowHttp: false }) ?? ""
          : "",
    }));
  }

  async resolveStream(
    track: Track,
    settings: Record<string, unknown>,
  ): Promise<PluginResolvedStream> {
    await this.readyPromise;
    return this.call<PluginResolvedStream>("resolveStream", { track, settings });
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      window.clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  terminate(): void {
    this.rejectAll(new Error("Plugin sandbox terminated"));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
