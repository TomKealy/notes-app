import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

// OWASP-aligned scrypt parameters (32 MiB memory cost, ~50–100ms per hash)
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

export const SESSION_COOKIE = 'notes_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Compact deny-list of trivially breached passwords
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'qwerty123', 'qwertyuiop', 'letmein1', 'welcome1', 'admin123', 'iloveyou',
  'changeme', 'trustno1', 'abc12345', 'monkey123', 'dragon123', 'football',
  'baseball', 'sunshine', 'princess', 'leafnotes', 'notes123', 'passw0rd',
]);

export function normalizeEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function validatePassword(raw, { email = '', name = '' } = {}) {
  const password = String(raw ?? '');
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 128) return 'Password must be 128 characters or fewer.';

  const lower = password.toLowerCase().trim();
  if (COMMON_PASSWORDS.has(lower)) {
    return 'That password is too common. Please choose a more unique passphrase.';
  }

  // Allow long passphrases (>= 12 chars) without rigid character-class rules;
  // for 8–11 chars require at least a letter and a number or symbol.
  if (password.length < 12) {
    const hasLetter = /[a-zA-Z]/.test(password);
    const hasNumOrSym = /[^a-zA-Z]/.test(password);
    if (!hasLetter || !hasNumOrSym) {
      return 'Use at least 12 characters, or 8+ characters with a mix of letters and numbers/symbols.';
    }
  }

  const emailLocal = String(email).split('@')[0]?.toLowerCase();
  if (emailLocal && emailLocal.length >= 4 && lower.includes(emailLocal)) {
    return 'Password cannot contain your email address.';
  }
  const cleanName = String(name).trim().toLowerCase();
  if (cleanName && cleanName.length >= 4 && lower === cleanName) {
    return 'Password cannot be the same as your name.';
  }

  return null;
}

export async function hashPassword(password, context = {}) {
  const err = validatePassword(password, context);
  if (err) throw new Error(err);
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_PARAMS.maxmem,
  });
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nStr, rStr, pStr, saltB64, hashB64] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  if (N < 16384 || N > 131072 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  if (!salt.length || !expected.length) return false;
  const derived = Buffer.from(await scryptAsync(password, salt, expected.length, {
    N, r, p, maxmem: 128 * 1024 * 1024,
  }));
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function sessionCookie(token, { secure = false, maxAgeSec = Math.floor(SESSION_TTL_MS / 1000) } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookie({ secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20 } = {}) {
  const hits = new Map();

  function sweep(now) {
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }

  return {
    check(key) {
      const now = Date.now();
      if (hits.size > 5000) sweep(now);
      let entry = hits.get(key);
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count++;
      const allowed = entry.count <= max;
      return {
        allowed,
        remaining: Math.max(0, max - entry.count),
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    },
    reset(key) {
      hits.delete(key);
    },
  };
}

// Tracks consecutive failed login attempts per account with temporary lockout.
export function createAccountLockout({ maxFailures = 5, lockMs = 5 * 60 * 1000 } = {}) {
  const state = new Map();

  return {
    isLocked(key) {
      const entry = state.get(key);
      if (!entry) return { locked: false, retryAfterSec: 0 };
      const now = Date.now();
      if (entry.lockedUntil && now < entry.lockedUntil) {
        return { locked: true, retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)) };
      }
      if (entry.lockedUntil && now >= entry.lockedUntil) {
        state.delete(key);
      }
      return { locked: false, retryAfterSec: 0 };
    },
    recordFailure(key) {
      if (state.size > 10_000) state.clear();
      const entry = state.get(key) ?? { failures: 0, lockedUntil: 0 };
      entry.failures++;
      if (entry.failures >= maxFailures) {
        entry.lockedUntil = Date.now() + lockMs;
        entry.failures = 0;
      }
      state.set(key, entry);
    },
    recordSuccess(key) {
      state.delete(key);
    },
  };
}

export function summarizeUserAgent(ua) {
  const s = String(ua ?? '');
  if (!s) return 'Unknown device';
  const os = /iPhone|iPad/.test(s) ? 'iOS'
    : /Android/.test(s) ? 'Android'
    : /Mac OS X/.test(s) ? 'macOS'
    : /Windows/.test(s) ? 'Windows'
    : /Linux/.test(s) ? 'Linux'
    : 'Unknown OS';
  const browser = /Edg\//.test(s) ? 'Edge'
    : /Chrome\//.test(s) && !/Chromium/.test(s) ? 'Chrome'
    : /Firefox\//.test(s) ? 'Firefox'
    : /Safari\//.test(s) ? 'Safari'
    : 'Browser';
  return `${browser} on ${os}`;
}
