# token-usage

A Claude Code mod that adds a **Token usage** side panel showing how many tokens you've used, read straight from your local session logs (`~/.claude/projects/**/*.jsonl`). Nothing leaves your machine.

What the panel shows:

- Total tokens for the selected range, split into input, output, cache write and cache read
- A stacked bar chart and a table, per day (7 / 30 days) or per hour (24h)
- Breakdowns by model and by project
- A toggle to leave cache reads out of the totals (they tend to dominate the headline number)
- **Copy as table** (Markdown) and **Export CSV** (saved to `~/Downloads`)

While the panel is open it refreshes every minute, reading only the lines added since the last pass. Responses that were logged more than once are counted once (by message id + request id), so the numbers line up with `ccusage claude daily`. Days are grouped in Europe/Berlin time.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install token-usage --marketplace hamroz/claude-token-usage
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```bash
claude plugin install token-usage --marketplace hamroz/claude-token-usage
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `hamroz/claude-token-usage`, then **Add plugin**.

## Use

- `/token-usage` opens the panel beside the chat.
- `/token-usage mini` opens it as a small floating widget in the desktop app (total plus the four token types). You can expand it to the full panel and minimize it again.

Nothing runs until you open it, and it only refreshes while it's open. The very first time, it reads your logs from the last 31 days, which can take a little while if you have many GB of them; a progress bar shows how far along it is. What it has read is saved and shared between sessions (in the plugin's own store, about 0.5 MB), so opening it in another project or a new session only reads what was added since.

## License

MIT
