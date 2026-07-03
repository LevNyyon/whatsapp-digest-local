# Install

These steps install WhatsApp Digest on your machine and wire it into Claude Desktop. An AI agent (Claude Code, Cursor, or Claude Desktop in agent mode) can follow them for you, or you can run them yourself. If you are an agent, ask before running each command and stop if anything fails.

## Requirements
- Node.js 18 or newer, and git. If they are missing, install them first (nodejs.org and git-scm.com).
- An MCP client that runs local servers. Claude Desktop is the easiest.

## Steps
1. Clone and enter the repo:
   ```
   git clone https://github.com/LevNyyon/whatsapp-digest-local
   cd whatsapp-digest-local
   ```
2. Install dependencies:
   ```
   npm install
   ```
   This downloads a Chromium (about 150MB) one time. If you already have Google Chrome (or Edge/Brave), skip that download and use the browser you have:
   ```
   PUPPETEER_SKIP_DOWNLOAD=1 npm install
   ```
   The app auto-detects an installed Chrome at runtime. Set `WA_CHROME_PATH` to point at a specific browser binary if needed.
3. Wire it into Claude Desktop:
   ```
   node scripts/apply-to-claude-desktop.mjs
   ```
   Using a different MCP client? Point it at `node <full path>/src/index.js` instead.
4. Fully quit and reopen Claude Desktop.
5. In a new chat, say: **link my whatsapp**. A page opens with a QR code. Scan it from your phone: WhatsApp, Settings, Linked Devices, Link a Device.
6. Then ask for a digest, or search your history.

## If the QR never appears
The QR page now shows the real error instead of spinning forever. The most common cause is that the browser could not launch. Fix it with:
```
npx puppeteer browsers install chrome
```
then fully quit and reopen Claude Desktop and try **link my whatsapp** again. On Linux you may also need the system libraries Chrome depends on.

## Important
This automates WhatsApp Web, which is unofficial and against WhatsApp's terms, so use a number you are comfortable risking. It is read only and runs entirely on your machine.
