// Dead-session detection. When WhatsApp Web reloads under a 'ready' client,
// every call fails with a puppeteer handle error and no event fires; the guard
// must catch exactly those and nothing else (a timeout or a not-linked error
// must NOT trigger a recovery of a live session).
// Run: node test/deadsession.mjs
import assert from 'node:assert';
import { _isDeadSessionError } from '../src/wa.js';

// The real jam, caught live: detached frame after an in-page reload.
assert.ok(_isDeadSessionError(new Error("Attempted to use detached Frame 'F849FB'.")));
// The other shapes the same death takes.
assert.ok(_isDeadSessionError(new Error('Protocol error (Runtime.callFunctionOn): Session closed. Most likely the page has been closed.')));
assert.ok(_isDeadSessionError(new Error('Protocol error: Target closed')));
assert.ok(_isDeadSessionError(new Error('Execution context was destroyed, most likely because of a navigation.')));

// Never on ordinary failures: these do not mean the session is dead.
assert.ok(!_isDeadSessionError(new Error('getChats timed out after 40000ms')));
assert.ok(!_isDeadSessionError(new Error('WhatsApp is not linked yet. Run link_whatsapp.')));
assert.ok(!_isDeadSessionError(new Error('fetch failed')));
assert.ok(!_isDeadSessionError(null));

console.log('deadsession.mjs: all checks passed');
