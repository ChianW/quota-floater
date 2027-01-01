'use strict';

// Resolve www.kimi.com kimi-auth without printing it.
// Order: secrets.json (auto-refreshed via kimi-refresh) → env → local cookie stores → (ignored) kimi-code JWT.
// The kimi.com web app keeps a 15-minute access token plus a 90-day rotating refresh token in
// localStorage; `kimi-auth` in secrets.json is that access token, `kimi-refresh` the refresh token.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BROWSER_USER_AGENT } = require('./vendor/tm-shared/browserUserAgent');

const ROOT = __dirname;
const SECRETS_PATH = path.join(ROOT, 'secrets.json');
const REFRESH_LOCK_PATH = `${SECRETS_PATH}.refresh-lock`;
const PY_HELPER = path.join(ROOT, 'kimi-web-auth.py');
const SECRET_KEYS = ['kimi-auth', 'kimiAuth', 'KIMI_AUTH_TOKEN', 'kimiAuthToken'];
const REFRESH_KEYS = ['kimi-refresh', 'kimiRefresh'];
const ENV_NAMES = ['KIMI_AUTH_TOKEN', 'KIMI_MANUAL_COOKIE'];
const KIMI_REFRESH_URL = 'https://auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken';
const REFRESH_MARGIN_MS = 120_000;   // refresh when the access token dies within 2 min
const REFRESH_MAX_LOCK_MS = 60_000;  // a lock older than this belonged to a dead process

function stripWrapQuotes(value) {
  let raw = typeof value === 'string' ? value : '';
  raw = raw.replace(/^\uFEFF/, '').trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  return raw;
}

function cleanSecret(value) {
  return stripWrapQuotes(value);
}

function normalizeKimiAuth(value) {
  let raw = stripWrapQuotes(value);
  if (!raw) return '';
  raw = raw.replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim();
  raw = raw.replace(/\s+/g, '');
  if (/^kimi-auth=?$/i.test(raw)) return '';
  const cookieMatch = raw.match(/^(?:.*;)?kimi-auth[:=]([^;'"]+)/i);
  if (cookieMatch) raw = stripWrapQuotes(cookieMatch[1]);
  else if (/^(?:cookie:|curl)/i.test(raw) || raw.includes(';')) return '';
  if (/^kimi-auth=?$/i.test(raw)) return '';
  return raw;
}

function inspectKimiAuthPaste(value) {
  const original = typeof value === 'string' ? value : '';
  const trimmed = stripWrapQuotes(original);
  if (!trimmed) return { token: '', error: 'empty paste' };
  if (/^kimi-auth=?$/i.test(trimmed.replace(/['"]/g, '').trim())) {
    return { token: '', error: 'pasted cookie name, need Value' };
  }
  const token = normalizeKimiAuth(original);
  if (!token) return { token: '', error: 'token format invalid' };
  if (token.length < 16) return { token: '', error: 'token too short' };
  return { token, error: '' };
}

function decodeKimiJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return null;
  try {
    const mid = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - mid.length % 4) % 4);
    return JSON.parse(Buffer.from(mid + pad, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function decodeKimiJwtFlags(token) {
  const payload = decodeKimiJwtPayload(token);
  if (!payload) return { iss: false, app_id: false, exp: null, typ: null };
  return {
    iss: Boolean(payload.iss),
    app_id: payload.app_id !== undefined && payload.app_id !== '',
    exp: Number.isFinite(Number(payload.exp))
      ? new Date(Number(payload.exp) * 1000).toISOString().slice(0, 10)
      : null,
    typ: payload.typ ? String(payload.typ) : null
  };
}

function isKimiWebSession(token, opts = {}) {
  const raw = normalizeKimiAuth(token);
  if (!raw || raw.length < 16) return false;
  const parts = raw.split('.');
  if (parts.length !== 3) return true;
  const payload = decodeKimiJwtPayload(raw);
  if (!payload) return false;
  const scope = String(payload.scope || payload.scp || '').trim();
  if (scope === 'kimi-code' || /^kimi-code(\s|$)/.test(scope)) return false;
  if (!opts.allowExpired) {
    const exp = Number(payload.exp);
    if (Number.isFinite(exp) && exp > 0 && Date.now() / 1000 >= exp) return false;
  }
  return true;
}

function isKimiRefreshToken(value) {
  const raw = normalizeKimiAuth(value);
  if (!raw || raw.length < 16 || raw.split('.').length !== 3) return false;
  return decodeKimiJwtPayload(raw)?.typ === 'refresh';
}

function expiresInMs(token) {
  const exp = Number(decodeKimiJwtPayload(token)?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 - Date.now() : null;
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file);
    const text = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
      ? raw.subarray(3).toString('utf8')
      : raw.toString('utf8');
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function fromEnvProcess() {
  for (const name of ENV_NAMES) {
    const token = normalizeKimiAuth(process.env[name]);
    if (isKimiWebSession(token)) return { token, source: `env:${name}` };
  }
  return null;
}

function fromUserEnv() {
  if (process.platform !== 'win32') return null;
  for (const name of ENV_NAMES) {
    if (!/^[A-Z0-9_]+$/i.test(name)) continue;
    const r = spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      `[Environment]::GetEnvironmentVariable('${name}','User')`
    ], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const token = normalizeKimiAuth(r.stdout || '');
    if (isKimiWebSession(token)) return { token, source: `user-env:${name}` };
  }
  return null;
}

function fromSecretsFile() {
  const doc = readJson(SECRETS_PATH);
  if (!doc || typeof doc !== 'object') return null;
  for (const key of SECRET_KEYS) {
    const token = normalizeKimiAuth(doc[key]);
    if (isKimiWebSession(token, { allowExpired: true })) return { token, source: 'secrets.json' };
  }
  return null;
}

function fromSecretsRefresh() {
  const doc = readJson(SECRETS_PATH);
  if (!doc || typeof doc !== 'object') return '';
  for (const key of REFRESH_KEYS) {
    const token = normalizeKimiAuth(doc[key]);
    if (isKimiRefreshToken(token)) return token;
  }
  return '';
}

function fromCookieStores() {
  const r = spawnSync('python', [PY_HELPER], {
    encoding: 'utf8',
    timeout: 12_000,
    windowsHide: true,
    cwd: ROOT
  });
  if (r.status !== 0) return null;
  const line = String(r.stdout || '').trim().split(/\r?\n/).pop();
  if (!line) return null;
  let doc;
  try {
    doc = JSON.parse(line);
  } catch (_) {
    return null;
  }
  const token = normalizeKimiAuth(doc && doc.token);
  if (doc && doc.ok && isKimiWebSession(token)) {
    return { token, source: `store:${doc.source || 'cookie'}` };
  }
  return null;
}

function resolveKimiWebAuth() {
  // secrets.json first: User env KIMI_AUTH_TOKEN is often a stale kimi-code JWT.
  return fromSecretsFile() || fromEnvProcess() || fromCookieStores() || null;
}

// ── refresh: exchange kimi-refresh for a new 15-minute access token ──────
// Request shape mirrors the kimi.com web client (connect RPC on auth.kimi.com);
// the x-msh-* headers come from the refresh token's own claims. Never log tokens.

function kimiRefreshHeaders(refreshToken) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'connect-protocol-version': '1',
    Origin: 'https://www.kimi.com',
    Referer: 'https://www.kimi.com/',
    'x-msh-platform': 'web',
    'x-language': 'zh-CN',
    'User-Agent': BROWSER_USER_AGENT
  };
  if (timezone) headers['r-timezone'] = timezone;
  const payload = decodeKimiJwtPayload(refreshToken) || {};
  if (payload.device_id) headers['x-msh-device-id'] = String(payload.device_id);
  if (payload.ssid) headers['x-msh-session-id'] = String(payload.ssid);
  if (payload.sub) headers['x-traffic-id'] = String(payload.sub);
  return headers;
}

async function refreshKimiWebAuth(refreshToken) {
  if (!isKimiRefreshToken(refreshToken)) return { accessToken: '', refreshToken: '', error: 'not-a-refresh-token' };
  try {
    const res = await fetch(KIMI_REFRESH_URL, {
      method: 'POST',
      headers: kimiRefreshHeaders(refreshToken),
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) return { accessToken: '', refreshToken: '', error: `http ${res.status}` };
    const body = await res.json();
    const accessToken = normalizeKimiAuth(body.accessToken || body.access_token);
    const rotated = normalizeKimiAuth(body.refreshToken || body.refresh_token);
    if (!isKimiWebSession(accessToken)) return { accessToken: '', refreshToken: '', error: 'bad-response' };
    return { accessToken, refreshToken: isKimiRefreshToken(rotated) ? rotated : refreshToken, error: '' };
  } catch (err) {
    return { accessToken: '', refreshToken: '', error: (err && err.name) || 'fetch-fail' };
  }
}

function writeSecretsDoc(doc) {
  const prev = readJson(SECRETS_PATH);
  const next = { ...(prev && typeof prev === 'object' ? prev : {}), ...doc };
  const tmp = `${SECRETS_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { encoding: 'utf8' });
  fs.renameSync(tmp, SECRETS_PATH);
}

// Only one process may rotate the refresh token at a time (it rotates on every use);
// the others wait for secrets.json to change and re-read it.
function acquireRefreshLock() {
  try {
    const fd = fs.openSync(REFRESH_LOCK_PATH, 'wx');
    fs.writeFileSync(fd, String(process.pid));
    fs.closeSync(fd);
    return () => { try { fs.unlinkSync(REFRESH_LOCK_PATH); } catch (_) { /* ignore */ } };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return () => {};
    try {
      if (Date.now() - fs.statSync(REFRESH_LOCK_PATH).mtimeMs < REFRESH_MAX_LOCK_MS) return null;
    } catch (_) {
      return null;
    }
    try { fs.unlinkSync(REFRESH_LOCK_PATH); } catch (_) { return null; }
    return acquireRefreshLock();
  }
}

function secretsMtime() {
  try { return fs.statSync(SECRETS_PATH).mtimeMs; } catch (_) { return 0; }
}

// Wait until the run holding the lock has rotated secrets.json (or the lock is gone).
async function waitForRefresh(before) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (secretsMtime() !== before || !fs.existsSync(REFRESH_LOCK_PATH)) return;
  }
}

// Async resolver: returns a live access token, refreshing secrets.json when it is
// (about to be) expired. Falls back to the sync order when no refresh is possible;
// an expired secrets.json token is the last resort, after env and cookie stores.
async function ensureKimiWebAuth() {
  const found = fromSecretsFile();
  const live = found && isKimiWebSession(found.token) ? found : null;
  const left = live ? expiresInMs(live.token) : null;
  if (live && (left === null || left > REFRESH_MARGIN_MS)) return live;
  const fallback = () => live || fromEnvProcess() || fromCookieStores() || found || null;
  const refresh = fromSecretsRefresh();
  if (!refresh) return fallback();
  const release = acquireRefreshLock();
  if (!release) {
    await waitForRefresh(secretsMtime());
    const after = fromSecretsFile();
    return (after && isKimiWebSession(after.token) ? after : null) || fallback();
  }
  let rotated;
  try {
    // re-read under the lock: another run may have rotated it just before us
    rotated = await refreshKimiWebAuth(fromSecretsRefresh() || refresh);
  } finally {
    release();
  }
  if (rotated.accessToken) {
    writeSecretsDoc({ 'kimi-auth': rotated.accessToken, 'kimi-refresh': rotated.refreshToken });
    return { token: rotated.accessToken, source: 'secrets.json+refresh', refreshed: true };
  }
  const fb = fallback();
  return fb ? { ...fb, error: `refresh ${rotated.error}` } : null;
}

module.exports = {
  SECRETS_PATH,
  KIMI_REFRESH_URL,
  normalizeKimiAuth,
  inspectKimiAuthPaste,
  decodeKimiJwtPayload,
  decodeKimiJwtFlags,
  isKimiWebSession,
  isKimiRefreshToken,
  expiresInMs,
  resolveKimiWebAuth,
  refreshKimiWebAuth,
  ensureKimiWebAuth
};
