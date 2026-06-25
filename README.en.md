# Connecting Claude Code to a Messenger: a Telegram Bot as a Remote AI Terminal

I build an analytics service, and I constantly need to fix something on my server when I'm away from my computer. Keeping an SSH session open on my phone is awkward, but texting a bot "check why the worker crashed and restart it" is easy. So I built a bridge between Telegram and **Claude Code** — now I chat with an AI agent that has access to my server, right from a messenger.

In this article I show how to build such a bridge from scratch. The example uses Telegram, but the same approach works for any messenger that has a bot API.

> ⚠️ **A word on security first.** This bot executes commands on your server on your behalf. It's powerful and convenient, but it requires care: you must use an allowlist of users and understand what you're doing. Details are in the "Security" section below. Do not expose this bot publicly.

---

## What you'll end up with

- You message the bot in Telegram in plain language: *"how much disk space is left?"*, *"show the last errors in the nginx log"*, *"back up the database and send me the file"*.
- The bot passes your message to Claude Code, which performs the task on the server (bash, reading and editing files, running scripts) and sends the answer back to the chat.
- The conversation keeps context: you can follow up with "now do the same but for yesterday" — the agent holds the session.
- You can exchange files both ways (send the bot a photo/document to process, or receive a finished file from it).

---

## How it works

The idea is simple. Claude Code is a CLI tool you can run not only interactively, but also in a one-shot "print" mode: `claude -p "your request"`. It performs the task and returns an answer. The bridge is a small Node.js script that:

```
   Telegram                  bridge (Node.js)              Claude Code CLI
  ┌─────────┐   getUpdates  ┌──────────────┐   spawn      ┌──────────────┐
  │  you in │ ────────────► │  long-poll   │ ───────────► │  claude -p   │
  │  a chat │               │  queue       │              │ (on server)  │
  │         │ ◄──────────── │  sendMessage │ ◄─────────── │ JSON answer  │
  └─────────┘               └──────────────┘              └──────────────┘
```

1. **Listens to Telegram** via long polling (`getUpdates`) — no public domain or webhook needed.
2. **Checks the allowlist** of chat IDs: it doesn't respond to strangers at all.
3. **Runs `claude -p`** with the message text, in JSON mode, saving the `session_id` — so the next request continues the same conversation.
4. **Sends the answer** back (splitting long messages into parts — Telegram's limit is 4096 characters).

Everything runs sequentially through a queue: Claude has a single session, so requests are processed one at a time rather than in parallel.

---

## What you'll need

- A **Linux server** (any VPS works) with SSH access.
- **Node.js 18+** (we use the built-in `fetch` and `FormData`).
- **Claude Code CLI**, installed and authenticated on that server. Verify it works:
  ```bash
  claude -p "hello, answer with one word"
  ```
  If you get a word back, you're ready. For installation and signing in, see the [official Claude Code docs](https://docs.claude.com/claude-code).
- A **Telegram bot** and its token (we'll get one below).

---

## Step 1. Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram.
2. Send `/newbot`, choose a name and a username.
3. BotFather gives you a **token** like `123456789:AAExxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`. Save it — this is the bot's password, never publish it.

## Step 2. Find your chat ID

The bot must reply only to you. For that you need your numeric `chat_id`:

1. Send any message to your bot (e.g. "hi").
2. Open this URL in a browser (substituting your token):
   `https://api.telegram.org/bot<TOKEN>/getUpdates`
3. Find `"chat":{"id":123456789,...}` in the response — that's your `chat_id`.

> The code below has an `/id` command — once running, the bot will tell you your chat ID. But you still need to know it once in advance to put it in the allowlist.

## Step 3. The bridge code

Create the project folder and the `bridge.js` file:

```bash
mkdir ~/claude-telegram-bridge && cd ~/claude-telegram-bridge
```

`bridge.js`:

```js
#!/usr/bin/env node
'use strict';
/*
 * Telegram <-> Claude Code bridge.
 * Accepts messages from an allowlist of chat IDs and pipes them through `claude -p`
 * with session persistence (--resume), so the conversation keeps context.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// On some VPS hosts Node 20 hangs on broken IPv6 when reaching api.telegram.org.
// These two lines force IPv4. If everything works for you, you can remove them.
require('dns').setDefaultResultOrder('ipv4first');
require('net').setDefaultAutoSelectFamily(false);

// ---------- config (via environment variables) ----------
const TOKEN = process.env.TG_CLAUDE_TOKEN;
if (!TOKEN) { console.error('FATAL: set TG_CLAUDE_TOKEN'); process.exit(1); }

const ALLOWED = (process.env.TG_ALLOWED_IDS || '')      // your chat IDs, comma-separated
  .split(',').map(s => s.trim()).filter(Boolean);
if (!ALLOWED.length) { console.error('FATAL: set TG_ALLOWED_IDS (allowlist)'); process.exit(1); }

const WORKDIR = process.env.CLAUDE_WORKDIR || process.env.HOME || '/root';
const MODEL = process.env.CLAUDE_MODEL || '';           // e.g. claude-opus-4-8 or claude-sonnet-4-6; empty = default model
const CLAUDE_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS || 30 * 60 * 1000);
const STATE_FILE = path.join(__dirname, 'state.json');
const API = `https://api.telegram.org/bot${TOKEN}`;

// Tools we allow the agent to use. To restrict it, remove items
// (e.g. keep only 'Read', 'Bash' without 'Write'/'Edit').
const ALLOWED_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];

// ---------- state (Telegram offset + Claude session id) ----------
let state = { offset: 0, sessionId: null };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (e) { console.error('state save', e.message); }
}

// ---------- Telegram API calls (with retries on network errors) ----------
async function tg(method, body, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${API}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) { const e = new Error(`${method}: ${data.description || res.status}`); e.api = true; throw e; }
      return data.result;
    } catch (e) {
      if (e.api) throw e;                 // don't retry actual API errors
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, (i + 1) * 2000));
    }
  }
  throw lastErr;
}

async function send(chatId, text) {
  const LIMIT = 3900;                     // Telegram limit is 4096; we cut with headroom
  let s = String(text == null ? '' : text);
  if (!s.trim()) s = '(empty reply)';
  const chunks = [];
  while (s.length > LIMIT) {
    let cut = s.lastIndexOf('\n', LIMIT);
    if (cut < LIMIT * 0.5) cut = LIMIT;
    chunks.push(s.slice(0, cut)); s = s.slice(cut);
  }
  chunks.push(s);
  for (const c of chunks) {
    try { await tg('sendMessage', { chat_id: chatId, text: c, disable_web_page_preview: true }); }
    catch (e) { console.error('send', e.message); }
  }
}
const typing = chatId => tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});

// Sending a file. Claude marks files in its reply with a line:  [[FILE: /path | caption]]
async function sendDocument(chatId, filePath, caption) {
  try {
    if (!fs.existsSync(filePath)) { await send(chatId, `⚠️ File not found: ${filePath}`); return; }
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('document', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    if (caption) fd.append('caption', String(caption).slice(0, 1024));
    const res = await fetch(`${API}/sendDocument`, { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) await send(chatId, `⚠️ Failed to send file: ${data.description || res.status}`);
  } catch (e) { await send(chatId, `⚠️ File error: ${e.message}`); }
}
function extractFiles(text) {              // strips [[FILE: ...]] markers out of the reply
  const files = [], kept = [], re = /^\s*\[\[FILE:\s*(.+?)\s*\]\]\s*$/;
  for (const line of String(text == null ? '' : text).split('\n')) {
    const m = line.match(re);
    if (m) { const p = m[1].split('|'); files.push({ path: p[0].trim(), caption: p[1] ? p[1].trim() : '' }); }
    else kept.push(line);
  }
  return { text: kept.join('\n'), files };
}

// Receiving incoming files: download to incoming/ and tell Claude the path.
const INCOMING_DIR = path.join(__dirname, 'incoming');
try { fs.mkdirSync(INCOMING_DIR, { recursive: true }); } catch {}
async function downloadIncomingFile(msg) {
  let fileId, fileName;
  if (msg.document) { fileId = msg.document.file_id; fileName = msg.document.file_name || ('doc_' + fileId); }
  else if (msg.photo && msg.photo.length) { fileId = msg.photo[msg.photo.length - 1].file_id; fileName = 'photo_' + Date.now() + '.jpg'; }
  else if (msg.voice) { fileId = msg.voice.file_id; fileName = 'voice_' + Date.now() + '.ogg'; }
  else return null;
  const info = await tg('getFile', { file_id: fileId });
  if (!info || !info.file_path) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${info.file_path}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const safe = String(fileName).replace(/[\/\\]/g, '_').slice(0, 120) || ('file_' + Date.now());
  const dest = path.join(INCOMING_DIR, safe);
  fs.writeFileSync(dest, buf);
  return dest;
}

// ---------- running Claude Code ----------
function runClaude(prompt) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', 'default'];
    if (state.sessionId) args.push('--resume', state.sessionId);   // continue the conversation
    if (MODEL) args.push('--model', MODEL);
    args.push('--allowedTools', ...ALLOWED_TOOLS);                 // variadic — must be last
    const child = spawn('claude', args, { cwd: WORKDIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    const killer = setTimeout(() => child.kill('SIGKILL'), CLAUDE_TIMEOUT_MS);
    child.on('error', e => { clearTimeout(killer); resolve({ text: `Failed to start claude: ${e.message}` }); });
    child.on('close', () => {
      clearTimeout(killer);
      let parsed = null;
      try { parsed = JSON.parse(out.trim()); } catch {}
      if (parsed && typeof parsed.result === 'string') {
        if (parsed.session_id) { state.sessionId = parsed.session_id; saveState(); }
        resolve({ text: (parsed.is_error ? '⚠️ ' : '') + parsed.result });
      } else {
        resolve({ text: `⚠️ Could not parse claude output:\n${(err || out || 'no output').slice(-3000)}` });
      }
    });
  });
}

// ---------- queue (single session → strictly sequential) ----------
const queue = [];
let busy = false;
async function processQueue() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const { chatId, text } = queue.shift();
    const ticker = setInterval(() => typing(chatId), 5000);
    typing(chatId);
    try {
      const r = await runClaude(text);
      clearInterval(ticker);
      const { text: clean, files } = extractFiles(r.text);
      if (clean.trim()) await send(chatId, clean);
      for (const f of files) await sendDocument(chatId, f.path, f.caption);
    } catch (e) { clearInterval(ticker); await send(chatId, `Bridge error: ${e.message}`); }
  }
  busy = false;
}

// ---------- commands ----------
async function handleCommand(chatId, text) {
  const cmd = text.trim().split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
  if (cmd === '/start' || cmd === '/help') {
    await send(chatId, 'Claude Code bridge 🟢\nJust send a message — I will run it on the server.\n\n/new — new conversation\n/id — your chat_id\n/status — status');
    return true;
  }
  if (cmd === '/new') { state.sessionId = null; saveState(); await send(chatId, '🆕 Context cleared.'); return true; }
  if (cmd === '/id') { await send(chatId, `Your chat_id: ${chatId}`); return true; }
  if (cmd === '/status') { await send(chatId, `Session: ${state.sessionId || '(new)'}\nFolder: ${WORKDIR}\nIn queue: ${queue.length}`); return true; }
  return false;
}

// ---------- main loop ----------
async function loop() {
  while (true) {
    let updates = [];
    try { updates = await tg('getUpdates', { offset: state.offset, timeout: 50 }); }
    catch (e) { console.error('getUpdates', e.message); await new Promise(r => setTimeout(r, 3000)); continue; }
    for (const u of updates) {
      state.offset = u.update_id + 1; saveState();
      const msg = u.message || u.edited_message;
      if (!msg) continue;
      const chatId = String(msg.chat.id);
      if (!ALLOWED.includes(chatId)) { console.warn(`⛔ denied chat_id=${chatId}`); continue; }  // ignore strangers

      let fileNote = '';
      if (msg.document || msg.photo || msg.voice) {
        try { const saved = await downloadIncomingFile(msg); if (saved) fileNote = `\n\n[The user sent a file: ${saved}]`; }
        catch (e) { await send(chatId, `⚠️ Could not accept file: ${e.message}`); }
      }
      let text = (msg.text || msg.caption || '').trim();
      if (!text && !fileNote) continue;
      text = (text + fileNote).trim();

      if (text.startsWith('/') && await handleCommand(chatId, text)) continue;
      queue.push({ chatId, text });
      processQueue();
    }
  }
}

// ---------- startup ----------
(async () => {
  try {
    const me = await tg('getMe', {});
    console.log(`🟢 Running as @${me.username}. Allowlist: ${ALLOWED.join(', ')}`);
    for (const id of ALLOWED) { try { await tg('sendMessage', { chat_id: id, text: `🟢 Claude Code bridge is up. /help` }); } catch {} }
  } catch (e) { console.error('FATAL getMe:', e.message, '— check the token'); process.exit(1); }
  loop();
})();
```

## Step 4. Running it

A test run straight from the terminal:

```bash
TG_CLAUDE_TOKEN="123456789:AAE..." \
TG_ALLOWED_IDS="YOUR_CHAT_ID" \
node bridge.js
```

If everything is correct, the bot will message "🟢 Claude Code bridge is up". Write "show me the server uptime" and you'll get a reply.

To keep the bot running permanently and surviving reboots, run it under a process manager — **PM2**:

```bash
npm install -g pm2

TG_CLAUDE_TOKEN="123456789:AAE..." \
TG_ALLOWED_IDS="YOUR_CHAT_ID" \
CLAUDE_WORKDIR="/home/youruser/projects" \
pm2 start bridge.js --name claude-bridge

pm2 save
pm2 startup        # run the command it prints — enables autostart on reboot
```

It's cleaner to move the variables into `ecosystem.config.js` or a `.env` file (don't commit the token to git!).

---

## Security — please read

This bot is effectively remote access to your server. Take it seriously:

1. **The allowlist (`TG_ALLOWED_IDS`) is your main defense.** Without it, the bot would run commands for anyone. The bot intentionally stays *silent* to strangers — so it doesn't reveal its existence.
2. **The token is a password.** Don't publish it, don't commit it to a repo. If it leaks, revoke it via @BotFather (`/revoke`).
3. **Limit privileges.** Don't run it as `root` if you can run it as a regular user. Narrow `ALLOWED_TOOLS` — for example keep only `Read`, `Grep`, `Bash` and drop `Write`/`Edit` if you don't need edits.
4. **This is not a bot for customers.** It's for you and a small circle of trusted people, not a public service.
5. **Log denials** — the code already has a `console.warn` for foreign chat IDs so you can see access attempts.

---

## Features and extensions

- **Conversation memory.** `--resume` with the saved `session_id` keeps context. `/new` starts over.
- **Files both ways.** Send the bot a photo or document — it downloads to `incoming/`, and the agent can work with it. For the agent to send you a file, it adds a line `[[FILE: /path/to/file | caption]]` to its reply — the bridge intercepts it and sends the document.
- **"Typing…" indicator.** While a task runs, the bot sends `typing` so you can see it isn't stuck.
- **Long replies** are automatically split into parts along line boundaries.
- **Other messengers.** The approach is universal. For WhatsApp, VK, etc., only the "receive message / send reply" layer changes — the core (`runClaude` + queue + session) stays the same. If a messenger has no bot API, you can automate its web version with a headless browser (harder and less stable).

---

## Troubleshooting

- **`getUpdates error fetch failed` / the bot is silent.** Most often an IPv6 issue on the VPS. The two lines `setDefaultResultOrder('ipv4first')` and `setDefaultAutoSelectFamily(false)` at the top of the file fix exactly this.
- **`claude: command not found`** in a process under PM2. PM2 may not see your PATH — specify the full path to `claude` in `spawn(...)` or set PATH in the process environment.
- **Long tasks get cut off.** Increase `CLAUDE_TIMEOUT_MS`.
- **Multiple copies of the bot** → Telegram error `409 Conflict` (two processes polling `getUpdates`). Keep exactly one instance.

---

## Wrapping up

The result is a personal AI engineer in your pocket: you type a task in Telegram in plain language, and it does the work on the server and reports back. It has really simplified maintaining my service — I now handle half of the small chores from my phone, without opening my laptop.

The key is to never forget the allowlist and to be sensible about privileges. Good luck, and guard your token 🙂

---

*This article describes a working setup based on the Claude Code CLI and the Telegram Bot API. The code is free to use and adapt for your own needs.*
