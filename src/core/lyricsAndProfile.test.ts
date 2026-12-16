import assert from "node:assert/strict";
import test from "node:test";
import {
  findActiveLyricIndex,
  LYRIC_LEAD_SEC,
  LYRIC_OFFSET_MAX_SEC,
  parseSyncedLyrics,
} from "../utils/format.ts";
import {
  DEFAULT_USER_PROFILE_CLEAN as DEFAULT_USER_PROFILE,
  getProfileInitials,
  isSafeProfileHttpsUrl,
  sanitizeUserProfile,
} from "../utils/profile.ts";
import { isSafeProfileImageUrl } from "../utils/profileImage.ts";

test("parseSyncedLyrics honors [offset:+/-ms] and colon centiseconds [mm:ss:xx]", () => {
  const lrc = [
    "[ar:BTS]",
    "[ti:SWIM]",
    "[offset:+500]",
    "[00:10:50] First line with colon centiseconds",
    "[00:15.25] <00:15.25>Second <00:15.75>line",
  ].join("\n");
  const lines = parseSyncedLyrics(lrc);
  assert.equal(lines.length, 2);
  // 10.50s - 0.50s offset = 10.00s
  assert.ok(Math.abs(lines[0].timeSec - 10.0) < 0.001, `expected 10.0, got ${lines[0].timeSec}`);
  // 15.25s - 0.50s offset = 14.75s
  assert.ok(Math.abs(lines[1].timeSec - 14.75) < 0.001, `expected 14.75, got ${lines[1].timeSec}`);
  assert.equal(lines[1].words?.length, 2);
  assert.ok(Math.abs((lines[1].words?.[0].startSec ?? 0) - 14.75) < 0.001);
  assert.ok(Math.abs((lines[1].words?.[1].startSec ?? 0) - 15.25) < 0.001);
});

test("findActiveLyricIndex uses LYRIC_LEAD_SEC and supports ±30s offset window", () => {
  assert.equal(LYRIC_OFFSET_MAX_SEC, 30);
  const lines = parseSyncedLyrics("[00:10.00] Alpha\n[00:20.00] Beta\n[00:35.00] Gamma");
  assert.equal(findActiveLyricIndex(lines, 10 - LYRIC_LEAD_SEC + 0.01, 0), 0);
  assert.equal(findActiveLyricIndex(lines, 20, 15), 2);
  assert.equal(findActiveLyricIndex(lines, 25, -20), -1);
});

test("getProfileInitials handles ASCII, multi-word, CJK, and emoji grapheme clusters", () => {
  assert.equal(getProfileInitials("Julio Vance", "julio"), "JV");
  assert.equal(getProfileInitials("Cadence", "cadence"), "CA");
  assert.equal(getProfileInitials("", "bts_army"), "BA");
  assert.equal(getProfileInitials("🎧 Studio", "u"), "🎧S");
  assert.equal(getProfileInitials("김태형", "v"), "김태");
});

test("sanitizeUserProfile and image URL validators strip unsafe schemes and enforce caps", () => {
  assert.equal(isSafeProfileHttpsUrl("https://cadence.app/me"), true);
  assert.equal(isSafeProfileHttpsUrl("http://insecure.example"), false);
  assert.equal(isSafeProfileHttpsUrl("javascript:alert(1)"), false);

  assert.equal(isSafeProfileImageUrl("data:image/webp;base64,UklGRh4AAABXRUJQ"), true);
  assert.equal(isSafeProfileImageUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), false);
  assert.equal(isSafeProfileImageUrl("javascript:alert(1)"), false);

  const cleaned = sanitizeUserProfile({
    ...DEFAULT_USER_PROFILE,
    displayName: "  Studio\x00\nHost  ",
    avatarMode: "image",
    avatarImage: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    bannerImage: "http://example.com/banner.png",
    bannerFocalY: 180,
    profileAccent: "red",
    favoriteGenres: ["A", "B", "C", "D", "E", "F", "G"],
    badges: ["1", "2", "3", "4", "5"],
    socialLinks: [
      { label: "Site", url: "https://cadence.app" },
      { label: "Bad", url: "javascript:alert(1)" },
    ],
  });
  assert.equal(cleaned.displayName, "StudioHost");
  assert.equal(cleaned.avatarImage, "");
  assert.equal(cleaned.bannerImage, "");
  assert.equal(cleaned.bannerFocalY, 100);
  assert.equal(cleaned.profileAccent, "");
  assert.equal(cleaned.favoriteGenres.length, 6);
  assert.equal(cleaned.badges.length, 4);
  assert.equal(cleaned.socialLinks.length, 1);
  assert.equal(cleaned.socialLinks[0].url, "https://cadence.app");
});
