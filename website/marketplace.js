const CATALOG_URL = "/api/marketplace/v1/catalog";

const CATEGORIES = [
  ["all", "All plugins"],
  ["ui", "UI & Skins"],
  ["apps", "Apps"],
  ["audio", "Audio"],
  ["providers", "Providers"],
  ["visuals", "Shaders"],
];

const CATEGORY_LABELS = Object.fromEntries(CATEGORIES);

const PERMISSION_LABELS = {
  "ui:app": "Interactive App",
  "ui:customize": "UI Skinning",
  "ui:widget": "Dock Widget",
  "ui:embed-video": "Video Embed",
  "audio:reactive": "Audio Reactive",
  "audio:control": "Playback Control",
  "eq-presets": "EQ Presets",
  "audio-dsp": "Audio DSP",
  themes: "Themes",
  shaders: "WebGL2 Shaders",
  "provider:search": "Track Search",
  "provider:stream": "Audio Streaming",
  "provider:lyrics": "Lyrics Provider",
  "local-folders": "Local Folders",
  network: "Network Access",
  "network:local": "Local Network",
  storage: "Plugin Storage",
  commands: "Command Palette",
};

const CATEGORY_ICON_PATHS = {
  ui: "M3 4.5h10v7H3zM6 13.5h4",
  apps: "M3 3h4.2v4.2H3zM8.8 3H13v4.2H8.8zM3 8.8h4.2V13H3zM8.8 8.8H13V13H8.8z",
  audio: "M3 9v3M6 5v7M9 7v5M12 3v9",
  providers: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.8 8h10.4M8 2.5c1.8 1.5 2.5 3.4 2.5 5.5S9.8 12 8 13.5C6.2 12 5.5 10.1 5.5 8S6.2 4 8 2.5Z",
  visuals: "M8 2.5 9.6 6.4 13.5 8 9.6 9.6 8 13.5 6.4 9.6 2.5 8 6.4 6.4Z",
};

const state = {
  plugins: [],
  category: "all",
  query: "",
  sort: "featured",
  loading: true,
  hasLoadedOnce: false,
  openPluginId: "",
  lastTrigger: null,
  bumpedIds: new Set(),
};

const grid = document.querySelector("#marketplace-grid");
const statusEl = document.querySelector("#marketplace-status");
const searchInput = document.querySelector("#marketplace-search");
const searchClear = document.querySelector("#marketplace-search-clear");
const sortSelect = document.querySelector("#marketplace-sort");
const refreshBtn = document.querySelector("#marketplace-refresh");
const categoryList = document.querySelector("#marketplace-categories");
const pluginTotalEl = document.querySelector("#plugin-total");
const downloadTotalEl = document.querySelector("#download-total");
const livePill = document.querySelector("#live-pill");
const livePillText = document.querySelector("#live-pill-text");
const drawerBackdrop = document.querySelector("#mkt-drawer-backdrop");
const drawerEl = document.querySelector("#mkt-drawer");
const drawerBadges = document.querySelector("#mkt-drawer-badges");
const drawerBody = document.querySelector("#mkt-drawer-body");
const drawerFoot = document.querySelector("#mkt-drawer-foot");
const drawerClose = document.querySelector("#mkt-drawer-close");
const toastEl = document.querySelector("#mkt-toast");

const numberFormat = new Intl.NumberFormat();
let toastTimer = 0;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function svgIcon(d, viewBox = "0 0 16 16") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function formatCount(value) {
  return numberFormat.format(toCount(value));
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function isValidPluginId(id) {
  return /^[a-z0-9][a-z0-9._-]{2,63}$/.test(id);
}

function safeExternalHomepage(raw) {
  if (typeof raw !== "string" || !raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return "";
    // Skip legacy dead anchor pointing back to this same site's removed #plugins hash
    if (url.hostname === "cadence-self-omega.vercel.app" && url.hash === "#plugins") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function showToast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add("is-visible"));
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("is-visible");
    window.setTimeout(() => {
      if (!toastEl.classList.contains("is-visible")) toastEl.hidden = true;
    }, 240);
  }, 3000);
}

function syncHeroTotals(highlightBump = false) {
  const totalPlugins = state.plugins.length;
  const totalDownloads = state.plugins.reduce((sum, p) => sum + toCount(p.downloads), 0);
  if (pluginTotalEl) pluginTotalEl.textContent = formatCount(totalPlugins);
  if (downloadTotalEl) {
    downloadTotalEl.textContent = formatCount(totalDownloads);
    if (highlightBump) {
      downloadTotalEl.classList.remove("is-bumped");
      void downloadTotalEl.offsetWidth;
      downloadTotalEl.classList.add("is-bumped");
      window.setTimeout(() => downloadTotalEl.classList.remove("is-bumped"), 1400);
    }
  }
}

function updateUrlParams() {
  const url = new URL(window.location.href);
  if (state.category !== "all") url.searchParams.set("category", state.category);
  else url.searchParams.delete("category");
  if (state.query.trim()) url.searchParams.set("q", state.query.trim());
  else url.searchParams.delete("q");
  if (state.openPluginId) url.searchParams.set("plugin", state.openPluginId);
  else url.searchParams.delete("plugin");
  window.history.replaceState(null, "", url.pathname + url.search);
}

function getFilteredPlugins() {
  const query = state.query.trim().toLowerCase();
  const list = state.plugins.filter((plugin) => {
    const m = plugin.manifest || {};
    if (!isValidPluginId(String(m.id || ""))) return false;
    if (state.category !== "all" && m.category !== state.category) return false;
    if (!query) return true;
    const hay = [
      m.id,
      m.name,
      m.tagline,
      m.description,
      m.author,
      m.category,
      ...(Array.isArray(plugin.tags) ? plugin.tags : []),
      ...(Array.isArray(m.permissions) ? m.permissions : []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(query);
  });

  if (state.sort === "downloads") {
    return [...list].sort((a, b) => toCount(b.downloads) - toCount(a.downloads));
  }
  if (state.sort === "name") {
    return [...list].sort((a, b) =>
      String(a.manifest?.name || "").localeCompare(String(b.manifest?.name || "")),
    );
  }
  if (state.sort === "size") {
    return [...list].sort((a, b) => toCount(a.packageSize) - toCount(b.packageSize));
  }
  return list;
}

function renderCategories() {
  const counts = new Map();
  for (const p of state.plugins) {
    const c = String(p.manifest?.category || "");
    if (c) counts.set(c, (counts.get(c) || 0) + 1);
  }
  categoryList.replaceChildren();
  for (const [id, label] of CATEGORIES) {
    const count = id === "all" ? state.plugins.length : counts.get(id) || 0;
    const btn = el("button", "marketplace-category");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(state.category === id));
    btn.append(document.createTextNode(label));
    if (state.hasLoadedOnce) {
      btn.append(el("span", "marketplace-category__count", formatCount(count)));
    }
    btn.addEventListener("click", () => {
      if (state.category === id) return;
      state.category = id;
      updateUrlParams();
      renderCategories();
      renderPlugins(false);
    });
    categoryList.append(btn);
  }
}

function renderSkeletons() {
  grid.setAttribute("aria-busy", "true");
  grid.replaceChildren();
  for (let i = 0; i < 6; i++) {
    grid.append(el("div", "marketplace-skeleton"));
  }
}

function applyLiveDownloadCount(pluginId, nextCount) {
  const rec = state.plugins.find((p) => p.manifest?.id === pluginId);
  if (!rec) return;
  const resolved = Math.max(toCount(rec.downloads) + 1, toCount(nextCount));
  rec.downloads = resolved;
  state.bumpedIds.add(pluginId);
  syncHeroTotals(true);

  const cardBadge = document.querySelector(`[data-dl-count="${CSS.escape(pluginId)}"]`);
  if (cardBadge) {
    cardBadge.textContent = `${formatCount(resolved)} ${resolved === 1 ? "download" : "downloads"}`;
    const wrap = cardBadge.closest(".marketplace-card__downloads");
    if (wrap) {
      wrap.classList.add("is-bumped");
      window.setTimeout(() => wrap.classList.remove("is-bumped"), 1400);
    }
  }
  const drawerBadge = document.querySelector(`[data-drawer-dl="${CSS.escape(pluginId)}"]`);
  if (drawerBadge) {
    drawerBadge.textContent = formatCount(resolved);
  }
  window.setTimeout(() => state.bumpedIds.delete(pluginId), 1400);
}

async function handlePluginDownload(plugin, anchorEl, event) {
  // Let modified clicks (middle-click, Ctrl/Cmd+click) fall through to native browser handling
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();

  const id = String(plugin.manifest?.id || "");
  if (!isValidPluginId(id)) return;
  if (anchorEl.classList.contains("is-busy")) return;

  const originalLabel = anchorEl.textContent || "Download";
  anchorEl.classList.add("is-busy");
  anchorEl.textContent = "Downloading…";

  try {
    const pkgUrl = `/api/marketplace/v1/packages/${encodeURIComponent(id)}`;
    const res = await fetch(pkgUrl, {
      cache: "no-store",
      headers: { Accept: "application/zip" },
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody?.error) detail = errBody.error;
      } catch {
        /* ignore non-JSON error */
      }
      throw new Error(detail);
    }

    const headerDownloads = Number(res.headers.get("x-plugin-downloads"));
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const tempLink = document.createElement("a");
    tempLink.href = blobUrl;
    tempLink.download = `${id}.cadence-plugin`;
    document.body.append(tempLink);
    tempLink.click();
    tempLink.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);

    applyLiveDownloadCount(id, Number.isFinite(headerDownloads) ? headerDownloads : toCount(plugin.downloads) + 1);
    anchorEl.classList.remove("is-busy");
    anchorEl.classList.add("is-done");
    anchorEl.textContent = "Downloaded";
    showToast(`Downloaded ${plugin.manifest?.name || id} (.cadence-plugin)`);

    window.setTimeout(() => {
      anchorEl.classList.remove("is-done");
      anchorEl.textContent = originalLabel;
    }, 2200);
  } catch (err) {
    anchorEl.classList.remove("is-busy");
    anchorEl.textContent = originalLabel;
    showToast(err instanceof Error ? `Download failed: ${err.message}` : "Download failed. Try again.");
  }
}

function renderPlugins(animateEntrance = false) {
  grid.setAttribute("aria-busy", "false");
  const plugins = getFilteredPlugins();
  grid.replaceChildren();

  if (!plugins.length) {
    const empty = el("div", "marketplace-empty");
    empty.append(
      el("h3", "", state.plugins.length ? "No matching plugins" : "No plugins published yet"),
      el(
        "p",
        "",
        state.plugins.length
          ? "Try a different keyword or reset the active category filter."
          : "Published Cadence official packages will appear here automatically.",
      ),
    );
    if (state.plugins.length) {
      const reset = el("button", "btn btn--secondary", "Reset filters");
      reset.type = "button";
      reset.addEventListener("click", () => {
        state.category = "all";
        state.query = "";
        searchInput.value = "";
        searchClear.hidden = true;
        updateUrlParams();
        renderCategories();
        renderPlugins(false);
        searchInput.focus();
      });
      empty.append(reset);
    }
    grid.append(empty);
    statusEl.textContent = state.plugins.length ? "0 plugins match these filters" : "Live catalog is empty";
    return;
  }

  const showingSpotlight = state.category === "all" && !state.query.trim() && state.sort === "featured";
  statusEl.textContent = `Showing ${formatCount(plugins.length)} of ${formatCount(state.plugins.length)} verified ${state.plugins.length === 1 ? "plugin" : "plugins"}`;

  plugins.forEach((plugin, idx) => {
    const m = plugin.manifest || {};
    const id = String(m.id || "");
    const isSpotlight = showingSpotlight && idx < 2 && Boolean(plugin.featured);
    const card = el(
      "article",
      `marketplace-card${isSpotlight ? " marketplace-card--spotlight" : ""}${animateEntrance ? " is-entering" : ""}`,
    );
    if (animateEntrance) {
      card.style.setProperty("--stagger", `${Math.min(idx, 6) * 38}ms`);
    }

    // Top row: category + featured + version + verified check
    const top = el("div", "marketplace-card__top");
    const chips = el("div", "marketplace-card__chips");
    const catChip = el("span", "marketplace-card__category");
    const iconPath = CATEGORY_ICON_PATHS[m.category] || CATEGORY_ICON_PATHS.apps;
    catChip.append(svgIcon(iconPath), document.createTextNode(CATEGORY_LABELS[m.category] || String(m.category || "Plugin")));
    chips.append(catChip);
    if (plugin.featured) {
      chips.append(el("span", "marketplace-card__featured", "Featured"));
    }

    const verWrap = el("div", "marketplace-card__ver-wrap");
    if (m.version) verWrap.append(el("span", "marketplace-card__version", `v${m.version}`));
    const verified = el("span", "marketplace-card__verified");
    verified.setAttribute("title", "SHA-256 verified official package");
    verified.append(svgIcon("m3.2 8.3 3 3 6.6-6.6"), document.createTextNode("Verified"));
    verWrap.append(verified);
    top.append(chips, verWrap);

    // Title (opens inspector)
    const titleBtn = el("button", "marketplace-card__title-btn", m.name || id);
    titleBtn.type = "button";
    titleBtn.addEventListener("click", () => openDrawer(plugin, titleBtn));

    // Tagline
    const tagline = el("p", "marketplace-card__tagline", m.tagline || m.description || "Official Cadence plugin");

    // Metadata strip (author · size · permissions)
    const meta = el("div", "marketplace-card__meta");
    const sizeText = formatSize(plugin.packageSize);
    const permCount = Array.isArray(m.permissions) ? m.permissions.length : 0;
    const parts = [
      m.author || "Cadence Official",
      sizeText,
      `${permCount} ${permCount === 1 ? "permission" : "permissions"}`,
    ].filter(Boolean);
    parts.forEach((part, pIdx) => {
      if (pIdx > 0) meta.append(el("span", "marketplace-card__meta-sep", "·"));
      meta.append(el("span", "", part));
    });

    // Footer: live download count + Inspect + Download
    const foot = el("div", "marketplace-card__foot");
    const dlCount = toCount(plugin.downloads);
    const dlWrap = el("span", `marketplace-card__downloads${state.bumpedIds.has(id) ? " is-bumped" : ""}`);
    const dlText = el("span", "", `${formatCount(dlCount)} ${dlCount === 1 ? "download" : "downloads"}`);
    dlText.dataset.dlCount = id;
    dlWrap.append(svgIcon("M8 2.5v7.8m0 0-3-3m3 3 3-3M3 13.2h10"), dlText);

    const actions = el("div", "marketplace-card__actions");
    const inspectBtn = el("button", "btn btn--secondary", "Inspect");
    inspectBtn.type = "button";
    inspectBtn.addEventListener("click", () => openDrawer(plugin, inspectBtn));

    const dlBtn = el("a", "btn btn--primary mkt-dl-btn", "Download");
    dlBtn.href = `/api/marketplace/v1/packages/${encodeURIComponent(id)}`;
    dlBtn.setAttribute("download", `${id}.cadence-plugin`);
    dlBtn.addEventListener("click", (e) => void handlePluginDownload(plugin, dlBtn, e));

    actions.append(inspectBtn, dlBtn);
    foot.append(dlWrap, actions);

    card.append(top, titleBtn, tagline, meta, foot);
    grid.append(card);
  });
}

function openDrawer(plugin, triggerEl = null) {
  const m = plugin.manifest || {};
  const id = String(m.id || "");
  if (!isValidPluginId(id)) return;

  state.openPluginId = id;
  state.lastTrigger = triggerEl;
  updateUrlParams();

  drawerBadges.replaceChildren();
  const catChip = el("span", "marketplace-card__category");
  catChip.append(svgIcon(CATEGORY_ICON_PATHS[m.category] || CATEGORY_ICON_PATHS.apps), document.createTextNode(CATEGORY_LABELS[m.category] || m.category || "Plugin"));
  drawerBadges.append(catChip);
  if (m.version) drawerBadges.append(el("span", "marketplace-card__version", `v${m.version}`));
  const verified = el("span", "marketplace-card__verified");
  verified.append(svgIcon("m3.2 8.3 3 3 6.6-6.6"), document.createTextNode("Verified"));
  drawerBadges.append(verified);

  drawerBody.replaceChildren();

  const headerBlock = el("div");
  const title = el("h3", "mkt-drawer__title", m.name || id);
  title.id = "mkt-drawer-title";
  headerBlock.append(title, el("p", "mkt-drawer__sub", m.tagline || ""));

  const facts = el("div", "mkt-drawer__facts");
  const dlFact = el("div", "mkt-fact");
  const dlStrong = el("strong", "", formatCount(plugin.downloads));
  dlStrong.dataset.drawerDl = id;
  dlFact.append(el("span", "", "Live downloads"), dlStrong);

  const sizeFact = el("div", "mkt-fact");
  sizeFact.append(el("span", "", "Package size"), el("strong", "", formatSize(plugin.packageSize) || "—"));

  const minAppFact = el("div", "mkt-fact");
  minAppFact.append(el("span", "", "Min Cadence"), el("strong", "", `v${m.minAppVersion || "1.3.0"}+`));
  facts.append(dlFact, sizeFact, minAppFact);

  const descSec = el("div", "mkt-drawer__section");
  descSec.append(el("h4", "", "About this plugin"), el("p", "mkt-drawer__desc", m.description || m.tagline || "Official Cadence plugin."));

  const permSec = el("div", "mkt-drawer__section");
  permSec.append(el("h4", "", "Declared sandbox permissions"));
  const permList = el("div", "mkt-perm-list");
  const perms = Array.isArray(m.permissions) ? m.permissions : [];
  if (perms.length) {
    for (const p of perms) {
      permList.append(el("span", "mkt-perm-pill", PERMISSION_LABELS[p] || p));
    }
  } else {
    permList.append(el("span", "mkt-perm-pill", "Declarative only (no runtime code)"));
  }
  permSec.append(permList);

  const shaSec = el("div", "mkt-drawer__section");
  shaSec.append(el("h4", "", "SHA-256 package digest"));
  const sha = String(plugin.sha256 || m.sha256 || "");
  const shaBox = el("div", "mkt-sha-box");
  shaBox.append(el("code", "", sha || "Unavailable"));
  if (sha) {
    const copyBtn = el("button", "mkt-copy-btn", "Copy");
    copyBtn.type = "button";
    let copyTimer = 0;
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(sha);
        copyBtn.textContent = "Copied";
        copyBtn.classList.add("is-copied");
      } catch {
        copyBtn.textContent = "Select hash";
      }
      window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyBtn.textContent = "Copy";
        copyBtn.classList.remove("is-copied");
      }, 2000);
    });
    shaBox.append(copyBtn);
  }
  shaSec.append(shaBox);

  const installSec = el("div", "mkt-drawer__section");
  installSec.append(
    el("h4", "", "Install in Cadence"),
    el(
      "p",
      "mkt-drawer__desc",
      `Download ${id}.cadence-plugin below, then open Plugins → Install package inside Cadence for Windows — or click Install directly from the in-app Marketplace tab.`,
    ),
  );

  drawerBody.append(headerBlock, facts, descSec, permSec, shaSec, installSec);

  drawerFoot.replaceChildren();
  const dlBtn = el("a", "btn btn--primary mkt-dl-btn", `Download ${id}.cadence-plugin`);
  dlBtn.href = `/api/marketplace/v1/packages/${encodeURIComponent(id)}`;
  dlBtn.setAttribute("download", `${id}.cadence-plugin`);
  dlBtn.addEventListener("click", (e) => void handlePluginDownload(plugin, dlBtn, e));
  drawerFoot.append(dlBtn);

  const extHome = safeExternalHomepage(m.homepage);
  if (extHome) {
    const homeLink = el("a", "btn btn--secondary", "Homepage");
    homeLink.href = extHome;
    homeLink.target = "_blank";
    homeLink.rel = "noopener noreferrer";
    drawerFoot.append(homeLink);
  }

  drawerBackdrop.hidden = false;
  document.body.style.overflow = "hidden";
  requestAnimationFrame(() => {
    drawerBackdrop.classList.add("is-open");
    drawerEl.focus();
  });
}

function closeDrawer() {
  if (!state.openPluginId && drawerBackdrop.hidden) return;
  state.openPluginId = "";
  updateUrlParams();
  drawerBackdrop.classList.remove("is-open");
  document.body.style.overflow = "";
  window.setTimeout(() => {
    if (!drawerBackdrop.classList.contains("is-open")) drawerBackdrop.hidden = true;
  }, 300);
  if (state.lastTrigger && typeof state.lastTrigger.focus === "function") {
    state.lastTrigger.focus();
    state.lastTrigger = null;
  }
}

async function loadCatalog({ silent = false } = {}) {
  state.loading = true;
  if (refreshBtn) refreshBtn.classList.add("is-spinning");
  if (!state.hasLoadedOnce) {
    renderSkeletons();
    statusEl.dataset.state = "loading";
    statusEl.textContent = "Loading live catalog…";
  }

  try {
    const res = await fetch(CATALOG_URL, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Catalog returned HTTP ${res.status}`);
    const body = await res.json();
    state.plugins = Array.isArray(body.plugins) ? body.plugins : [];
    const firstLoad = !state.hasLoadedOnce;
    state.hasLoadedOnce = true;
    state.loading = false;

    syncHeroTotals(false);
    renderCategories();
    renderPlugins(firstLoad);

    statusEl.dataset.state = "ready";
    if (livePill && livePillText) {
      livePill.classList.remove("is-error");
      livePill.classList.add("is-live");
      livePillText.textContent = `Live · ${formatCount(state.plugins.length)} verified`;
    }

    if (firstLoad && state.openPluginId) {
      const target = state.plugins.find((p) => p.manifest?.id === state.openPluginId);
      if (target) openDrawer(target);
    } else if (state.openPluginId) {
      const target = state.plugins.find((p) => p.manifest?.id === state.openPluginId);
      const drawerBadge = document.querySelector(`[data-drawer-dl="${CSS.escape(state.openPluginId)}"]`);
      if (target && drawerBadge) drawerBadge.textContent = formatCount(target.downloads);
    }
    if (silent) showToast("Live download counts synced");
  } catch (error) {
    state.loading = false;
    statusEl.dataset.state = "error";
    const msg = error instanceof Error ? error.message : "Marketplace is temporarily unavailable";
    statusEl.textContent = `${msg}.`;
    if (livePill && livePillText) {
      livePill.classList.remove("is-live");
      livePill.classList.add("is-error");
      livePillText.textContent = "Catalog offline";
    }
    if (!state.hasLoadedOnce) {
      grid.setAttribute("aria-busy", "false");
      grid.replaceChildren();
      const box = el("div", "marketplace-empty");
      box.append(
        el("h3", "", "Could not load the live catalog"),
        el("p", "", `${msg}. Check your connection and retry.`),
      );
      const retry = el("button", "btn btn--primary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => void loadCatalog());
      box.append(retry);
      grid.append(box);
    }
  } finally {
    if (refreshBtn) refreshBtn.classList.remove("is-spinning");
  }
}

function hydrateFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const cat = params.get("category");
  if (cat && CATEGORY_LABELS[cat]) state.category = cat;
  const q = params.get("q");
  if (q) {
    state.query = q;
    searchInput.value = q;
    searchClear.hidden = false;
  }
  const pluginId = params.get("plugin");
  if (pluginId && isValidPluginId(pluginId)) state.openPluginId = pluginId;
}

searchInput.addEventListener("input", () => {
  state.query = searchInput.value;
  searchClear.hidden = !state.query;
  updateUrlParams();
  renderPlugins(false);
});

searchClear.addEventListener("click", () => {
  state.query = "";
  searchInput.value = "";
  searchClear.hidden = true;
  updateUrlParams();
  renderPlugins(false);
  searchInput.focus();
});

sortSelect.addEventListener("change", () => {
  state.sort = sortSelect.value;
  renderPlugins(false);
});

refreshBtn.addEventListener("click", () => void loadCatalog({ silent: true }));
drawerClose.addEventListener("click", closeDrawer);
drawerBackdrop.addEventListener("click", (e) => {
  if (e.target === drawerBackdrop) closeDrawer();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!drawerBackdrop.hidden) {
      closeDrawer();
      return;
    }
    if (document.activeElement === searchInput && searchInput.value) {
      state.query = "";
      searchInput.value = "";
      searchClear.hidden = true;
      updateUrlParams();
      renderPlugins(false);
    }
  } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const tag = document.activeElement?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && drawerBackdrop.hidden) {
      e.preventDefault();
      searchInput.focus();
    }
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.hasLoadedOnce && !state.loading) {
    void loadCatalog();
  }
});

hydrateFromUrl();
renderCategories();
void loadCatalog();
