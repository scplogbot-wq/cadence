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

function buildUrl(baseUrl, endpoint, params) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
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

cadence.registerProvider({
  async search(query, settings) {
    const baseUrl = String(settings.serverUrl || "").trim();
    if (!baseUrl || !settings.username) {
      return [];
    }
    const url = buildUrl(baseUrl, "search3.view", {
      ...authParams(settings),
      query: String(query || "").trim(),
      songCount: "20",
      albumCount: "0",
      artistCount: "0",
    });
    const res = await cadence.http.fetch({ url, method: "GET" });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Subsonic server HTTP ${res.status}`);
    }
    const parsed = JSON.parse(res.body);
    const root = parsed["subsonic-response"] || {};
    if (root.status !== "ok") {
      throw new Error(root.error?.message || "Subsonic API error");
    }
    const songs = root.searchResult3?.song || [];
    return songs.map((s) => ({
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
    }));
  },

  async resolveStream(track, settings) {
    const baseUrl = String(settings.serverUrl || "").trim();
    const rawId = String(track.sourceId || "").replace(/^cadence\.subsonic-navidrome:/, "");
    if (!baseUrl || !rawId) {
      throw new Error("Configure your Subsonic/Navidrome Server URL in Plugins settings.");
    }
    const url = buildUrl(baseUrl, "stream.view", {
      ...authParams(settings),
      id: rawId,
    });
    return {
      url,
      mimeType: "audio/mpeg",
      bitrate: 320000,
      qualityLabel: "Navidrome · Direct",
    };
  },
});
