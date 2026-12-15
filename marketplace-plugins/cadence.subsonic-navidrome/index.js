// Official Cadence Subsonic / Navidrome / OpenSubsonic Sandboxed Provider Plugin
// Uses Subsonic 1.16.1 salted MD5 token authentication (t + s) — never transmits plaintext passwords in URLs.

function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const len = bytes.length;
  const wordCount = (((len + 8) >>> 6) + 1) * 16;
  const words = new Uint32Array(wordCount);
  for (let i = 0; i < len; i++) {
    words[i >>> 2] |= bytes[i] << ((i & 3) * 8);
  }
  words[len >>> 2] |= 0x80 << ((len & 3) * 8);
  words[wordCount - 2] = (len << 3) >>> 0;
  words[wordCount - 1] = (len >>> 29) >>> 0;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];

  for (let i = 0; i < wordCount; i += 16) {
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let j = 0; j < 64; j++) {
      let f;
      let g;
      if (j < 16) {
        f = (B & C) | (~B & D);
        g = j;
      } else if (j < 32) {
        f = (D & B) | (~D & C);
        g = (5 * j + 1) & 15;
      } else if (j < 48) {
        f = B ^ C ^ D;
        g = (3 * j + 5) & 15;
      } else {
        f = C ^ (B | ~D);
        g = (7 * j) & 15;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + f + K[j] + words[i + g]) >>> 0;
      const rot = ((sum << S[j]) | (sum >>> (32 - S[j]))) >>> 0;
      B = (B + rot) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = [a0, b0, c0, d0];
  let hex = "";
  for (let i = 0; i < 4; i++) {
    const w = out[i];
    for (let b = 0; b < 4; b++) {
      hex += ((w >>> (b * 8)) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return hex;
}

function randomSaltHex() {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    out += buf[i].toString(16).padStart(2, "0");
  }
  return out;
}

function validateServerUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error("Invalid Subsonic/Navidrome Server URL. Use http:// or https://.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Subsonic/Navidrome Server URL must start with http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Remove embedded credentials from Server URL; use Username and Password fields.");
  }
  return trimmed;
}

function buildUrl(baseUrl, endpoint, params) {
  const clean = validateServerUrl(baseUrl);
  const q = new URLSearchParams(params);
  return `${clean}/rest/${endpoint}?${q.toString()}`;
}

function authParams(settings) {
  const salt = randomSaltHex();
  const password = String(settings.password || "");
  const token = md5Hex(password + salt);
  return {
    u: String(settings.username || "").trim(),
    t: token,
    s: salt,
    v: "1.16.1",
    c: "Cadence",
    f: "json",
  };
}

function parseSongCount(settings) {
  const n = Math.floor(Number(settings.songCount));
  if (!Number.isFinite(n) || n <= 0) return 40;
  return Math.max(20, Math.min(100, n));
}

function parseMaxBitRate(settings) {
  const n = Math.floor(Number(settings.maxBitRate));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(32, Math.min(1411, n));
}

function parseTranscodeFormat(settings) {
  const fmt = String(settings.transcodeFormat || "raw").trim().toLowerCase();
  if (fmt === "opus" || fmt === "mp3") return fmt;
  return "raw";
}

const songMetaCache = new Map();
function rememberSongMeta(song) {
  if (!song || song.id == null) return;
  const key = String(song.id);
  const mime = typeof song.contentType === "string" && song.contentType.startsWith("audio/")
    ? song.contentType.trim()
    : "";
  const rawKbps = Number(song.bitRate);
  const kbps = Number.isFinite(rawKbps) && rawKbps > 0 ? Math.min(9999, Math.round(rawKbps)) : 0;
  const suffix = typeof song.suffix === "string" ? song.suffix.trim().toUpperCase().slice(0, 8) : "";
  if (songMetaCache.size >= 400) {
    const oldest = songMetaCache.keys().next().value;
    if (oldest !== undefined) songMetaCache.delete(oldest);
  }
  songMetaCache.set(key, { mimeType: mime, kbps, suffix });
}

function normalizeArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") return [raw];
  return [];
}

function mapSongToTrack(s, baseUrl, settings) {
  rememberSongMeta(s);
  return {
    id: `plugin:cadence.subsonic-navidrome:${s.id}`,
    title: String(s.title || "Untitled"),
    artist: String(s.artist || "Unknown Artist"),
    album: String(s.album || ""),
    durationMs: Math.max(0, Math.round(Number(s.duration || 0) * 1000)),
    artworkUrl: s.coverArt
      ? buildUrl(baseUrl, "getCoverArt.view", { ...authParams(settings), id: String(s.coverArt), size: "300" })
      : "",
    provider: "plugin",
    sourceId: `cadence.subsonic-navidrome:${s.id}`,
    externalUrl: baseUrl,
  };
}

async function fetchSubsonicJson(baseUrl, endpoint, params) {
  const url = buildUrl(baseUrl, endpoint, params);
  const res = await cadence.http.fetch({ url, method: "GET" });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Subsonic server HTTP ${res.status}`);
  }
  const parsed = JSON.parse(res.body);
  const root = parsed["subsonic-response"] || {};
  if (root.status !== "ok") {
    throw new Error(root.error?.message || "Subsonic API error");
  }
  return root;
}

cadence.registerProvider({
  async testConnection(settings) {
    const rawUrl = String(settings.serverUrl || "").trim();
    if (!rawUrl) {
      return { ok: false, detail: "Enter a Server URL first (e.g. http://127.0.0.1:4533)." };
    }
    if (!String(settings.username || "").trim()) {
      return { ok: false, detail: "Enter your Navidrome / Subsonic username." };
    }
    const baseUrl = validateServerUrl(rawUrl);
    const t0 = Date.now();
    const url = buildUrl(baseUrl, "ping.view", authParams(settings));
    const res = await cadence.http.fetch({ url, method: "GET" });
    const latencyMs = Math.max(1, Date.now() - t0);
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, detail: `Server returned HTTP ${res.status} (${latencyMs} ms).` };
    }
    const parsed = JSON.parse(res.body);
    const root = parsed["subsonic-response"] || {};
    if (root.status !== "ok") {
      return { ok: false, detail: root.error?.message || "Authentication failed." };
    }
    const serverType = root.type || "Subsonic";
    const ver = root.serverVersion || root.version || "1.16.1";
    const fmt = parseTranscodeFormat(settings);
    const br = parseMaxBitRate(settings);
    const streamNote = fmt === "raw" && br === 0 ? "Direct" : `${fmt.toUpperCase()}${br ? ` ${br}k` : ""}`;
    return { ok: true, detail: `Connected to ${serverType} ${ver} · ${latencyMs} ms · ${streamNote}` };
  },

  async search(query, settings) {
    const rawUrl = String(settings.serverUrl || "").trim();
    if (!rawUrl || !settings.username) {
      return [];
    }
    const baseUrl = validateServerUrl(rawUrl);
    const limit = parseSongCount(settings);
    const trimmed = String(query || "").trim();

    // Support starred: prefix (lists starred tracks, optionally filtered by term)
    if (/^starred:/i.test(trimmed)) {
      const needle = trimmed.slice(8).trim().toLowerCase();
      const root = await fetchSubsonicJson(baseUrl, "getStarred2.view", authParams(settings));
      let songs = normalizeArray(root.starred2?.song).filter((s) => s && s.id != null);
      if (needle) {
        songs = songs.filter((s) =>
          `${s.title || ""} ${s.artist || ""} ${s.album || ""}`.toLowerCase().includes(needle),
        );
      }
      return songs.slice(0, limit).map((s) => mapSongToTrack(s, baseUrl, settings));
    }

    // Support album: prefix (finds matching albums and returns their tracks in album order)
    if (/^album:/i.test(trimmed)) {
      const albumQuery = trimmed.slice(6).trim();
      const root = await fetchSubsonicJson(baseUrl, "search3.view", {
        ...authParams(settings),
        query: albumQuery,
        songCount: "0",
        albumCount: "6",
        artistCount: "0",
      });
      const albums = normalizeArray(root.searchResult3?.album).filter((a) => a && a.id != null);
      const tracks = [];
      for (const alb of albums) {
        if (tracks.length >= limit) break;
        try {
          const albRoot = await fetchSubsonicJson(baseUrl, "getAlbum.view", {
            ...authParams(settings),
            id: String(alb.id),
          });
          const albSongs = normalizeArray(albRoot.album?.song).filter((s) => s && s.id != null);
          for (const s of albSongs) {
            tracks.push(mapSongToTrack(s, baseUrl, settings));
            if (tracks.length >= limit) break;
          }
        } catch (_) {}
      }
      return tracks;
    }

    const root = await fetchSubsonicJson(baseUrl, "search3.view", {
      ...authParams(settings),
      query: trimmed,
      songCount: String(limit),
      albumCount: "0",
      artistCount: "0",
    });
    const songs = normalizeArray(root.searchResult3?.song).filter((s) => s && s.id != null);
    return songs.slice(0, limit).map((s) => mapSongToTrack(s, baseUrl, settings));
  },

  async resolveStream(track, settings) {
    const rawUrl = String(settings.serverUrl || "").trim();
    const rawId = String(track.sourceId || "").replace(/^cadence\.subsonic-navidrome:/, "");
    if (!rawUrl || !rawId) {
      throw new Error("Configure your Subsonic/Navidrome Server URL in Plugins settings.");
    }
    const baseUrl = validateServerUrl(rawUrl);
    let meta = songMetaCache.get(rawId);
    if (!meta) {
      try {
        const root = await fetchSubsonicJson(baseUrl, "getSong.view", { ...authParams(settings), id: rawId });
        const song = root.song;
        if (song && song.id != null) {
          rememberSongMeta(song);
          meta = songMetaCache.get(rawId);
        }
      } catch (_) {}
    }

    const fmt = parseTranscodeFormat(settings);
    const maxBr = parseMaxBitRate(settings);
    const streamParams = {
      ...authParams(settings),
      id: rawId,
    };
    if (fmt !== "raw") {
      streamParams.format = fmt;
    }
    if (maxBr > 0) {
      streamParams.maxBitRate = String(maxBr);
    }

    const url = buildUrl(baseUrl, "stream.view", streamParams);
    let mimeType = meta?.mimeType || "audio/mpeg";
    let bitrate = meta?.kbps ? meta.kbps * 1000 : 320000;
    let tag = meta?.suffix && meta?.kbps
      ? `${meta.suffix} ${meta.kbps}k`
      : meta?.suffix || (meta?.kbps ? `${meta.kbps}k` : "Direct");

    if (fmt === "opus") {
      mimeType = "audio/ogg";
      bitrate = (maxBr || 160) * 1000;
      tag = `OPUS ${maxBr || 160}k`;
    } else if (fmt === "mp3") {
      mimeType = "audio/mpeg";
      bitrate = (maxBr || 320) * 1000;
      tag = `MP3 ${maxBr || 320}k`;
    } else if (maxBr > 0) {
      bitrate = maxBr * 1000;
      tag = `${meta?.suffix || "Stream"} ≤${maxBr}k`;
    }

    return {
      url,
      mimeType,
      bitrate,
      qualityLabel: `Navidrome · ${tag}`,
    };
  },
});
