const CATALOG_URL = "/api/marketplace/v1/catalog";
const CATEGORIES = [
  ["all", "All plugins"], ["ui", "UI & Skins"], ["apps", "Apps"],
  ["audio", "Audio"], ["providers", "Providers"], ["visuals", "Shaders"],
];
const state = { plugins: [], category: "all", query: "" };
const grid = document.querySelector("#marketplace-grid");
const status = document.querySelector("#marketplace-status");
const search = document.querySelector("#marketplace-search");
const categoryList = document.querySelector("#marketplace-categories");
const numberFormat = new Intl.NumberFormat();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function formatCount(value) {
  const count = Number(value);
  return numberFormat.format(Number.isFinite(count) && count > 0 ? Math.floor(count) : 0);
}

function renderCategories() {
  categoryList.replaceChildren();
  for (const [id, label] of CATEGORIES) {
    const button = element("button", "marketplace-category", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(state.category === id));
    button.addEventListener("click", () => { state.category = id; renderCategories(); renderPlugins(); });
    categoryList.append(button);
  }
}

function renderPlugins() {
  const query = state.query.trim().toLowerCase();
  const plugins = state.plugins.filter((plugin) => {
    const manifest = plugin.manifest || {};
    if (state.category !== "all" && manifest.category !== state.category) return false;
    return !query || `${manifest.name || ""} ${manifest.tagline || ""} ${manifest.description || ""} ${manifest.author || ""} ${manifest.category || ""}`.toLowerCase().includes(query);
  });
  grid.replaceChildren();
  if (!plugins.length) {
    grid.append(element("div", "marketplace-empty", state.plugins.length ? "No plugins match these filters." : "No plugins have been published yet."));
    status.textContent = state.plugins.length ? `${formatCount(0)} plugins match` : "The live catalog is empty.";
    return;
  }
  status.textContent = `${formatCount(plugins.length)} ${plugins.length === 1 ? "plugin" : "plugins"} · counts update from the live catalog`;
  for (const plugin of plugins) {
    const manifest = plugin.manifest || {};
    const id = String(manifest.id || "");
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(id)) continue;
    const card = element("article", "marketplace-card");
    const top = element("div", "marketplace-card__top");
    top.append(element("span", "marketplace-card__category", String(manifest.category || "plugin").replace(/^./, (c) => c.toUpperCase())));
    const verified = element("span", "marketplace-card__verified");
    const check = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    check.setAttribute("viewBox", "0 0 16 16");
    check.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "m3 8 3 3 7-7");
    check.append(path);
    verified.append(check, document.createTextNode("Verified"));
    top.append(verified);
    card.append(top);
    card.append(element("h3", "", manifest.name || id));
    card.append(element("p", "marketplace-card__tagline", manifest.tagline || manifest.description || "Cadence plugin"));
    const foot = element("div", "marketplace-card__foot");
    foot.append(element("span", "marketplace-card__downloads", `${formatCount(plugin.downloads)} downloads`));
    const actions = element("div", "marketplace-card__actions");
    const download = element("a", "btn btn--primary", "Download");
    download.href = `/api/marketplace/v1/packages/${encodeURIComponent(id)}`;
    download.setAttribute("download", `${id}.cadence-plugin`);
    actions.append(download);
    const homepage = typeof manifest.homepage === "string" ? safeHttps(manifest.homepage) : "";
    if (homepage) {
      const details = element("a", "btn btn--secondary", "Details");
      details.href = homepage;
      details.target = "_blank";
      details.rel = "noopener noreferrer";
      actions.append(details);
    }
    foot.append(actions);
    card.append(foot);
    grid.append(card);
  }
}

function safeHttps(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : "";
  } catch { return ""; }
}

async function loadCatalog() {
  status.dataset.state = "loading";
  status.textContent = "Loading the live catalog…";
  try {
    const response = await fetch(CATALOG_URL, { cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Catalog returned HTTP ${response.status}`);
    const body = await response.json();
    state.plugins = Array.isArray(body.plugins) ? body.plugins : [];
    const totalDownloads = state.plugins.reduce((sum, plugin) => sum + (Number.isFinite(Number(plugin.downloads)) ? Math.max(0, Math.floor(Number(plugin.downloads))) : 0), 0);
    document.querySelector("#plugin-total").textContent = formatCount(state.plugins.length);
    document.querySelector("#download-total").textContent = formatCount(totalDownloads);
    status.dataset.state = "ready";
    renderPlugins();
  } catch (error) {
    status.dataset.state = "error";
    status.textContent = error instanceof Error ? `${error.message}. Try again in a moment.` : "Marketplace is temporarily unavailable.";
    grid.replaceChildren();
  }
}

search.addEventListener("input", () => { state.query = search.value; renderPlugins(); });
renderCategories();
void loadCatalog();
