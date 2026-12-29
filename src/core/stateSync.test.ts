import assert from "node:assert/strict";
import test from "node:test";
import type { AccountStatus, PersistedState, SyncResult } from "../api/bridge.ts";
import { DEFAULT_USER_PROFILE_CLEAN } from "../utils/profile.ts";
import type { StateSyncTransport } from "./hostTransport.ts";
import { canCloudSync, StateSyncController } from "./stateSync.ts";

const mkState = (ov: Partial<PersistedState> = {}): PersistedState => ({
  themeId: "obsidian-ember",
  shader: { id: "liquid-glass", reactivity: 0.85, speed: 1.0, frost: 18, calm: 0.42, paused: false },
  appearance: { material: "liquid-glass", glassClarity: 0.54, specularSheen: 0.9, cornerScale: "apple", density: "comfortable", performanceMode: "balanced", beatMotion: "pulse", customAccent: "", customThemes: [] },
  eq: { preset: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], enabled: true, limiter: true, spatialWidth: 0, playbackRate: 1.0, preservesPitch: true, crossfadeSec: 0, preampDb: 0, autoHeadroom: true },
  lyricsChords: { enabled: false, instrument: "guitar", pitchMode: "capo", showChordBar: true, viewPreference: "auto", lookaheadClarity: true, notationMode: "chords", sheetZoom: 100 },
  volume: 0.85, muted: false, shuffle: false, repeat: "off", statsfmHandle: "", statsfmToken: "",
  accounts: { soundcloudHandle: "", soundcloudToken: "", soundcloudClientId: "", spotifyToken: "", youtubeCookie: "", youtubePoToken: "", invidiousInstance: "", audiusHandle: "", jamendoClientId: "", listenbrainzUser: "", providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"], disabledProviders: [], autoRadio: true },
  favorites: [], playlists: [], recentSearches: [], plugins: [], userProfile: { ...DEFAULT_USER_PROFILE_CLEAN }, ...ov,
});
const mkStatus = (ov: Partial<AccountStatus> = {}): AccountStatus => ({
  mode: "guest", signedIn: false, username: null, syncServerUrl: "", syncMode: "cloud", customSyncServerUrl: "",
  needsCloudLink: false, syncState: "guest", revision: 0, lastSyncedAt: null, pendingSync: false, encryptionLabel: "Argon2id + AES-256-GCM", lastError: null, ...ov,
});
const SIGNED_IN = mkStatus({ mode: "account", signedIn: true, username: "julio", syncServerUrl: "https://sync.example", syncState: "synced" });
const baseT = (ov: Partial<StateSyncTransport> = {}): StateSyncTransport => ({
  loadPersistedState: async () => mkState({ themeId: "disk" }), savePersistedState: async () => {},
  getAccountStatus: async () => SIGNED_IN, syncAccountNow: async () => ({ status: SIGNED_IN, state: null, changed: false }),
  signOutAccount: async () => ({ status: mkStatus(), state: mkState({ themeId: "guest" }) }), ...ov,
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("StateSyncController: hydration, debounced save coalescing, pre-sync flush, and sign-out", async () => {
  const stIn = mkStatus({ ...SIGNED_IN, revision: 2 });
  assert.equal(canCloudSync(stIn), true); assert.equal(canCloudSync(mkStatus()), false);
  const saves: Array<{ state: PersistedState; expectedSignedIn?: boolean }> = [], events: string[] = [], toasts: string[] = [], themes: string[] = [];
  let syncs = 0;
  const ctrl = new StateSyncController(baseT({
    loadPersistedState: async () => mkState({ themeId: "loaded-theme", volume: 0.7 }),
    savePersistedState: async (st, expectedSignedIn) => { events.push(`save:${st.themeId}:signed=${expectedSignedIn}`); saves.push({ state: st, expectedSignedIn }); },
    getAccountStatus: async () => stIn,
    syncAccountNow: async () => { syncs += 1; events.push(`sync:${syncs}`); return { status: { ...stIn, revision: 3 }, state: syncs === 2 ? mkState({ themeId: "midnight-aurora", volume: 0.6 }) : null, changed: syncs === 2 }; },
    signOutAccount: async () => ({ status: mkStatus(), state: mkState({ themeId: "guest-theme" }) }),
  }), { initialState: mkState(), initialAccountStatus: mkStatus(), saveDebounceMs: 25, syncDebounceMs: 40, bootSyncDelayMs: 500, onStateApplied: (n) => themes.push(n.themeId), onToast: (m) => toasts.push(m) });
  try {
    await ctrl.hydrate();
    assert.equal(ctrl.isHydrated(), true); assert.equal(ctrl.getState().themeId, "loaded-theme"); assert.deepEqual(themes, ["loaded-theme"]);
    ctrl.setState((p) => ({ ...p, themeId: "edit-1" })); ctrl.setState((p) => ({ ...p, themeId: "edit-2" })); ctrl.setState((p) => ({ ...p, themeId: "edit-3" }));
    assert.equal(saves.length, 0);
    await wait(45);
    assert.equal(saves.length, 1); assert.equal(saves[0].state.themeId, "edit-3"); assert.equal(saves[0].expectedSignedIn, true);
    await wait(60); assert.equal(syncs, 1);
    events.length = 0; ctrl.setState((p) => ({ ...p, themeId: "edit-before-sync" }));
    const res = await ctrl.syncNow(false);
    assert.equal(res?.changed, true); assert.deepEqual(events, ["save:edit-before-sync:signed=true", "sync:2"]);
    assert.equal(ctrl.getState().themeId, "midnight-aurora"); assert.ok(toasts.some((t) => t.includes("Synced @julio") && t.includes("Vault updated")));
    const before = saves.length; await wait(50); assert.equal(saves.length, before);
    await ctrl.signOut();
    assert.equal(ctrl.getAccountStatus().signedIn, false); assert.equal(ctrl.getState().themeId, "guest-theme"); assert.ok(toasts.includes("Returned to Guest Mode"));
  } finally { ctrl.dispose(); }
});

test("StateSyncController: preserves mid-sync local edits and flushes pending save before signOut", async () => {
  const stIn = mkStatus({ ...SIGNED_IN, revision: 5 });
  let release!: (r: SyncResult) => void; const order: string[] = [];
  const ctrl = new StateSyncController(baseT({
    loadPersistedState: async () => mkState({ themeId: "base-theme" }), savePersistedState: async (s) => { order.push(`save:${s.themeId}`); },
    getAccountStatus: async () => stIn, syncAccountNow: () => new Promise<SyncResult>((r) => { release = r; }),
    signOutAccount: async () => { order.push("signOut"); return { status: mkStatus(), state: mkState({ themeId: "guest" }) }; },
  }), { initialState: mkState(), initialAccountStatus: mkStatus(), saveDebounceMs: 60, syncDebounceMs: 120, bootSyncDelayMs: 500 });
  try {
    await ctrl.hydrate(); const sp = ctrl.syncNow(true); await wait(10);
    ctrl.setState((p) => ({ ...p, themeId: "mid-sync-user-edit" }));
    release({ status: { ...stIn, revision: 6 }, state: mkState({ themeId: "stale-remote-theme" }), changed: true });
    await sp; assert.equal(ctrl.getState().themeId, "mid-sync-user-edit");
    await ctrl.signOut(); assert.deepEqual(order.slice(-2), ["save:mid-sync-user-edit", "signOut"]);
  } finally { ctrl.dispose(); }
});

test("StateSyncController: saves edits made during pre-sync flush before syncing and protects post-flush edits", async () => {
  const saved: string[] = []; let release!: () => void; let n = 0;
  const ctrl = new StateSyncController(baseT({
    savePersistedState: async (s) => { saved.push(s.themeId); if (++n === 1) await new Promise<void>((r) => { release = r; }); },
  }), { initialState: mkState(), initialAccountStatus: mkStatus(), saveDebounceMs: 5000, syncDebounceMs: 5000, bootSyncDelayMs: 5000 });
  try {
    await ctrl.hydrate(); ctrl.setState((p) => ({ ...p, themeId: "edit1" }));
    const sp = ctrl.syncNow(true); await wait(20);
    ctrl.setState((p) => ({ ...p, themeId: "edit2" })); release(); await sp;
    assert.ok(saved.includes("edit2"));
  } finally { ctrl.dispose(); }
});

test("StateSyncController: failed saves retain dirty state, retry, serialize saves, and block sync on unsaved edits", async () => {
  let fail = true, attempts = 0, active = 0, maxC = 0, syncs = 0;
  const ctrl = new StateSyncController(baseT({
    savePersistedState: async () => { attempts++; active++; maxC = Math.max(maxC, active); await wait(15); active--; if (fail) throw new Error("disk full"); },
    syncAccountNow: async () => { syncs++; return { status: SIGNED_IN, state: mkState({ themeId: "remote" }), changed: true }; },
  }), { initialState: mkState(), initialAccountStatus: mkStatus(), saveDebounceMs: 5000, syncDebounceMs: 5000, bootSyncDelayMs: 5000 });
  try {
    await ctrl.hydrate(); ctrl.setState((p) => ({ ...p, themeId: "dirty" }));
    await Promise.all([ctrl.flushPendingSave(false), ctrl.flushPendingSave(false)]);
    assert.ok(attempts >= 2); assert.equal(maxC, 1);
    syncs = 0; assert.equal(await ctrl.syncNow(true), null); assert.equal(syncs, 0);
    fail = false; await ctrl.flushPendingSave(false); fail = true; await ctrl.flushPendingSave(false);
    assert.equal(attempts >= 5, true);
  } finally { ctrl.dispose(); }
});

test("StateSyncController: stale sync resolving after signOut cannot resurrect account session", async () => {
  let release!: (r: SyncResult) => void;
  const ctrl = new StateSyncController(baseT({ syncAccountNow: () => new Promise<SyncResult>((r) => { release = r; }) }),
    { initialState: mkState(), initialAccountStatus: mkStatus(), saveDebounceMs: 5000, syncDebounceMs: 5000, bootSyncDelayMs: 5000 });
  try {
    await ctrl.hydrate(); const sp = ctrl.syncNow(true); await wait(15); await ctrl.signOut();
    release({ status: SIGNED_IN, state: mkState({ themeId: "vault-theme" }), changed: true }); await sp;
    assert.equal(ctrl.getAccountStatus().signedIn, false); assert.equal(ctrl.getState().themeId, "guest");
  } finally { ctrl.dispose(); }
});

test("StateSyncController: local edits made before hydrate resolves merge onto disk state without losing library", async () => {
  let release!: (s: PersistedState) => void; const saved: PersistedState[] = [];
  const ctrl = new StateSyncController(baseT({
    loadPersistedState: () => new Promise<PersistedState>((r) => { release = r; }), savePersistedState: async (s) => { saved.push(s); },
  }), { initialState: mkState({ volume: 0.7 }), initialAccountStatus: mkStatus(), saveDebounceMs: 20, syncDebounceMs: 5000, bootSyncDelayMs: 5000 });
  try {
    const hp = ctrl.hydrate(); ctrl.setState((p) => ({ ...p, themeId: "picked-before-hydrate" }));
    release(mkState({ themeId: "disk-theme", volume: 0.42, recentSearches: ["keep-me"] })); await hp;
    assert.equal(ctrl.getState().themeId, "picked-before-hydrate"); assert.equal(ctrl.getState().volume, 0.42);
    assert.deepEqual(ctrl.getState().recentSearches, ["keep-me"]); assert.equal(ctrl.isHydrated(), true);
    await wait(60); assert.ok(saved.some((s) => s.themeId === "picked-before-hydrate" && s.volume === 0.42));
  } finally { ctrl.dispose(); }
});
