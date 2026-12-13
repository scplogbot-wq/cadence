// Shared client-side input sanitization & validation helpers (defense-in-depth with Rust backend checks).

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const HEADER_NEWLINE_RE = /[\r\n\u0000]/g;

const WEAK_PASSWORDS = new Set([
  "1234567890",
  "0123456789",
  "password123",
  "password1234",
  "qwertyuiop",
  "abcdefghij",
  "cadence1234",
]);

export function sanitizeSingleLine(raw: string, maxLen = 200): string {
  return raw.replace(CONTROL_CHARS_RE, " ").trim().slice(0, maxLen);
}

export function sanitizeHeaderToken(raw: string, maxLen = 4096): string {
  return raw.replace(HEADER_NEWLINE_RE, "").trim().slice(0, maxLen);
}

export function sanitizeHandle(raw: string, maxLen = 100): string {
  return raw.replace(CONTROL_CHARS_RE, "").trim().slice(0, maxLen);
}

export function sanitizeExternalUrl(
  raw: string,
  opts?: { allowHttpLocal?: boolean; allowHttp?: boolean; maxLen?: number },
): string | null {
  const maxLen = opts?.maxLen ?? 2048;
  const trimmed = raw.replace(HEADER_NEWLINE_RE, "").trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === "https:") return parsed.toString();
    if (proto === "http:") {
      if (opts?.allowHttp) return parsed.toString();
      if (opts?.allowHttpLocal) {
        const host = parsed.hostname.toLowerCase();
        if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
          return parsed.toString();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeSafeImageUrl(raw: string): string {
  const checked = sanitizeExternalUrl(raw, { allowHttp: false, maxLen: 2048 });
  return checked ?? "";
}

export function validateNewPasswordStrength(username: string, password: string): string | null {
  if (password.length < 10) {
    return "Password must be at least 10 characters long.";
  }
  if (password.length > 128) {
    return "Password must be 128 characters or fewer.";
  }
  const lower = password.trim().toLowerCase();
  const userNorm = username.trim().toLowerCase();
  if (userNorm && lower === userNorm) {
    return "Password cannot match your username.";
  }
  if (password.length > 0 && [...password].every((c) => c === password[0])) {
    return "Password cannot be a single repeated character.";
  }
  if (WEAK_PASSWORDS.has(lower)) {
    return "Choose a stronger password (avoid common sequences).";
  }
  return null;
}
