// Checks for system-Chrome detection and the launch-error hint.
// Run: node test/browser.mjs
import assert from 'node:assert';
import { _findSystemChrome, _browserLaunchHint } from '../src/wa.js';

// 1. An explicit override wins and is trusted as-is.
process.env.WA_CHROME_PATH = '/custom/chrome';
assert.equal(_findSystemChrome('darwin', () => false), '/custom/chrome');
delete process.env.WA_CHROME_PATH;

// 2. Picks the first candidate that exists for the platform.
const onlyBrave = (p) => p.includes('Brave');
assert.match(_findSystemChrome('darwin', onlyBrave), /Brave Browser/);

// 3. Returns null when nothing is found (so puppeteer falls back to bundled).
assert.equal(_findSystemChrome('linux', () => false), null);

// 4. A launch failure gets an actionable remedy appended.
const hinted = _browserLaunchHint('Failed to launch the browser process');
assert.match(hinted, /npx puppeteer browsers install chrome/);

// 5. An unrelated error passes through untouched.
assert.equal(_browserLaunchHint('some other error'), 'some other error');

console.log('browser.mjs: all checks passed');
