<div align="center">

# 🤖 Claude Code → Telegram bridge

**Turn a Telegram bot into a remote AI terminal for your server.**
Message the bot in plain language — [Claude Code](https://docs.claude.com/claude-code) does the work on the box and replies in the chat.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-CLI-D97757)](https://docs.claude.com/claude-code)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[🇬🇧 Full guide (EN)](README.en.md) · [🇷🇺 Полный гайд (RU)](README.ru.md)

</div>

---

> ⚠️ **Security first.** This bot runs commands on your server on your behalf. Use an **allowlist** of chat IDs, run it **without root** where possible, narrow `ALLOWED_TOOLS`, and **never publish your bot token**. It stays silent to strangers by design. Details in the [Security](README.en.md#security--please-read) section.

## ✨ What you get

- 💬 **Plain-language ops** — *"how much disk is left?"*, *"show the last nginx errors"*, *"back up the DB and send me the file"*.
- 🧠 **Context kept** — follow up with *"now the same but for yesterday"*; the agent holds the session (`--resume`).
- 📎 **Files both ways** — send a photo/doc to process, or receive a finished file back.
- 🔒 **Allowlist-gated** — replies only to your chat IDs, silent to everyone else.
- ⏳ **Live "typing…"** indicator and automatic splitting of long replies.

## 🗺️ How it works

```
   Telegram                  bridge (Node.js)              Claude Code CLI
  ┌─────────┐   getUpdates  ┌──────────────┐   spawn      ┌──────────────┐
  │  you in │ ────────────► │  long-poll   │ ───────────► │  claude -p   │
  │  a chat │               │  queue       │              │ (on server)  │
  │         │ ◄──────────── │  sendMessage │ ◄─────────── │ JSON answer  │
  └─────────┘               └──────────────┘              └──────────────┘
```

Long-polling (no public webhook needed) → allowlist check → `claude -p` in JSON mode with a saved `session_id` → reply, split to fit Telegram's 4096-char limit. One session ⇒ requests run sequentially through a queue.

## 🚀 Quick start

**Requirements:** a Linux VPS, Node.js 18+, and the [Claude Code CLI](https://docs.claude.com/claude-code) installed & authenticated (`claude -p "hi"` returns a word).

```bash
# 1. get the code
git clone https://github.com/YOUR_USERNAME/claude-telegram-bridge.git
cd claude-telegram-bridge

# 2. create a bot via @BotFather, grab the token
# 3. find your chat_id (message the bot, open https://api.telegram.org/bot<TOKEN>/getUpdates)

# 4. run it
TG_CLAUDE_TOKEN="123456789:AAE..." \
TG_ALLOWED_IDS="YOUR_CHAT_ID" \
node bridge.js
```

Keep it alive across reboots with **PM2**:

```bash
npm install -g pm2
TG_CLAUDE_TOKEN="..." TG_ALLOWED_IDS="..." CLAUDE_WORKDIR="/home/you/projects" \
  pm2 start bridge.js --name claude-bridge
pm2 save && pm2 startup
```

Prefer a `.env` / `ecosystem.config.js` for the variables — see [`.env.example`](.env.example). **Don't commit the token.**

## ⚙️ Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `TG_CLAUDE_TOKEN` | ✅ | — | Telegram bot token from @BotFather |
| `TG_ALLOWED_IDS` | ✅ | — | Comma-separated allowlist of chat IDs |
| `CLAUDE_WORKDIR` | | `$HOME` | Working dir for the agent |
| `CLAUDE_MODEL` | | default | e.g. `claude-opus-4-8`, `claude-sonnet-4-6` |
| `CLAUDE_TIMEOUT_MS` | | `1800000` | Per-task timeout (30 min) |

Bot commands: `/help`, `/new` (reset context), `/id`, `/status`.

## 📖 Full walkthrough

The complete step-by-step guide — with the full annotated source, security notes, extensions and troubleshooting:

- 🇬🇧 **[README.en.md](README.en.md)**
- 🇷🇺 **[README.ru.md](README.ru.md)**

## 📄 License

[MIT](LICENSE) — free to use and adapt.
