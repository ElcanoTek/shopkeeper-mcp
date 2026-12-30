# Shopkeeper MCP

AI agents are good at talking about business and bad at arithmetic. Shopkeeper gives yours a calculator, so your margins, ad budgets and book covers come from real math instead of a confident guess.

It runs on your own computer. There is no account, no API key and nothing to pay for. The server never uses the network, never writes files and has no npm dependencies.

Shopkeeper is part of [Concepción](https://concepcion.ai), a free guide to starting a business with AI agents.

## What it can do

| Tool | What you can ask |
| --- | --- |
| `unit_economics` | "I sell a candle for $28 and it costs me $9 to make. What do I keep on Etsy?" |
| `ad_test_budget` | "I make $18 per order. Is a $200 ad test worth it at 60¢ a click?" |
| `book_cover_dimensions` | "How big is the full cover for a 6 x 9 paperback with 240 cream pages?" |
| `build_utm_url` | "Make a tracking link for my spring newsletter." |
| `prelaunch_audit` | "Am I ready to launch?" |

## Set it up

You need [Node.js](https://nodejs.org) 20 or newer. Pick your app below.

> **Before the first npm release**, or if you prefer to run from source: `git clone https://github.com/ElcanoTek/shopkeeper-mcp.git`, then in any example use the command `node` with one argument, the full path to `bin/shopkeeper-mcp.mjs`, in place of `npx -y github:ElcanoTek/shopkeeper-mcp`.

`npx` uses the network to download the package. Once it is running, the server does not.

### Claude Desktop

Open Settings → Developer → Edit Config, add this to `claude_desktop_config.json`, then restart the app:

```json
{
  "mcpServers": {
    "shopkeeper": {
      "command": "npx",
      "args": ["-y", "github:ElcanoTek/shopkeeper-mcp"]
    }
  }
}
```

### Claude Code

```sh
claude mcp add --scope user shopkeeper -- npx -y github:ElcanoTek/shopkeeper-mcp
```

### Codex

```sh
codex mcp add shopkeeper -- npx -y github:ElcanoTek/shopkeeper-mcp
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.shopkeeper]
command = "npx"
args = ["-y", "github:ElcanoTek/shopkeeper-mcp"]
```

### Antigravity

```sh
agy mcp add shopkeeper -- npx -y github:ElcanoTek/shopkeeper-mcp
```

Or add this to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "shopkeeper": {
      "command": "npx",
      "args": ["-y", "github:ElcanoTek/shopkeeper-mcp"]
    }
  }
}
```

### Crush

Add this line to `~/.config/crush/crushrc`:

```sh
mcp add shopkeeper --type stdio --command npx --args -y github:ElcanoTek/shopkeeper-mcp
```

Or, if you use the older `crush.json`:

```json
{
  "mcp": {
    "shopkeeper": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:ElcanoTek/shopkeeper-mcp"]
    }
  }
}
```

### Hermes

Add this to `~/.hermes/config.yaml`, then run `/reload-mcp` in a chat:

```yaml
mcp_servers:
  shopkeeper:
    command: "npx"
    args: ["-y", "github:ElcanoTek/shopkeeper-mcp"]
```

### OpenClaw

```sh
openclaw mcp add shopkeeper --command npx --arg -y --arg github:ElcanoTek/shopkeeper-mcp
```

## Where the numbers come from

**Fees** are US rates, last checked in December 2026. They change, so compare them with your own account.

| Preset | Fee per sale |
| --- | --- |
| `stripe_us` | 2.9% + $0.30 |
| `polar` | 4% + $0.40, only for accounts created before 27 May 2026. [Newer accounts](https://polar.sh/docs/merchant-of-record/fees) on the free plan pay 5% + $0.50, so use `custom`. |
| `shopify_basic` | 2.9% + $0.30 |
| `etsy` | 6.5% + 3% + $0.25, plus a $0.20 listing fee |
| `custom` | Your own percent and fixed fee |

**Book covers are estimates.** Always download your printer's template for your exact book and match it before you order.

| Paper | Inches per page | Based on |
| --- | --- | --- |
| `white_60lb` | 0.002252 | [KDP white paper](https://kdp.amazon.com/help/topic/G201953020) |
| `cream_60lb` | 0.0025 | [KDP cream paper](https://kdp.amazon.com/help/topic/G201953020) |
| `coated_80lb` | 0.002252 | [Lulu's 444 pages per inch](https://help.api.lulu.com/en/support/solutions/articles/64000254616-how-is-spine-width-calculated-) |

Paperbacks get a 0.125 in bleed on each outer edge. Hardcovers get a 0.591 in wrap instead, plus allowances for the boards. Printers do not agree on hardcover sizes, so treat those as a rough guide.

**Ad stop-loss** is three times your break-even cost per customer, or your whole budget if that is smaller. If your ads were breaking even, you would spend that much without a single order only about 5% of the time.

Shopkeeper does math. It does not give legal, tax or financial advice, and it cannot spend your money.

## For developers

```sh
node --test tests/*.test.mjs
```

It speaks MCP over stdio, one JSON message per line. It supports the stateless 2026-07-28 protocol and the older `initialize` handshake back to 2024-11-05. See [AGENTS.md](AGENTS.md) before you change anything.

## License

[MIT](LICENSE)
