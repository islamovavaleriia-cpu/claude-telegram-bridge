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
