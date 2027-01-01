// Tests Averent against the real Base.
// Nothing is signed or sent.
//   npm run verify                       on this computer, before you publish
//   npm run verify -- https://address    the published site, including the AI
import { readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { wrangler } from "./run.mjs";

const PORT = 8799, base = process.argv[2]?.replace(/\/+$/, "") ?? `http://127.0.0.1:${PORT}`, win = process.platform === "win32";
const live = process.argv[2]?.replace(/\/+$/, "");
// The AI needs a Cloudflare sign-in, so the test on this computer runs without it.
const FILE = "wrangler.verify.jsonc";
if (!live) writeFileSync(FILE, readFileSync(process.env.VERIFY_CONFIG ?? "wrangler.jsonc", "utf8").replace(/^\s*"ai":.*\n/m, "").replace(/("STOCK_CLOSED_COUNTRIES":\s*)"[^"]*"/, '$1"XX"'));
const config = ["-c", FILE];
const store = ["--persist-to", ".wrangler/verify"];
let dev = null, log = "";
if (!live) {
  if (spawnSync(process.execPath, ["site/build.mjs"], { stdio: "inherit" }).status !== 0) process.exit(1);
  wrangler(["d1", "execute", "averent-base-db", "--local", "--file=schema.sql", ...store, ...config], { quiet: true });
  dev = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--log-level", "error", ...store, ...config], { shell: win, detached: !win, stdio: ["ignore", "pipe", "pipe"] });
  dev.stdout.on("data", (d) => { log += d; }); dev.stderr.on("data", (d) => { log += d; });
}
const stop = (code) => { if (dev) try { win ? spawnSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"]) : process.kill(-dev.pid); } catch { /* already gone */ } process.exit(code); };

const VIRTUAL = "0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b"; // an everyday Base token, for the scan and swap tests
let failed = 0, skipped = 0;
const show = (ok, name, text = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${text ? `\n      ${text.replace(/\n/g, "\n      ")}` : ""}`); };
const skip = (name, why) => { skipped++; console.log(`SKIP  ${name}\n      ${why}`); };
const call = async (name, args = {}, query = "") => {
  const r = await fetch(`${base}/mcp${query}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const raw = await r.text(), line = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:") && l.includes("jsonrpc"))?.slice(5);
  const m = JSON.parse(line); if (m.error) throw new Error(m.error.message);
  const t = m.result.content[0].text, i = t.lastIndexOf("\n\n{");
  return { text: i < 0 ? t : t.slice(0, i), data: i < 0 ? null : JSON.parse(t.slice(i + 2)), error: !!m.result.isError };
};

try {
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { up = await fetch(`${base}/robots.txt`).then((r) => r.ok, () => false); if (!up) await new Promise((r) => setTimeout(r, 1000)); }
  if (!up) { console.error("The local server did not start.\n" + log); stop(1); }

  let r = await call("chain_status");
  show(!r.error && r.data?.ethUsd > 0, "Connection and ETH price", r.text);
  r = await call("token_info", { token: "cbBTC" }); show(r.data?.symbol === "cbBTC" && r.data.decimals === 8, "cbBTC contract", r.text);
  r = await call("token_info", { token: "USDC" }); show(r.data?.symbol === "USDC" && r.data.decimals === 6, "USDC contract", r.text);
  r = await call("token_info", { token: "NVDAc" }); show(r.data?.symbol === "NVDA" && r.data.decimals === 8, "NVDA stock token contract", r.text);
  r = await call("scan_token", { token: VIRTUAL }); show(!r.error, "Token scan", r.text);

  let list = [];
  for (let i = 0; i < 6; i++) { const d = await fetch(`${base}/api/launches?limit=50&n=${i}`).then((x) => x.json()); list = d.launches ?? []; if (d.error) console.log("      " + d.error); if (list.length >= 5) break; }
  show(list.length > 0, "Clanker launches", list.slice(0, 5).map((l) => `${l.name} (${l.symbol}), paired with ${l.pairSymbol}, creator fee ${l.buyFeePct}%`).join("\n") || "No launch was read. The RPC may refuse log requests. Set your own RPC in .dev.vars as PRIVATE_RPC_URL.");

  // The WETH contract holds plenty of ETH, so it can stand in for a funded wallet in a simulation.
  const wallet = process.env.VERIFY_WALLET ?? "0x4200000000000000000000000000000000000006";
  const trySwap = async (name, to) => { const x = await call("prepare_swap", { from_token: "ETH", to_token: to, amount: "0.0005", wallet, slippage_pct: 10 }); return { ok: !!x.data?.signingUrl, name, text: x.text.replace(/Signing link:.*\n/, "").replace(/It works for.*\n/, ""), data: x.data }; };
  let s = await trySwap("Swap ETH to USDC", "USDC"); show(s.ok, s.name, s.text);
  s = await trySwap("Swap ETH to cbBTC", "cbBTC"); show(s.ok, s.name, s.text);
  s = await trySwap("Swap ETH to VIRTUAL", VIRTUAL); show(s.ok, s.name, s.text);
  {
    // Every stock and ETF whose price is listed must have a sound route for a normal amount of ETH.
    // A pool under $1,000 has no listed price. The slip warns above 3% impact and blocks above 15%.
    const all = ((await fetch(`${base}/api/markets`).then((x) => x.json())).markets ?? []).filter((m) => m.kind !== "crypto" && m.price !== null), bad = []; let at = 0;
    await Promise.all([1, 2, 3, 4].map(async () => { while (at < all.length) { const m = all[at++]; let q; for (let i = 0; i < 3; i++) { q = await fetch(`${base}/api/quote?from=ETH&to=${m.symbol}&amount=0.0127`).then((x) => x.json(), (e) => ({ error: String(e) })); if (q.out) break; } if (!q.out || q.priceImpactPct === null || q.priceImpactPct > 3) bad.push(`${m.symbol}: ${q.out ? `price impact ${q.priceImpactPct}%` : q.error}`); } }));
    show(all.length > 0 && !bad.length, "ETH to every stock and ETF", bad.join("\n") || `${all.length} assets, each with a price impact of 3% or less.`);
  }
  for (const [label, pick] of [["Clanker pool of a new launch", (l) => l.pairSymbol === "ETH"]]) {
    const picks = list.filter(pick).slice(0, 6);
    if (!picks.length) { skip(label, "No recent launch of this kind. Run the test again later."); continue; }
    // A copied ticker is blocked on purpose, so try a few tokens.
    let last; for (const p of picks) { last = await trySwap(label, p.token); if (last.ok) break; }
    show(last.ok, label, last.text);
  }
  // Version 2: stock tokens, baskets and the terminal.
  const api = async (p, b) => { const x = await fetch(`${base}/api/${p}`, b ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : {}); return x.json(); };
  const m = await api("markets"), priced = (m.markets ?? []).filter((x) => x.price !== null);
  show(priced.length > 15, "Market list", m.error ?? `${priced.length} of ${m.markets.length} assets have a price\n${priced.slice(0, 6).map((x) => `${x.symbol} $${x.price}`).join(", ")}`);
  const as = await api("asset?t=NVDA&range=7d"); show(as.price > 0, "NVDA page", as.error ?? `$${as.price}, reference ${as.official ? "$" + as.official.toFixed(2) : "nothing right now"}, ${as.chart.length} chart points`);
  if (as.price && !as.official) console.log("      The reference price feed did not answer. The site works without it, and the gap stays empty.");
  s = await trySwap("Swap ETH to NVDA", "NVDA"); show(s.ok, s.name, s.text);
  const none = []; const todo = (m.markets ?? []).filter((y) => y.kind !== "crypto");
  await Promise.all([1, 2, 3, 4].map(async () => { for (let x; (x = todo.shift()); ) { const q = await api(`quote?from=ETH&to=${x.symbol}&amount=0.01`); if (q.error || q.priceImpactPct > 15) none.push(x.symbol); } }));
  { const thin = (m.markets ?? []).filter((x) => x.price === null).map((x) => x.symbol); if (thin.length) console.log(`NOTE  No listed price, because the pool is very small: ${thin.join(", ")}`); }
  console.log(none.length ? `NOTE  No usable pool right now for: ${none.join(", ")}\n      People can see these prices, and a purchase explains that no pool was found.` : "NOTE  Every stock token on the list has a usable pool.");
  r = await call("prepare_basket", { amount_eth: "0.002", assets: [{ token: "NVDA", weight: 60 }, { token: "USDC", weight: 40 }], wallet, slippage_pct: 10 }); show(!!r.data?.signingUrl, "Basket in one transaction", r.text.replace(/Signing link:.*\n/, ""));
  r = await call("prepare_basket", { amount_eth: "0.004", assets: ["NVDA", "TSLA", "AAPL", "MSFT"].map((token) => ({ token, weight: 25 })), wallet, slippage_pct: 10 }); show(!!r.data?.signingUrl, "Basket of four assets", r.text.replace(/Signing link:.*\n/, ""));
  let t = await api("terminal", { text: "price NVDA" }); show(t.cards?.[0]?.type === "asset", "Terminal command", t.error ?? "price NVDA answered");
  // The NVDA pool always holds NVDA, so it can stand in for a wallet that sells everything.
  t = await api("terminal", { text: "sell all NVDA", wallet: priced.find((x) => x.symbol === "NVDA")?.pool }); show(t.cards?.[0]?.type === "slip" && /NVDA/.test(t.cards[0].data.title), "Sell all", t.cards?.[0]?.data?.title ?? t.cards?.[0]?.text ?? t.error);
  if (live) { t = await api("terminal", { text: "what can you do for me on this chain?" }); show(t.by === "ai" && !!t.say, "Terminal AI", t.say ?? t.error ?? `The AI did not answer: ${JSON.stringify(t.cards?.[0]?.text ?? "")}`); }
  else console.log("NOTE  The AI is tested after publishing: npm run verify -- https://your-address");

  r = await call("prepare_approval", { token: "USDC", spender: "0x1111111111111111111111111111111111111111", amount: "unlimited", wallet }); show(r.data?.verdict === "block", "Unlimited approval is blocked");
  r = await call("prepare_transfer", { to: "0x1111111111111111111111111111111111111111", amount: "0.5", wallet }, "?max=0.01"); show(r.data?.verdict === "block", "Limit in the address is respected");
  await Promise.all(["/", "/terminal", "/markets", "/asset", "/swap", "/basket", "/send", "/check", "/afterhours", "/radar", "/wallet", "/agents", "/activity", "/docs", "/developers", "/status", "/pause", "/privacy", "/terms", "/skill.md"].map(async (p) => { const x = await fetch(base + p); if (!x.ok) show(false, `Page ${p}`, `Status ${x.status}`); }));
  show(true, "All pages open");
} catch (e) { show(false, "The test stopped early", String(e?.message ?? e) + "\n" + log.slice(-800)); }
console.log(`\n${failed ? `${failed} check${failed > 1 ? "s" : ""} failed.` : "Everything works."}${skipped ? ` ${skipped} skipped.` : ""}`);
stop(failed ? 1 : 0);
