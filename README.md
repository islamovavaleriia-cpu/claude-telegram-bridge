# Claude Code → Telegram bridge

A small Node.js bridge that turns a Telegram bot into a remote AI terminal for your server: you message the bot in plain language, [Claude Code](https://docs.claude.com/claude-code) runs the task on the server (bash, file read/edit, scripts) and replies in the chat. Conversation keeps context; files go both ways.

> ⚠️ This bot executes commands on your server. Use an allowlist of chat IDs, limit privileges, and never publish your bot token. See the **Security** section in the article.

## Articles

- 🇬🇧 **English** — [README.en.md](README.en.md)
- 🇷🇺 **Русский** — [README.ru.md](README.ru.md)

Both contain the full walkthrough and the complete `bridge.js` source. The code is free to use and adapt.
