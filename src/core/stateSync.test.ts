import assert from "node:assert/strict";
import test from "node:test";
import type { AccountStatus, PersistedState, SyncResult } from "../api/bridge.ts";
import { DEFAULT_USER_PROFILE_CLEAN } from "../utils/profile.ts";
import type { StateSyncTransport } from "./hostTransport.ts";
import { canCloudSync, StateSyncController } from "./stateSync.ts";

function makeState(overrides: Partial<PersistedState> = {}): PersistedState {
  return {
    themeId: "obsidian-ember",
    shader: { id: "liquid-glass", reactivity: 0.85, speed: 1.0, frost: 18, calm: 0.42, paused: false },
    appearance: {
      material: "liquid-glass",
      glassClarity: 0.54,
      specularSheen: 0.9,
      cornerScale: "apple",
      density: "comfortable",
      performanceMode: "balanced",
      beatMotion: "pulse",
      customAccent: "",
      customThemes: [],
    },
    eq: {
      preset: "Flat",
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      enabled: true,
      limiter: true,
      spatialWidth: 0,
      playbackRate: 1.0,
      preservesPitch: true,
      crossfadeSec: 0,
      preampDb: 0,
      autoHeadroom: true,
    },
    lyricsChords: {
      enabled: false,
      instrument: "guitar",
      pitchMode: "capo",
      showChordBar: true,
      viewPreference: "auto",
      lookaheadClarity: true,
      notationMode: "chords",
      sheetZoom: 100,
    },
    volume: 0.85,
    muted: false,
    shuffle: false,
    repeat: "off",
    statsfmHandle: "",
    statsfmToken: "",
    accounts: {
      soundcloudHandle: "",
      soundcloudToken: "",
      soundcloudClientId: "",
      spotifyToken: "",
      youtubeCookie: "",
      youtubePoToken: "",
      invidiousInstance: "",
      audiusHandle: "",
      jamendoClientId: "",
      listenbrainzUser: "",
      providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"],
      disabledProviders: [],
      autoRadio: true,
    },
    favorites: [],
    playlists: [],
    recentSearches: [],
    plugins: [],
    userProfile: { ...DEFAULT_USER_PROFILE_CLEAN },
    ...overrides,
  };
}

function makeAccountStatus(overrides: Partial<AccountStatus> = {}): AccountStatus {
  return {
    mode: "guest",
    signedIn: false,
    username: null,
    syncServerUrl: "",
    syncMode: "cloud",
    customSyncServerUrl: "",
    needsCloudLink: false,
    syncState: "guest",
    revision: 0,
    lastSyncedAt: null,
    pendingSync: false,
    encryptionLabel: "Argon2id + AES-256-GCM",
    lastError: null,
    ...overrides,
  };
}

test("StateSyncController: hydration, debounced save coalescing, pre-sync flush, and sign-out", async () => {
  const signedInStatus = makeAccountStatus({
    mode: "account",
    signedIn: true,
    username: "julio",
    syncServerUrl: "https://sync.example",
    syncState: "synced",
    revision: 2,
  });
  assert.equal(canCloudSync(signedInStatus), true);
  assert.equal(canCloudSync(makeAccountStatus()), false);

  const savedCalls: Array<{ state: PersistedState; expectedSignedIn?: boolean }> = [];
  const events: string[] = [];
  let syncCalls = 0;

  const remoteMerged = makeState({ themeId: "midnight-aurora", volume: 0.6 });

  const transport: StateSyncTransport = {
    loadPersistedState: async () => makeState({ themeId: "loaded-theme", volume: 0.7 }),
    savePersistedState: async (st, expectedSignedIn) => {
      events.push(`save:${st.themeId}:signed=${expectedSignedIn}`);
      savedCalls.push({ state: st, expectedSignedIn });
    },
    getAccountStatus: async () => signedInStatus,
    syncAccountNow: async (): Promise<SyncResult> => {
      syncCalls += 1;
      events.push(`sync:${syncCalls}`);
      return {
        status: { ...signedInStatus, revision: 3 },
        state: syncCalls === 2 ? remoteMerged : null,
        changed: syncCalls === 2,
      };
    },
    signOutAccount: async () => ({
      status: makeAccountStatus(),
      state: makeState({ themeId: "guest-theme" }),
    }),
  };

  const toasts: string[] = [];
  const appliedThemes: string[] = [];
  const ctrl = new StateSyncController(transport, {
    initialState: makeState(),
    initialAccountStatus: makeAccountStatus(),
    saveDebounceMs: 25,
    syncDebounceMs: 40,
    bootSyncDelayMs: 500, // Keep out of immediate test assertions
    onStateApplied: (next) => appliedThemes.push(next.themeId),
    onToast: (m) => toasts.push(m),
  });

  try {
    await ctrl.hydrate();
    assert.equal(ctrl.isHydrated(), true);
    assert.equal(ctrl.getState().themeId, "loaded-theme");
    assert.deepEqual(appliedThemes, ["loaded-theme"]);

    // Rapid edits coalesce into a single debounced save with expectedSignedIn = true
    ctrl.setState((prev) => ({ ...prev, themeId: "edit-1" }));
    ctrl.setState((prev) => ({ ...prev, themeId: "edit-2" }));
    ctrl.setState((prev) => ({ ...prev, themeId: "edit-3" }));
    assert.equal(savedCalls.length, 0);

    await new Promise((r) => setTimeout(r, 45));
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].state.themeId, "edit-3");
    assert.equal(savedCalls[0].expectedSignedIn, true);

    // Wait for post-save debounced cloud sync (syncCalls becomes 1)
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(syncCalls, 1);

    // Dirty local edit followed immediately by explicit syncNow(false) MUST flush local state BEFORE syncAccountNow
    events.length = 0;
    ctrl.setState((prev) => ({ ...prev, themeId: "edit-before-sync" }));
    const res = await ctrl.syncNow(false);
    assert.equal(res?.changed, true);
    assert.deepEqual(events, ["save:edit-before-sync:signed=true", "sync:2"]);
    assert.equal(ctrl.getState().themeId, "midnight-aurora");
    assert.ok(toasts.some((t) => t.includes("Synced @julio") && t.includes("Vault updated")));

    // Remote state applied must NOT schedule another dirty save
    const savesBeforeWait = savedCalls.length;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(savedCalls.length, savesBeforeWait);

    // Sign out restores Guest state cleanly
    await ctrl.signOut();
    assert.equal(ctrl.getAccountStatus().signedIn, false);
    assert.equal(ctrl.getState().themeId, "guest-theme");
    assert.ok(toasts.includes("Returned to Guest Mode"));
  } finally {
    ctrl.dispose();
  }
});

test("StateSyncController: preserves mid-sync local edits and flushes pending save before signOut", async () => {
  const signedInStatus = makeAccountStatus({
    mode: "account",
    signedIn: true,
    username: "julio",
    syncServerUrl: "https://sync.example",
    syncState: "synced",
    revision: 5,
  });
  let releaseSync!: (res: SyncResult) => void;
  const order: string[] = [];

  const transport: StateSyncTransport = {
    loadPersistedState: async () => makeState({ themeId: "base-theme" }),
    savePersistedState: async (st) => {
      order.push(`save:${st.themeId}`);
    },
    getAccountStatus: async () => signedInStatus,
    syncAccountNow: () =>
      new Promise<SyncResult>((res) => {
        releaseSync = res;
      }),
    signOutAccount: async () => {
      order.push("signOut");
      return { status: makeAccountStatus(), state: makeState({ themeId: "guest" }) };
    },
  };

  const ctrl = new StateSyncController(transport, {
    initialState: makeState(),
    initialAccountStatus: makeAccountStatus(),
    saveDebounceMs: 60,
    syncDebounceMs: 120,
    bootSyncDelayMs: 500,
  });

  try {
    await ctrl.hydrate();
    const syncPromise = ctrl.syncNow(true);
    await new Promise((r) => setTimeout(r, 10));

    // User edits state while syncAccountNow is in flight
    ctrl.setState((prev) => ({ ...prev, themeId: "mid-sync-user-edit" }));
    releaseSync({
      status: { ...signedInStatus, revision: 6 },
      state: makeState({ themeId: "stale-remote-theme" }),
      changed: true,
    });
    await syncPromise;

    // Newer mid-sync local edit must NOT be overwritten by stale remote snapshot
    assert.equal(ctrl.getState().themeId, "mid-sync-user-edit");

    // Calling signOut immediately MUST flush the pending debounced edit before signOutAccount runs
    await ctrl.signOut();
    assert.deepEqual(order.slice(-2), ["save:mid-sync-user-edit", "signOut"]);
  } finally {
    ctrl.dispose();
  }
});
