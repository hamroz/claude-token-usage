# token-usage

A Claude Code mod that adds a **Token usage** side panel showing how many tokens you've used, read straight from your local session logs (`~/.claude/projects/**/*.jsonl`). Nothing leaves your machine.

What the panel shows:

- Total tokens for the selected range, split into input, output, cache write and cache read
- A stacked bar chart and a table, per day (7 / 30 days) or per hour (24h)
- Breakdowns by model and by project
- A toggle to leave cache reads out of the totals (they tend to dominate the headline number)
- **Copy as table** (Markdown) and **Export CSV** (saved to `~/Downloads`)

It refreshes every minute and only reads the lines added since the last pass. Responses that were logged more than once are counted once (by message id + request id), so the numbers line up with `ccusage claude daily`. Days are grouped in Europe/Berlin time.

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

The panel opens when a session starts. Run `/token-usage` to open it again. The first open in a session reads your logs from the last 31 days, which can take a little while if you have many GB of them; a progress bar shows how far along it is.

## License

MIT
