# Averent

The AI terminal for Base (chain ID 8453). Type what you want, read the slip, sign in your own wallet.

**Live:** https://useaverent.xyz · **X:** https://x.com/useaverent

![Averent](site/og.png)

## How it works

1. You type a request, such as `buy $5 of NVDA`.
2. Averent finds a route, checks the transaction and simulates it on the latest block.
3. You get a slip with the amounts, the fee and the results of the checks.
4. You sign it in your own wallet. Averent never holds a key.

## Features

- **Terminal**: commands and everyday language
- **Swaps**: Aero, Uniswap v3, Uniswap v4 and Clanker, including two-step routes through WETH or USDC
- **Baskets**: two to eight assets in one transaction
- **Markets**: Coinbase stock token and ETF prices next to the Chainlink reference price, for the assets that have one
- **Checks**: token scans, look-alike addresses, copied tickers, approvals, permits and hidden instructions in text
- **MCP server**: 19 tools for AI agents at `/mcp`. Agents prepare, the person signs.

## Commands to try

```
price NVDA
buy $5 of ORCL
buy $20 of 60% NVDA + 40% GOOGL
sell all NVDA
check cbBTC
revoke USDC
```

## Run it on your computer

You need [Node.js](https://nodejs.org) 22 or newer.

```
npm install
npm run verify
npm run dev
```

`npm run verify` tests everything against the real Base. It signs nothing and sends nothing.
`npm run dev` opens the site at http://localhost:8787. The AI needs a Cloudflare sign-in.

If the public RPC is busy, create a file named `.dev.vars` with your own:

```
PRIVATE_RPC_URL=https://...
```

## Publish your own

```
npm run setup
npm run history
```

`setup` signs you in to Cloudflare, creates the database, writes its ID to `wrangler.jsonc` and publishes the site. `history` fills the charts with the last 30 days.

| Setting | File | Purpose |
| --- | --- | --- |
| `FEE_WALLET` | `wrangler.jsonc` | Public address that receives the swap fee. Empty means no fee. |
| `FEE_BPS` | `wrangler.jsonc` | Swap fee in basis points. 50 is 0.5%. |
| `STOCK_CLOSED_COUNTRIES` | `wrangler.jsonc` | Countries where Coinbase stock tokens are not offered |
| `url`, `x`, `github`, `telegram` | `site/config.json` | Site address and social links |

Run `npm run deploy` after a change. useaverent.xyz charges a 0.5% swap fee, always shown on the slip.

## Project layout

| Path | Contents |
| --- | --- |
| `src/terminal.ts` | Commands, AI and the guard on AI answers |
| `src/tools.ts` | The 19 tools shared by the terminal, the forms and MCP |
| `src/swap.ts` | Routes and baskets |
| `src/checks.ts`, `src/drafts.ts` | Checks and slips |
| `src/markets.ts`, `src/stocks.ts` | Prices, charts and stock token addresses |
| `src/reads.ts` | Lightweight chain reads for prices |
| `src/launches.ts` | New tokens on Clanker |
| `site/` | Pages, style and browser code. The build writes them to `public/`. |
| `scripts/` | Setup, price history and tests |

Built with TypeScript, viem, Cloudflare Workers, D1 and Workers AI.

Averent is an independent project on Base.

## License

[MIT](LICENSE)
