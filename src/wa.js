// WhatsApp layer. Wraps whatsapp-web.js (WhatsApp Web via headless Chromium).
// Read-only: this module never exposes a send function to the MCP server.
import pkg from 'whatsapp-web.js';
const { Client, LocalAuth } = pkg;
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR =
  process.env.WA_SESSION_DIR || path.join(__dirname, '..', '.wa-session');
// The Chromium profile LocalAuth actually launches against.
const PROFILE_DIR = path.join(SESSION_DIR, 'session');
// A small marker we write once linked, so across daemon restarts we know a
// saved login exists and can answer "reconnecting, wait" instead of "scan a QR".
const LINKED_MARKER = path.join(SESSION_DIR, '.linked');

// Pin the WhatsApp Web version. Without this, whatsapp-web.js often hangs on the
// post-scan "loading" screen and never fires `ready`. Override with WA_WEB_VERSION
// if this one goes stale (see github.com/wppconnect-team/wa-version/tree/main/html).
const WEB_VERSION = process.env.WA_WEB_VERSION || '2.3000.1041001125-alpha';
const WEB_VERSION_REMOTE = `https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/${WEB_VERSION}.html`;

let client = null;
let state = 'idle'; // idle | loading | qr | ready | auth_failure
let lastQr = null; // raw QR string from WhatsApp
let lastError = null; // last human-actionable failure (e.g. browser won't launch)
let readyWaiters = [];
let lastOnQr = null; // remembered QR callback, reused on auto-reconnect
let reconnectTimer = null;
let reconnectAttempts = 0;
let watchdogTimer = null;
let recovering = false;
let authed = false; // has 'authenticated' fired for the CURRENT connection attempt
// When the session last became NOT ready (null while ready). The watchdog reads
// this to spot a session that is genuinely stuck and force a clean recovery.
let notReadySince = Date.now();

// How often the watchdog checks. Recovery thresholds differ by phase: BEFORE
// 'authenticated' a long hang means WhatsApp Web itself is stuck (e.g. a stale
// pinned version), so recover fairly quickly. AFTER 'authenticated' the session
// is just syncing, and a big account legitimately sits at 99% for minutes, so
// give it a long leash and never interrupt a healthy sync. All overridable.
const WATCHDOG_INTERVAL_MS = Number(process.env.WA_WATCHDOG_INTERVAL_MS || 30000);
const PRE_AUTH_STUCK_MS = Number(process.env.WA_WATCHDOG_PRE_AUTH_MS || 120000);
const POST_AUTH_STUCK_MS = Number(process.env.WA_WATCHDOG_POST_AUTH_MS || 600000);

function setState(s) {
  state = s;
  if (s === 'ready') notReadySince = null;
  else if (notReadySince == null) notReadySince = Date.now();
}

export function getState() {
  return { state, hasQr: !!lastQr, linked: hasSavedSession(), error: lastError };
}

export function getLastQr() {
  return lastQr;
}

// --- saved-session marker (survives daemon restarts) ---
function writeMarker() {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(LINKED_MARKER, '1');
  } catch {}
}
function removeMarker() {
  try {
    fs.rmSync(LINKED_MARKER, { force: true });
  } catch {}
}
export function hasSavedSession() {
  try {
    return fs.existsSync(LINKED_MARKER);
  } catch {
    return false;
  }
}

// Prefer a browser the user already has over puppeteer's separate ~150MB
// Chromium download. This keeps the install light (PUPPETEER_SKIP_DOWNLOAD=1
// still works) and sidesteps the #1 fresh-install failure: a Chromium that
// never downloaded or won't launch. Override with PUPPETEER_EXECUTABLE_PATH or
// WA_CHROME_PATH. Returns null when none found, so puppeteer falls back to its
// own bundled Chromium.
export function _findSystemChrome(platform = process.platform, exists = fs.existsSync) {
  const override = process.env.PUPPETEER_EXECUTABLE_PATH || process.env.WA_CHROME_PATH;
  if (override) return override; // trust it even if our existence check can't see it
  const byPlatform = {
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    win32: [
      `${process.env.ProgramFiles || 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    linux: [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    ],
  };
  const candidates = byPlatform[platform] || byPlatform.linux;
  return candidates.find((p) => p && exists(p)) || null;
}

// Turn a raw puppeteer launch failure into something a human can act on.
// Without this the QR page just spins on "Waiting…" forever and the cause is
// invisible, which is exactly how a fresh install fails silently.
export function _browserLaunchHint(msg) {
  if (/Could not find|Failed to launch|Executable doesn't exist|ENOENT|spawn|browser process/i.test(msg)) {
    return (
      `Browser failed to launch: ${msg}\n` +
      `Fix: install Google Chrome, or run "npx puppeteer browsers install chrome" ` +
      `in the whatsapp-digest folder, then fully restart.`
    );
  }
  return msg;
}

// Lazily create and start the WhatsApp client. Safe to call repeatedly.
export function ensureClient(onQr) {
  if (onQr) lastOnQr = onQr;
  startWatchdog(); // self-heal backstop; idempotent
  if (client) return client;
  cleanupProfile();
  setState('loading');

  const chromePath = _findSystemChrome();
  console.error(
    `[wa] browser: ${chromePath || 'puppeteer bundled Chromium (no system Chrome found)'}`
  );

  client = new Client({
    authStrategy: new LocalAuth({ dataPath: SESSION_DIR }),
    puppeteer: {
      headless: true,
      ...(chromePath ? { executablePath: chromePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    },
    webVersionCache: {
      type: 'remote',
      remotePath: WEB_VERSION_REMOTE,
    },
  });

  client.on('loading_screen', (percent, message) =>
    console.error(`[wa] loading_screen ${percent}% ${message || ''}`)
  );
  client.on('change_state', (s) => console.error('[wa] change_state:', s));
  client.on('qr', (qr) => {
    console.error('[wa] qr received (scan it)');
    lastQr = qr;
    lastError = null; // got far enough to show a QR; clear any stale launch error
    setState('qr');
    if (lastOnQr) lastOnQr(qr);
  });
  client.on('authenticated', () => {
    console.error('[wa] authenticated');
    authed = true; // creds accepted; from here a long 'loading' is just syncing
    writeMarker(); // we have a usable login now
    setState('loading');
  });
  client.on('auth_failure', (m) => {
    console.error('[wa] auth_failure:', m);
    removeMarker(); // saved login is bad -> a real re-link is needed
    setState('auth_failure');
  });
  client.on('ready', () => {
    console.error('[wa] ready');
    lastQr = null;
    lastError = null;
    reconnectAttempts = 0;
    writeMarker();
    setState('ready');
    readyWaiters.forEach((fn) => fn());
    readyWaiters = [];
  });
  client.on('disconnected', (r) => {
    console.error('[wa] disconnected:', r);
    // Only a real logout means the saved login is gone. Other drops are transient.
    if (r === 'LOGOUT' || r === 'UNPAIRED') removeMarker();
    setState('idle');
    scheduleReconnect();
  });

  client.initialize().catch((e) => {
    const msg = e?.message || String(e);
    console.error('[wa] initialize error:', msg);
    lastError = _browserLaunchHint(msg); // surface it; do not spin silently
    setState('idle');
    scheduleReconnect();
  });

  return client;
}

// Before launching, kill any orphaned Chrome still holding our profile and drop
// stale lock files. A crashed previous run otherwise blocks the launch with
// "browser is already running". Safe: the daemon is the single owner.
function cleanupProfile() {
  try {
    if (process.platform !== 'win32') {
      execFileSync('pkill', ['-f', PROFILE_DIR], { stdio: 'ignore' });
    }
  } catch {
    /* pkill exits non-zero when nothing matches, fine */
  }
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(PROFILE_DIR, f), { force: true });
    } catch {}
  }
}

// Backoff for auto-reconnect: ramps up, caps at 30s, and NEVER gives up (always
// returns a finite delay) so a down session keeps trying to come back on its own.
export function _reconnectDelay(attempts) {
  return Math.min(30000, 2000 * 2 ** Math.min(attempts, 5));
}

// Reconnect ONLY in response to a real 'disconnected' event or an init failure
// (never on a guess), with backoff. We never tear down a connection that is
// actually up. Unlike before, it does not give up after N tries: a steady 30s
// retry beats a permanent dead end every time.
function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = _reconnectDelay(reconnectAttempts);
  reconnectAttempts++;
  console.error(
    `[wa] auto-reconnect in ${Math.round(delay / 1000)}s (try ${reconnectAttempts})`
  );
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await destroyClient();
    ensureClient();
  }, delay);
}

async function destroyClient() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const c = client;
  client = null; // abandon it now so a fresh ensureClient can take over cleanly
  lastQr = null;
  authed = false; // next attempt must re-authenticate before it counts as authed
  setState('idle');
  // A wedged client can hang on destroy(); time it out so recovery never stalls.
  try {
    if (c) await withTimeout(c.destroy(), 10000, 'destroy');
  } catch {}
}

// Errors that mean the page under a 'ready' client is actually dead: WhatsApp
// Web reloaded itself (or the page/target crashed), the old puppeteer handles
// detached, and NO 'disconnected' event will ever fire. The state stays 'ready'
// while every call fails with one of these until the client is rebuilt.
export function _isDeadSessionError(e) {
  return /detached Frame|Session closed|Target closed|Execution context was destroyed/i.test(
    e?.message || ''
  );
}

// One clean recovery: tear down, clear profile locks, re-init. Shared by the
// watchdog (stuck not-ready) and the dead-session guard (looks ready, page is
// dead). The `recovering` flag stops recoveries from stacking.
async function forceRecovery(reason) {
  if (recovering) return;
  recovering = true;
  try {
    console.error(`[wa] forcing clean recovery: ${reason}`);
    reconnectAttempts = 0;
    await destroyClient();
    cleanupProfile();
    notReadySince = Date.now(); // give the fresh attempt its own grace window
    ensureClient();
  } catch (e) {
    console.error('[wa] recovery error:', e?.message || e);
  } finally {
    recovering = false;
  }
}

// Decide whether the watchdog should force a recovery. It acts ONLY on a session
// that is genuinely stuck not-ready for too long. It NEVER touches a 'ready'
// session (we never tear down a live connection, the one rule we never break),
// never fights a human (qr/auth_failure need a person, not a restart), and never
// double-fires while a reconnect is already scheduled.
export function _watchdogShouldRecover({ state, notReadySince, authed, reconnecting, now, preAuthMs, postAuthMs }) {
  if (state === 'ready') return false;
  if (state === 'qr' || state === 'auth_failure') return false;
  if (reconnecting) return false;
  if (!notReadySince) return false;
  // Long leash once authenticated (a big account is just slowly syncing);
  // shorter leash before auth (a hang there means WhatsApp Web itself is stuck).
  const stuckMs = authed ? postAuthMs : preAuthMs;
  return now - notReadySince >= stuckMs;
}

// Backstop for the case scheduleReconnect cannot catch: the browser hangs on the
// loading screen with no 'disconnected' event and no init error, so nothing ever
// retries. The watchdog notices the session has been stuck and forces one clean
// re-init, then keeps watching. A `recovering` guard stops it stacking recoveries
// if a destroy runs long.
function startWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(async () => {
    if (recovering) return;
    if (
      !_watchdogShouldRecover({
        state,
        notReadySince,
        authed,
        reconnecting: !!reconnectTimer,
        now: Date.now(),
        preAuthMs: PRE_AUTH_STUCK_MS,
        postAuthMs: POST_AUTH_STUCK_MS,
      })
    )
      return;
    await forceRecovery(
      `watchdog: stuck in "${state}" (${authed ? 'post' : 'pre'}-auth) for ${Math.round((Date.now() - notReadySince) / 1000)}s`
    );
  }, WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.(); // never keep the process alive just for the watchdog
}

// Hard reset exposed to the MCP layer (the reset_whatsapp tool). Last resort.
export async function resetClient() {
  reconnectAttempts = 0;
  await destroyClient();
  cleanupProfile();
  ensureClient();
  return getState();
}

export function waitUntilReady(timeoutMs = 90000) {
  if (state === 'ready') return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    readyWaiters.push(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

// Gentle gate: if already connected, proceed (we trust it, no probing, no
// teardown). If not, start/continue connecting (restores a saved login with NO
// QR) and wait briefly. Only error out if it truly can't get ready.
async function ensureReadyOrThrow() {
  if (state === 'ready') return;
  ensureClient();
  const ok = await waitUntilReady(30000);
  if (ok) return;
  throw new Error(
    hasSavedSession()
      ? 'WhatsApp is reconnecting (restoring your saved login). Wait a few seconds and call get_messages again, no reset or QR needed.'
      : 'WhatsApp is not linked yet. Run link_whatsapp, scan the QR once, then try again.'
  );
}

// Race a promise against a timeout so one slow/hanging call can't stall forever.
function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Run async fn over items with at most `limit` in flight at once.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const n = Math.min(limit, items.length) || 0;
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

// The first chat query after the session has been idle can be slow (WhatsApp Web
// re-syncs its store), so give it real headroom before declaring failure. This
// is what prevents the "helper got wedged" false alarm.
const GET_CHATS_TIMEOUT = 40000;

// The watchdog deliberately never touches a 'ready' session, so a dead page
// that still reports 'ready' would jam every tool call forever. Catch it at
// call time instead: a dead-session error kicks off recovery immediately and
// tells the caller to retry, instead of failing identically until a human
// resets by hand.
async function guardDeadSession(fn) {
  try {
    return await fn();
  } catch (e) {
    if (_isDeadSessionError(e)) {
      void forceRecovery(`dead session detected: ${e?.message || e}`);
      throw new Error(
        `WhatsApp Web reloaded under us (${e.message}). Restarting the session now, retry in about 30 seconds, no reset or QR needed.`
      );
    }
    throw e;
  }
}

export const listChats = (...a) => guardDeadSession(() => listChatsRaw(...a));
export const getMessages = (...a) => guardDeadSession(() => getMessagesRaw(...a));
export const searchMessages = (...a) => guardDeadSession(() => searchMessagesRaw(...a));

async function listChatsRaw(limit = 30) {
  await ensureReadyOrThrow();
  console.error('[wa] listChats: fetching chat list…');
  const chats = await withTimeout(client.getChats(), GET_CHATS_TIMEOUT, 'getChats');
  console.error(`[wa] listChats: ${chats.length} chats`);
  return chats
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, limit)
    .map((c) => ({
      name: c.name || c.id?.user || 'Unknown',
      isGroup: !!c.isGroup,
      unread: c.unreadCount || 0,
      lastActivity: c.timestamp
        ? new Date(c.timestamp * 1000).toISOString()
        : null,
    }));
}

async function getMessagesRaw({
  hours = 24,
  chatName = null,
  maxChats = 20,
} = {}) {
  await ensureReadyOrThrow();
  const cutoff = Date.now() - hours * 3600 * 1000;

  // fetchMessages only pulls the last N messages, so N has to grow with the
  // window or a long lookback returns nothing older than the last 20. Go deep
  // when searching a single conversation; stay shallower on a broad scan so the
  // payload doesn't explode.
  const days = hours / 24;
  const perChat = chatName
    ? Math.min(800, Math.max(40, Math.round(days * 50)))
    : Math.min(150, Math.max(25, Math.round(days * 20)));
  const fetchTimeout = Math.min(20000, 4000 + perChat * 25);

  console.error('[wa] getMessages: fetching chat list…');
  let chats = await withTimeout(client.getChats(), GET_CHATS_TIMEOUT, 'getChats');
  console.error(`[wa] getMessages: ${chats.length} chats total`);
  chats.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  if (chatName) {
    const needle = chatName.toLowerCase();
    chats = chats
      .filter((c) => (c.name || '').toLowerCase().includes(needle))
      .slice(0, maxChats);
  } else {
    chats = chats
      .filter((c) => (c.timestamp || 0) * 1000 >= cutoff)
      .slice(0, maxChats);
  }
  console.error(`[wa] getMessages: ${chats.length} active chats, fetching in parallel…`);

  const results = await mapLimit(chats, 5, async (chat) => {
    let msgs;
    try {
      msgs = await withTimeout(
        chat.fetchMessages({ limit: perChat }),
        fetchTimeout,
        `fetchMessages(${chat.name || 'chat'})`
      );
    } catch (e) {
      console.error(`[wa] skip "${chat.name || 'chat'}": ${e.message}`);
      return null;
    }
    const recent = msgs
      .filter((m) => (m.timestamp || 0) * 1000 >= cutoff)
      .map((m) => ({
        from: m.fromMe
          ? 'me'
          : m._data?.notifyName || m.author || m.from || 'unknown',
        body: m.body || (m.hasMedia ? '[media]' : ''),
        time: new Date((m.timestamp || 0) * 1000).toISOString(),
        fromMe: !!m.fromMe,
      }));
    if (!recent.length) return null;
    return {
      chat: chat.name || chat.id?.user || 'Unknown',
      isGroup: !!chat.isGroup,
      unread: chat.unreadCount || 0,
      messageCount: recent.length,
      messages: recent,
    };
  });
  const out = results.filter(Boolean);
  console.error(`[wa] getMessages: done, ${out.length} chats with recent messages`);
  return out;
}

// Keyword search across the account. Scans chats active within the window,
// keeps only messages whose text contains all of the query terms, and reports
// how much it covered (a single tool call has a time budget, so on a big
// account a search may be partial, the result says so honestly).
async function searchMessagesRaw({ query, hours = 4320, maxChats = 200 } = {}) {
  await ensureReadyOrThrow();
  const q = (query || '').trim();
  if (!q) {
    throw new Error('search_messages needs a query (the topic or keywords to find).');
  }
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const cutoff = Date.now() - hours * 3600 * 1000;

  console.error(`[wa] search: "${q}" over ~${Math.round(hours / 24)}d`);
  let chats = await withTimeout(client.getChats(), GET_CHATS_TIMEOUT, 'getChats');
  chats.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  const inWindow = chats.filter((c) => (c.timestamp || 0) * 1000 >= cutoff);
  const target = inWindow.slice(0, maxChats);

  const start = Date.now();
  const BUDGET_MS = 35000; // keep the whole call comfortably under the tool timeout
  const PER_CHAT = 200;
  let scanned = 0;
  const matches = [];

  await mapLimit(target, 5, async (chat) => {
    if (Date.now() - start > BUDGET_MS) return; // out of time, skip the rest
    scanned++;
    let msgs;
    try {
      msgs = await withTimeout(
        chat.fetchMessages({ limit: PER_CHAT }),
        8000,
        `fetch(${chat.name || 'chat'})`
      );
    } catch {
      return;
    }
    for (const m of msgs) {
      if ((m.timestamp || 0) * 1000 < cutoff) continue;
      const body = (m.body || '').toLowerCase();
      if (!body) continue;
      if (terms.every((t) => body.includes(t))) {
        matches.push({
          chat: chat.name || chat.id?.user || 'Unknown',
          isGroup: !!chat.isGroup,
          from: m.fromMe
            ? 'me'
            : m._data?.notifyName || m.author || m.from || 'unknown',
          time: new Date((m.timestamp || 0) * 1000).toISOString(),
          text: m.body,
        });
      }
    }
  });

  matches.sort((a, b) => (a.time < b.time ? 1 : -1)); // newest first
  const MAX_RETURN = 300;
  console.error(
    `[wa] search done: ${matches.length} matches in ${scanned}/${inWindow.length} chats`
  );
  return {
    query: q,
    windowDays: Math.round(hours / 24),
    chatsScanned: scanned,
    chatsActiveInWindow: inWindow.length,
    coverageComplete: scanned >= inWindow.length,
    perChatDepth: PER_CHAT,
    matchCount: matches.length,
    matchesTruncated: matches.length > MAX_RETURN,
    matches: matches.slice(0, MAX_RETURN),
  };
}
