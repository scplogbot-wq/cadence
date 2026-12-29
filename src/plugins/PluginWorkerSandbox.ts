import type { Track } from "../api/bridge";
import { sanitizeExternalUrl, sanitizeSafeImageUrl, sanitizeSingleLine } from "../utils/sanitize";
import type { PluginHttpRequest, PluginHttpResponse } from "./types";

export interface PluginResolvedStream { url: string; mimeType?: string; bitrate?: number; qualityLabel?: string; }

const WORKER_PREAMBLE = `"use strict";(()=>{
let _s=1,_p=null,_ie=null;const _hp=new Map(),_pm=self.postMessage.bind(self),_ae=self.addEventListener.bind(self);
const _hc=(m,p)=>new Promise((resolve,reject)=>{const id=_s++;_hp.set(id,{resolve,reject});_pm({dir:"to-host",id,method:m,params:p});});
const cadence=Object.freeze({http:Object.freeze({fetch:(r)=>_hc("http.fetch",r)}),registerProvider:(i)=>{_p=i;},log:(...a)=>_pm({dir:"log",message:a.map(String).join(" ")})});
_ae("message",async(ev)=>{const m=ev.data;if(!m||typeof m!=="object")return;
if(m.dir==="host-reply"){const p=_hp.get(m.id);if(!p)return;_hp.delete(m.id);m.error?p.reject(new Error(m.error)):p.resolve(m.result);return;}
if(m.dir!=="to-plugin")return;
const reply=(r,e)=>_pm({dir:"plugin-reply",id:m.id,result:r,error:e});
try{
if(m.method==="init"){if(_ie)throw new Error(_ie);reply({ok:true,hasProvider:Boolean(_p)});}
else if(m.method==="search"){if(!_p||typeof _p.search!=="function")return reply([]);const o=await _p.search(m.params.query,m.params.settings||{});reply(Array.isArray(o)?o:[]);}
else if(m.method==="resolveStream"){if(!_p||typeof _p.resolveStream!=="function")throw new Error("Plugin does not implement resolveStream()");reply(await _p.resolveStream(m.params.track,m.params.settings||{}));}
else if(m.method==="testConnection"){if(_p&&typeof _p.testConnection==="function")reply(await _p.testConnection(m.params.settings||{}));else if(_p&&typeof _p.search==="function"){await _p.search("a",m.params.settings||{});reply({ok:true,detail:"Provider responded cleanly."});}else throw new Error("Plugin does not implement testConnection()");}
else throw new Error("Unknown plugin RPC method: "+m.method);
}catch(err){reply(null,err instanceof Error?err.message:String(err));}});
const _bc=function BlockedConstructor(){throw new TypeError("Dynamic code evaluation is disabled in plugin sandbox");};
for(const pr of [Function.prototype,Object.getPrototypeOf(async function(){}),Object.getPrototypeOf(function*(){}),Object.getPrototypeOf(async function*(){})]){try{Object.defineProperty(pr,"constructor",{value:_bc,writable:false,configurable:false});}catch(_){}}
try{Object.defineProperty(self,"cadence",{value:cadence,writable:false,configurable:false});}catch(_){}
const _bg=["fetch","XMLHttpRequest","WebSocket","EventSource","importScripts","Worker","SharedWorker","BroadcastChannel","caches","indexedDB","WebTransport","RTCPeerConnection","RTCDataChannel","navigator","eval","Function","postMessage","onmessage","onmessageerror","addEventListener","removeEventListener","dispatchEvent","close"];
for(let _c=self;_c&&_c!==Object.prototype;_c=Object.getPrototypeOf(_c))for(const k of _bg)if(_c===self||Object.prototype.hasOwnProperty.call(_c,k)){try{Object.defineProperty(_c,k,{value:undefined,writable:false,configurable:false});}catch(_){}}
try{(function(cadence){"use strict";`;
const WORKER_EPILOGUE = `\n})(cadence);}catch(_e){_ie=_e instanceof Error?_e.message:String(_e);}})();`;

export class PluginWorkerSandbox {
  readonly pluginId: string;
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private rpcSeq = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>();
  private httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>;
  private onDead?: (pluginId: string, box: PluginWorkerSandbox) => void;
  private readyPromise: Promise<void>;

  constructor(pluginId: string, source: string, httpHandler: (req: PluginHttpRequest) => Promise<PluginHttpResponse>, onDead?: (pluginId: string, box: PluginWorkerSandbox) => void) {
    this.pluginId = pluginId; this.httpHandler = httpHandler; this.onDead = onDead;
    const url = URL.createObjectURL(new Blob([`${WORKER_PREAMBLE}\n${source}\n${WORKER_EPILOGUE}`], { type: "application/javascript" }));
    this.blobUrl = url;
    try { this.worker = new Worker(url); } catch (err) { this.revokeBlobUrl(); throw err; }
    this.worker.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { dir?: string; id?: number; method?: string; params?: unknown; result?: unknown; error?: string };
      if (!m || typeof m !== "object" || typeof m.id !== "number") return;
      if (m.dir === "plugin-reply") {
        const p = this.pending.get(m.id); if (!p) return;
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
    this.worker.onerror = (ev) => { this.rejectAll(new Error(ev.message || "Plugin worker runtime error")); this.onDead?.(this.pluginId, this); this.terminate(); };
    this.readyPromise = this.call("init", {}, 6000).then(() => undefined).finally(() => this.revokeBlobUrl());
    this.readyPromise.catch(() => {});
  }

  private revokeBlobUrl() { if (this.blobUrl) { try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ } this.blobUrl = null; } }

  private call<T>(method: string, params: unknown, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.worker) return reject(new Error(`Plugin sandbox '${this.pluginId}' is not running.`));
      const id = this.rpcSeq++;
      const timer = window.setTimeout(() => {
        this.pending.delete(id); this.onDead?.(this.pluginId, this); this.terminate();
        reject(new Error(`Plugin '${this.pluginId}' timed out on ${method}()`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker.postMessage({ dir: "to-plugin", id, method, params });
    });
  }

  private async withDeadline<T>(ms: number, fn: (rem: number) => Promise<T>): Promise<T> {
    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()), end = now() + ms;
    await this.readyPromise;
    return fn(Math.max(1, end - now()));
  }

  async search(query: string, settings: Record<string, unknown>, opts?: { allowLocalArtwork?: boolean; proxyBase?: string }): Promise<Track[]> {
    const raw = await this.withDeadline(15_000, (rem) => this.call<Track[]>("search", { query, settings }, rem));
    if (!Array.isArray(raw)) return [];
    const prefix = `${this.pluginId}:`, proxyClean = (opts?.proxyBase || "").replace(/\/+$/, "");
    return raw.slice(0, 50).map((t) => {
      let artworkUrl = "";
      if (typeof t.artworkUrl === "string" && t.artworkUrl.trim()) {
        const httpsUrl = sanitizeSafeImageUrl(t.artworkUrl);
        if (httpsUrl) artworkUrl = httpsUrl;
        else if (opts?.allowLocalArtwork && proxyClean) { const h = sanitizeExternalUrl(t.artworkUrl, { allowHttp: true, maxLen: 2048 }); if (h) artworkUrl = `${proxyClean}/artwork?url=${encodeURIComponent(h)}`; }
      }
      const sid = sanitizeSingleLine(String(t.sourceId || ""), 240);
      return {
        id: sanitizeSingleLine(String(t.id || `plugin:${this.pluginId}:${Math.random().toString(36).slice(2)}`), 160),
        title: sanitizeSingleLine(String(t.title || "Untitled"), 240) || "Untitled",
        artist: sanitizeSingleLine(String(t.artist || "Unknown Artist"), 240) || "Unknown Artist",
        album: sanitizeSingleLine(String(t.album || ""), 240),
        durationMs: Number.isFinite(Number(t.durationMs)) && Number(t.durationMs) >= 0 ? Math.round(Number(t.durationMs)) : 0,
        artworkUrl, provider: "plugin", sourceId: sid ? (sid.startsWith(prefix) ? sid : `${prefix}${sid}`) : "",
        externalUrl: typeof t.externalUrl === "string" ? sanitizeExternalUrl(t.externalUrl, { allowHttp: false }) ?? "" : "",
      };
    });
  }

  resolveStream = (track: Track, settings: Record<string, unknown>) => this.withDeadline(20_000, (r) => this.call<PluginResolvedStream>("resolveStream", { track, settings }, r));
  testConnection = (settings: Record<string, unknown>) => this.withDeadline(12_000, (r) => this.call<{ ok: boolean; detail: string }>("testConnection", { settings }, r));
  private rejectAll(err: Error) { this.pending.forEach((p) => { window.clearTimeout(p.timer); p.reject(err); }); this.pending.clear(); }
  terminate(): void { this.revokeBlobUrl(); this.rejectAll(new Error("Plugin sandbox terminated")); if (this.worker) { this.worker.terminate(); this.worker = null; } this.onDead = undefined; }
}
