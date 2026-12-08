// Interactive Cadence 1.2 app-frame console (track selection, 1:1 pointer-captured EQ sliders, presets, SHA-256 copy)
const TRACKS = [
  { art: "DP", title: "Get Lucky", sub: "Daft Punk · YouTube Music · 256k Opus", dur: "04:08", lyric: "LRCLIB · 01:14" },
  { art: "TW", title: "Blinding Lights", sub: "The Weeknd · YouTube Music · 256k Opus", dur: "03:20", lyric: "LRCLIB · 00:52" },
  { art: "M8", title: "Midnight City", sub: "M83 · SoundCloud · HLS proxy", dur: "04:03", lyric: "LRCLIB · 01:08" },
  { art: "CP", title: "Yellow", sub: "Coldplay · YouTube Music · 256k Opus", dur: "04:26", lyric: "LRCLIB · 01:21" },
  { art: "HM", title: "Resonance", sub: "HOME · Audius · 320k HTTP 206", dur: "03:32", lyric: "Instrumental" },
  { art: "HZ", title: "Time", sub: "Hans Zimmer · YouTube Music · 256k Opus", dur: "04:35", lyric: "Instrumental" },
  { art: "DP", title: "Instant Crush", sub: "Daft Punk · SoundCloud · HLS proxy", dur: "05:37", lyric: "LRCLIB · 01:44" },
  { art: "AR", title: "Kesariya", sub: "Arijit Singh · JioSaavn · 320k AAC", dur: "04:28", lyric: "LRCLIB · 01:10" },
  { art: "TW", title: "Starboy", sub: "The Weeknd · YouTube Music · 256k Opus", dur: "03:50", lyric: "LRCLIB · 00:48" },
  { art: "CP", title: "Clocks", sub: "Coldplay · YouTube Music · 256k Opus", dur: "05:07", lyric: "LRCLIB · 01:36" },
];

const EQ_PRESETS = {
  "Studio Warm": [2.5, 2.0, 1.0, 0.5, 0.0, -0.5, 0.5, 1.5, 2.0, 1.5],
  "Deep Bass": [5.5, 4.5, 3.0, 1.2, 0.0, -0.5, 0.5, 1.5, 2.0, 2.0],
  "Vocal Air": [-1.5, -1.0, -0.5, 0.5, 2.0, 3.5, 3.5, 2.5, 1.5, 1.0],
  "Flat": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
};

function formatDb(db) {
  const rounded = Math.round(db * 2) / 2;
  if (rounded > 0) return `+${rounded.toFixed(1)}`;
  return rounded.toFixed(1);
}

function setBandVisual(bandEl, db) {
  const clamped = Math.max(-12, Math.min(12, db));
  const pct = ((clamped + 12) / 24) * 100;
  bandEl.dataset.db = clamped.toFixed(1);
  bandEl.style.setProperty("--pct", `${pct.toFixed(1)}%`);
  const out = bandEl.querySelector(".cad-band__db");
  const rail = bandEl.querySelector(".cad-band__rail");
  if (out) out.textContent = formatDb(clamped);
  if (rail) rail.setAttribute("aria-valuenow", clamped.toFixed(1));
}

function rubberband(overshoot, dim = 48, c = 0.55) {
  return (overshoot * dim * c) / (dim + c * Math.abs(overshoot));
}

function initDemoConsole() {
  const demo = document.getElementById("cadence-demo");
  if (!demo) return;

  const artEl = document.getElementById("demo-art");
  const titleEl = document.getElementById("demo-title");
  const subEl = document.getElementById("demo-sub");
  const durEl = document.getElementById("demo-dur");
  const lyricEl = document.getElementById("demo-lyric");

  const trackBtns = [...demo.querySelectorAll(".cad-track-btn")];
  trackBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.track);
      const t = TRACKS[idx];
      if (!t) return;
      trackBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle("is-selected", active);
        b.setAttribute("aria-selected", String(active));
      });
      if (artEl) artEl.textContent = t.art;
      if (titleEl) titleEl.textContent = t.title;
      if (subEl) subEl.textContent = t.sub;
      if (durEl) durEl.textContent = t.dur;
      if (lyricEl) lyricEl.textContent = t.lyric;
    });
  });

  const worldBtns = [...demo.querySelectorAll(".cad-dot")];
  worldBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      demo.dataset.theme = btn.dataset.world || "ember";
      worldBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
      });
    });
  });

  const bands = [...demo.querySelectorAll(".cad-band")];
  const presetBtns = [...demo.querySelectorAll(".cad-preset")];

  const applyPreset = (name) => {
    const vals = EQ_PRESETS[name];
    if (!vals) return;
    bands.forEach((b, i) => setBandVisual(b, vals[i] ?? 0));
    presetBtns.forEach((p) => {
      const on = p.dataset.preset === name;
      p.classList.toggle("is-on", on);
      p.setAttribute("aria-pressed", String(on));
    });
  };

  applyPreset("Studio Warm");

  presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  bands.forEach((band) => {
    const rail = band.querySelector(".cad-band__rail");
    if (!rail) return;

    const updateFromClientY = (clientY, allowRubber = false) => {
      const rect = rail.getBoundingClientRect();
      let rel = (rect.bottom - clientY) / Math.max(rect.height, 1);
      if (allowRubber && (rel < 0 || rel > 1)) {
        const over = rel < 0 ? rel * rect.height : (rel - 1) * rect.height;
        const damped = rubberband(over, rect.height);
        rel = rel < 0 ? damped / rect.height : 1 + damped / rect.height;
      }
      const clampedRel = Math.max(0, Math.min(1, rel));
      const db = clampedRel * 24 - 12;
      setBandVisual(band, db);
      presetBtns.forEach((p) => {
        p.classList.remove("is-on");
        p.setAttribute("aria-pressed", "false");
      });
    };

    rail.addEventListener("pointerdown", (e) => {
      rail.setPointerCapture(e.pointerId);
      band.classList.add("is-dragging");
      updateFromClientY(e.clientY, true);
    });
    rail.addEventListener("pointermove", (e) => {
      if (!band.classList.contains("is-dragging")) return;
      updateFromClientY(e.clientY, true);
    });
    const endDrag = (e) => {
      if (!band.classList.contains("is-dragging")) return;
      band.classList.remove("is-dragging");
      updateFromClientY(e.clientY, false);
    };
    rail.addEventListener("pointerup", endDrag);
    rail.addEventListener("pointercancel", endDrag);

    rail.addEventListener("keydown", (e) => {
      const cur = parseFloat(band.dataset.db || "0");
      let next = cur;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") next = cur + 1;
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next = cur - 1;
      else if (e.key === "Home") next = -12;
      else if (e.key === "End") next = 12;
      else return;
      e.preventDefault();
      setBandVisual(band, next);
      presetBtns.forEach((p) => {
        p.classList.remove("is-on");
        p.setAttribute("aria-pressed", "false");
      });
    });
  });
}

function initShaCopy() {
  const btn = document.getElementById("copy-sha-btn");
  const code = document.getElementById("installer-sha");
  const status = document.getElementById("copy-sha-status");
  if (!btn || !code || !status) return;
  let timer = 0;
  btn.addEventListener("click", async () => {
    const hash = code.textContent.trim();
    try {
      await navigator.clipboard.writeText(hash);
      status.textContent = "SHA-256 checksum copied to clipboard.";
    } catch {
      status.textContent = "Select the checksum above and press Ctrl+C.";
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      status.textContent = "";
    }, 3500);
  });
}

initDemoConsole();
initShaCopy();
