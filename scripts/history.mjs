// Fills the last 30 days of price history once, so the charts are complete from the first day.
// It reads GeckoTerminal from this computer, because that service turns Cloudflare away.
//   npm run history              every asset, takes a few minutes
//   npm run history -- AAPL GOOGL  only these, when one was refused
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { wrangler } from "./run.mjs";

const API = "https://api.geckoterminal.com/api/v2/networks/base", FILE = ".wrangler/history.sql";
const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
const address = (key) => new RegExp(`${key}: "(0x[0-9a-fA-F]{40})"`).exec(read("chain.ts"))[1];
const list = [["ETH", address("weth")], ["cbBTC", address("btc")], ...[...read("stocks.ts").matchAll(/\["([A-Z]+)", ".*?", "(?:stock|etf)", "(0x[0-9a-fA-F]{40})"/g)].map((m) => [m[1], m[2]])];
const only = process.argv.slice(2), wanted = list.filter(([s]) => !only.length || only.some((x) => x.toUpperCase() === s.toUpperCase()));
const wait =(ms) => new Promise((r) => setTimeout(r, ms));
async function get(path) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (r.ok) return r.json();
    if (i === 2 || r.status !== 429) throw new Error(`GeckoTerminal answered ${r.status}`);
    await wait(15_000);
  }
}

const tokens = [];
for (let i = 0; i < wanted.length; i += 25) tokens.push(...(await get(`/tokens/multi/${wanted.slice(i, i + 25).map((x) => x[1]).join(",")}?include=top_pools`)).data);
const now = Math.floor(Date.now() / 1000), rows = [];
for (const [symbol, at] of wanted) {
  const pool = tokens.find((t) => t.attributes.address.toLowerCase() === at.toLowerCase())?.relationships?.top_pools?.data?.[0]?.id?.split("_")[1];
  if (!pool) { console.log(`${symbol}: no pool`); continue; }
  try {
    const d = await get(`/pools/${pool}/ohlcv/hour?limit=720&currency=usd&token=${at}`);
    // Each row starts at its hour and carries the price at the end of it.
    const points = d.data.attributes.ohlcv_list.map((x) => [x[0] + 3600, Number(x[4])]).filter(([ts, p]) => ts <= now && ts > now - 30 * 86_400 && p > 0);
    for (const [ts, p] of points) rows.push(`('${symbol}',${Math.floor(ts)},${p})`);
    console.log(`${symbol}: ${points.length} hours`);
  } catch (e) { console.log(`${symbol}: ${e.message}`); }
  await wait(2000); // the free service allows about 30 requests a minute
}
if (!rows.length) { console.error("Nothing was read."); process.exit(1); }
mkdirSync(".wrangler", { recursive: true });
let sql = readFileSync("schema.sql", "utf8") + "\n";
for (let i = 0; i < rows.length; i += 400) sql += `INSERT OR IGNORE INTO history (symbol, ts, price) VALUES ${rows.slice(i, i + 400).join(",")};\n`;
sql += "DELETE FROM cache WHERE key LIKE 'chart:%' OR key = 'dayago';\n";
writeFileSync(FILE, sql);
wrangler(["d1", "execute", "averent-base-db", "--remote", `--file=${FILE}`, "--yes"], { quiet: true });
rmSync(FILE);
console.log(`Saved ${rows.length} prices.`);
