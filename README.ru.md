# Как подключить Claude Code к мессенджеру: Telegram-бот как удалённый терминал ИИ

Я разрабатываю сервис аналитики, и мне постоянно нужно что-то быстро поправить на сервере, когда я не за компьютером. Держать SSH открытым с телефона неудобно, а вот написать боту в Telegram «посмотри, почему упал воркер, и перезапусти» — очень даже. Поэтому я сделала мост между Telegram и **Claude Code** — теперь я переписываюсь с ИИ-агентом, у которого есть доступ к моему серверу, прямо из мессенджера.

В этой статье показываю, как собрать такой мост с нуля. Пример — на Telegram, но та же схема подходит для любого мессенджера, у которого есть API бота.

> ⚠️ **Сразу про безопасность.** Такой бот выполняет команды на вашем сервере от вашего имени. Это мощно и удобно, но требует аккуратности: обязательно белый список пользователей и понимание, что вы делаете. Подробно — в разделе «Безопасность» ниже. Не выкладывайте бота «в открытый доступ».

---

## Что в итоге получится

- Пишете боту в Telegram обычным текстом: *«сколько места на диске?»*, *«покажи последние ошибки в логе nginx»*, *«сделай бэкап базы и пришли файл»*.
- Бот передаёт сообщение в Claude Code, тот выполняет задачу на сервере (bash, чтение и правка файлов, запуск скриптов) и присылает ответ обратно в чат.
- Диалог помнит контекст: можно уточнять «а теперь то же самое, но за вчера» — агент держит сессию.
- Можно обмениваться файлами в обе стороны (прислать боту фото/документ на обработку или получить от него готовый файл).

---

## Как это устроено

Идея простая. Claude Code — это CLI-утилита, которую можно запускать не только интерактивно, но и «разово» в режиме печати: `claude -p "твой запрос"`. Она выполнит задачу и вернёт ответ. Мост — это маленький Node.js-скрипт, который:

```
   Telegram                 мост (Node.js)                Claude Code CLI
  ┌─────────┐   getUpdates  ┌──────────────┐   spawn      ┌──────────────┐
  │  вы в   │ ────────────► │  long-poll   │ ───────────► │  claude -p   │
  │  чате   │               │  очередь     │              │  (на сервере)│
  │         │ ◄──────────── │  sendMessage │ ◄─────────── │   ответ JSON │
  └─────────┘               └──────────────┘              └──────────────┘
```

1. **Слушает Telegram** методом long-polling (`getUpdates`) — не нужен публичный домен и webhook.
2. **Проверяет белый список** chat_id: чужим не отвечает вообще.
3. **Запускает `claude -p`** с текстом сообщения, в JSON-режиме, с сохранением `session_id` — чтобы следующий запрос продолжал тот же диалог.
4. **Отправляет ответ** обратно (с разбивкой длинных сообщений на части — у Telegram лимит 4096 символов).

Всё последовательно через очередь: сессия у Claude одна, поэтому запросы обрабатываются по очереди, а не параллельно.

---

## Что понадобится

- **Сервер** на Linux (подойдёт любой VPS) с доступом по SSH.
- **Node.js 18+** (нужен встроенный `fetch` и `FormData`).
- **Claude Code CLI**, установленный и авторизованный на этом сервере. Проверьте, что работает:
  ```bash
  claude -p "привет, ответь одним словом"
  ```
  Если в ответ пришло слово — всё готово. Установка и вход в аккаунт — по [официальной документации Claude Code](https://docs.claude.com/claude-code).
- **Бот в Telegram** и его токен (получим ниже).

---

## Шаг 1. Создаём Telegram-бота

1. Открываем в Telegram [@BotFather](https://t.me/BotFather).
2. Команда `/newbot`, придумываем имя и username.
3. BotFather выдаёт **токен** вида `123456789:AAExxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`. Сохраняем — это пароль от бота, его нельзя публиковать.

## Шаг 2. Узнаём свой chat_id

Бот должен отвечать только вам. Для этого нужен ваш числовой `chat_id`:

1. Напишите своему боту любое сообщение (например, «привет»).
2. Откройте в браузере (подставив токен):
   `https://api.telegram.org/bot<ТОКЕН>/getUpdates`
3. Найдите в ответе `"chat":{"id":123456789,...}` — это ваш `chat_id`.

> В коде ниже есть команда `/id` — после запуска бот сам подскажет ваш chat_id. Но один раз узнать его заранее всё равно нужно, чтобы прописать в белый список.

## Шаг 3. Код моста

Создаём папку проекта и файл `bridge.js`:

```bash
mkdir ~/claude-telegram-bridge && cd ~/claude-telegram-bridge
```

`bridge.js`:

```js
#!/usr/bin/env node
'use strict';
/*
 * Мост Telegram ↔ Claude Code.
 * Принимает сообщения от белого списка chat_id и прогоняет их через `claude -p`
 * с сохранением сессии (--resume), чтобы диалог помнил контекст.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// На некоторых VPS Node 20 виснет на битом IPv6 при обращении к api.telegram.org.
// Эти две строки заставляют ходить по IPv4. Если у вас всё работает — можно убрать.
require('dns').setDefaultResultOrder('ipv4first');
require('net').setDefaultAutoSelectFamily(false);

// ---------- конфиг (через переменные окружения) ----------
const TOKEN = process.env.TG_CLAUDE_TOKEN;
if (!TOKEN) { console.error('FATAL: задайте TG_CLAUDE_TOKEN'); process.exit(1); }

const ALLOWED = (process.env.TG_ALLOWED_IDS || '')      // ваши chat_id через запятую
  .split(',').map(s => s.trim()).filter(Boolean);
if (!ALLOWED.length) { console.error('FATAL: задайте TG_ALLOWED_IDS (белый список)'); process.exit(1); }

const WORKDIR = process.env.CLAUDE_WORKDIR || process.env.HOME || '/root';
const MODEL = process.env.CLAUDE_MODEL || '';           // напр. claude-opus-4-8 или claude-sonnet-4-6; пусто = модель по умолчанию
const CLAUDE_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS || 30 * 60 * 1000);
const STATE_FILE = path.join(__dirname, 'state.json');
const API = `https://api.telegram.org/bot${TOKEN}`;

// Инструменты, которые разрешаем агенту. Хотите ограничить — уберите лишнее
// (например, оставьте только 'Read', 'Bash' без 'Write'/'Edit').
const ALLOWED_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];

// ---------- состояние (offset Telegram + id сессии Claude) ----------
let state = { offset: 0, sessionId: null };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (e) { console.error('state save', e.message); }
}

// ---------- вызовы Telegram API (с ретраями на сетевых сбоях) ----------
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
      if (e.api) throw e;                 // ошибку самого API не ретраим
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, (i + 1) * 2000));
    }
  }
  throw lastErr;
}

async function send(chatId, text) {
  const LIMIT = 3900;                     // лимит Telegram 4096, режем с запасом
  let s = String(text == null ? '' : text);
  if (!s.trim()) s = '(пустой ответ)';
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

// Отправка файла. Claude помечает файлы в ответе строкой:  [[FILE: /путь | подпись]]
async function sendDocument(chatId, filePath, caption) {
  try {
    if (!fs.existsSync(filePath)) { await send(chatId, `⚠️ Файл не найден: ${filePath}`); return; }
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('document', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    if (caption) fd.append('caption', String(caption).slice(0, 1024));
    const res = await fetch(`${API}/sendDocument`, { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) await send(chatId, `⚠️ Не отправил файл: ${data.description || res.status}`);
  } catch (e) { await send(chatId, `⚠️ Ошибка файла: ${e.message}`); }
}
function extractFiles(text) {              // вырезает маркеры [[FILE: ...]] из ответа
  const files = [], kept = [], re = /^\s*\[\[FILE:\s*(.+?)\s*\]\]\s*$/;
  for (const line of String(text == null ? '' : text).split('\n')) {
    const m = line.match(re);
    if (m) { const p = m[1].split('|'); files.push({ path: p[0].trim(), caption: p[1] ? p[1].trim() : '' }); }
    else kept.push(line);
  }
  return { text: kept.join('\n'), files };
}

// Приём входящих файлов: скачиваем в incoming/ и сообщаем Claude путь.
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

// ---------- запуск Claude Code ----------
function runClaude(prompt) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', 'default'];
    if (state.sessionId) args.push('--resume', state.sessionId);   // продолжаем диалог
    if (MODEL) args.push('--model', MODEL);
    args.push('--allowedTools', ...ALLOWED_TOOLS);                 // variadic — строго последним
    const child = spawn('claude', args, { cwd: WORKDIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    const killer = setTimeout(() => child.kill('SIGKILL'), CLAUDE_TIMEOUT_MS);
    child.on('error', e => { clearTimeout(killer); resolve({ text: `Ошибка запуска claude: ${e.message}` }); });
    child.on('close', () => {
      clearTimeout(killer);
      let parsed = null;
      try { parsed = JSON.parse(out.trim()); } catch {}
      if (parsed && typeof parsed.result === 'string') {
        if (parsed.session_id) { state.sessionId = parsed.session_id; saveState(); }
        resolve({ text: (parsed.is_error ? '⚠️ ' : '') + parsed.result });
      } else {
        resolve({ text: `⚠️ Не разобрал ответ claude:\n${(err || out || 'нет вывода').slice(-3000)}` });
      }
    });
  });
}

// ---------- очередь (сессия одна → строго по очереди) ----------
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
    } catch (e) { clearInterval(ticker); await send(chatId, `Ошибка моста: ${e.message}`); }
  }
  busy = false;
}

// ---------- команды ----------
async function handleCommand(chatId, text) {
  const cmd = text.trim().split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
  if (cmd === '/start' || cmd === '/help') {
    await send(chatId, 'Мост к Claude Code 🟢\nПиши сообщение — выполню на сервере.\n\n/new — новый диалог\n/id — твой chat_id\n/status — статус');
    return true;
  }
  if (cmd === '/new') { state.sessionId = null; saveState(); await send(chatId, '🆕 Контекст сброшен.'); return true; }
  if (cmd === '/id') { await send(chatId, `Твой chat_id: ${chatId}`); return true; }
  if (cmd === '/status') { await send(chatId, `Сессия: ${state.sessionId || '(новая)'}\nПапка: ${WORKDIR}\nВ очереди: ${queue.length}`); return true; }
  return false;
}

// ---------- основной цикл ----------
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
      if (!ALLOWED.includes(chatId)) { console.warn(`⛔ отказ chat_id=${chatId}`); continue; }  // чужим не отвечаем

      let fileNote = '';
      if (msg.document || msg.photo || msg.voice) {
        try { const saved = await downloadIncomingFile(msg); if (saved) fileNote = `\n\n[Пользователь прислал файл: ${saved}]`; }
        catch (e) { await send(chatId, `⚠️ Не принял файл: ${e.message}`); }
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

// ---------- старт ----------
(async () => {
  try {
    const me = await tg('getMe', {});
    console.log(`🟢 Запущен как @${me.username}. Белый список: ${ALLOWED.join(', ')}`);
    for (const id of ALLOWED) { try { await tg('sendMessage', { chat_id: id, text: `🟢 Мост к Claude Code запущен. /help` }); } catch {} }
  } catch (e) { console.error('FATAL getMe:', e.message, '— проверьте токен'); process.exit(1); }
  loop();
})();
```

## Шаг 4. Запуск

Пробный запуск прямо в терминале:

```bash
TG_CLAUDE_TOKEN="123456789:AAE..." \
TG_ALLOWED_IDS="ВАШ_CHAT_ID" \
node bridge.js
```

Если всё верно — бот пришлёт «🟢 Мост к Claude Code запущен». Напишите ему «покажи аптайм сервера» — и получите ответ.

Чтобы бот работал постоянно и переживал перезагрузки, держим его под менеджером процессов **PM2**:

```bash
npm install -g pm2

TG_CLAUDE_TOKEN="123456789:AAE..." \
TG_ALLOWED_IDS="ВАШ_CHAT_ID" \
CLAUDE_WORKDIR="/home/youruser/projects" \
pm2 start bridge.js --name claude-bridge

pm2 save
pm2 startup        # выполните команду, которую он подскажет, — автозапуск при ребуте
```

Удобнее вынести переменные в `ecosystem.config.js` или `.env` (не коммитьте токен в git!).

---

## Безопасность — читать обязательно

Этот бот — фактически удалённый доступ к серверу. Отнеситесь серьёзно:

1. **Белый список (`TG_ALLOWED_IDS`) — главная защита.** Без него бот будет выполнять команды от кого угодно. Бот намеренно *молчит* в ответ чужим — чтобы не выдавать своё существование.
2. **Токен — это пароль.** Не публикуйте, не коммитьте в репозиторий. Утёк — отзовите через @BotFather (`/revoke`).
3. **Ограничивайте права.** Не запускайте от `root`, если можно от обычного пользователя. Сузьте `ALLOWED_TOOLS` — например, оставьте только `Read`, `Grep`, `Bash`, убрав `Write`/`Edit`, если правки не нужны.
4. **Это не бот для клиентов.** Он для вас и узкого круга доверенных людей, а не публичный сервис.
5. **Логируйте отказы** — в коде уже есть `console.warn` на чужой chat_id, чтобы видеть попытки доступа.

---

## Возможности и расширения

- **Память диалога.** `--resume` с сохранённым `session_id` держит контекст. `/new` начинает заново.
- **Файлы в обе стороны.** Пришлите боту фото или документ — он скачается в `incoming/`, и агент сможет с ним работать. А чтобы агент прислал файл вам, он добавляет в ответ строку `[[FILE: /путь/к/файлу | подпись]]` — мост её перехватывает и отправляет документом.
- **Индикатор «печатает…».** Пока задача выполняется, бот шлёт `typing` — видно, что он не завис.
- **Длинные ответы** автоматически режутся на части по границам строк.
- **Другие мессенджеры.** Схема универсальна. Для WhatsApp, Max, VK и т. п. меняется только слой «получить сообщение / отправить ответ» — ядро (`runClaude` + очередь + сессия) остаётся тем же. Если у мессенджера нет API бота, можно автоматизировать веб-версию через headless-браузер (но это сложнее и менее стабильно).

---

## Траблшутинг

- **`getUpdates error fetch failed` / бот молчит.** Чаще всего — проблема с IPv6 на VPS. Две строки `setDefaultResultOrder('ipv4first')` и `setDefaultAutoSelectFamily(false)` в начале файла как раз это лечат.
- **`claude: command not found`** в процессе под PM2. PM2 может не видеть PATH — укажите полный путь к `claude` в `spawn(...)` или пропишите PATH в окружении процесса.
- **Долгие задачи обрываются.** Увеличьте `CLAUDE_TIMEOUT_MS`.
- **Несколько копий бота** → ошибка Telegram `409 Conflict` (два процесса тянут `getUpdates`). Держите ровно один экземпляр.

---

## Итог

Получился личный ИИ-инженер в кармане: пишешь в Telegram задачу человеческим языком — он делает её на сервере и отчитывается. Мне это здорово упростило поддержку сервиса: половину мелких дел я теперь закрываю с телефона, не открывая ноутбук.

Главное — не забывать про белый список и здравый смысл с правами. Удачи, и берегите токен 🙂

---

*Статья описывает рабочую схему на базе Claude Code CLI и Telegram Bot API. Код можно свободно использовать и адаптировать под свои задачи.*
