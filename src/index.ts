import { createMcpHandler } from "@modelcontextprotocol/server";
import { getAddress, parseUnits, type Address, type Hex } from "viem";
import { context, resolveToken, toAddress, UserError, type Env } from "./chain";
import { scanToken, type Policy } from "./checks";
import { cleanUp, loadDraft, recheck, recordSent } from "./drafts";
import { listLaunches, syncLaunches } from "./launches";
import { assetPage, marketRows, RANGES, remember } from "./markets";
import { CLOSED_TEXT, stockByAddress, stocksClosedIn } from "./stocks";
import { answer } from "./terminal";
import { allowances, createServer, feeOf, runTool, walletOverview } from "./tools";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

/** Limits live in the MCP URL: /mcp?wallet=0x…&max=0.05&strict=1&to=0x…,0x… */
export function readPolicy(url: URL): Policy {
  const q = url.searchParams;
  const address = (v: string, label: string): Address => toAddress(v, label);
  const wallet = q.get("wallet"), max = q.get("max"), to = q.get("to");
  // A limit that cannot be read must stop the request, not disappear quietly.
  if (max !== null && !/^\d{1,9}(\.\d{1,18})?$/.test(max)) throw new UserError("The max limit in your MCP URL is not a number. Make a new URL on the Agents page.");
  return {
    wallet: wallet ? address(wallet, "The wallet in your MCP URL") : null,
    maxEth: max !== null ? parseUnits(max, 18) : null,
    strict: q.get("strict") === "1",
    recipients: to ? to.split(",").filter(Boolean).slice(0, 20).map((x) => address(x, "A recipient in your MCP URL")) : [],
  };
}

const json = (data: unknown, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache } });

async function limited(env: Env, request: Request, scope: string): Promise<boolean> {
  if (!env.RATE) return false;
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return !(await env.RATE.limit({ key: `${scope}:${ip}` })).success;
}

const memory = new Map<string, { until: number; body: Promise<string> }>();
/** Keeps an answer for a few seconds, so many visitors cost one read. */
async function cached(url: URL, seconds: number, make: () => Promise<unknown>): Promise<Response> {
  const key = url.pathname + url.search;
  let hit = memory.get(key);
  if (!hit || hit.until < Date.now()) {
    if (memory.size > 300) memory.clear();
    hit = { until: Date.now() + seconds * 1000, body: make().then((d) => JSON.stringify(d)) };
    memory.set(key, hit);
    hit.body.catch(() => memory.delete(key));
  }
  return new Response(await hit.body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/** Forms on the website may use these tools. */
const FORMS = new Set(["prepare_swap", "prepare_transfer", "prepare_basket", "prepare_revoke", "prepare_wrap"]);

async function api(request: Request, env: Env, url: URL): Promise<Response> {
  if (await limited(env, request, "api")) return json({ error: "Too many requests. Wait a minute and try again." }, 429);
  const c = context(env), path = url.pathname.slice(4), q = url.searchParams, post = request.method === "POST";
  const country = (request.cf?.country as string | undefined) ?? null;
  const body = async <T>() => { try { return (await request.json()) as T; } catch { throw new UserError("The request was not valid JSON."); } };

  if (path === "/status") {
    return cached(url, 6, async () => {
      const [block, saved] = await Promise.all([
        c.client.getBlock().catch(() => null), env.DB.prepare("SELECT value FROM cursors WHERE name = 'launches'").first<{ value: number }>().catch(() => null)]);
      const age = block ? Math.max(0, Math.round(Date.now() / 1000 - Number(block.timestamp))) : null;
      const token = (env.TOKEN_ADDRESS ?? "").trim();
      return { rpc: !!block, block: block ? Number(block.number) : null, blockAgeSeconds: age, launchIndexBlock: saved?.value ?? null, feePct: (feeOf(c)?.bps ?? 0) / 100, token: /^0x[0-9a-fA-F]{40}$/.test(token) ? { address: token, symbol: (env.TOKEN_SYMBOL ?? "").trim() || null } : null };
    });
  }

  if (path === "/decisions") {
    const verdict = q.get("verdict"), before = Number(q.get("before")) || Number.MAX_SAFE_INTEGER;
    const filter = verdict === "pass" || verdict === "warn" || verdict === "block";
    const [rows, counts] = await env.DB.batch([
      env.DB.prepare(`SELECT id, created_at, verdict, title, wallet, target, reason, tx_hash FROM decisions WHERE id < ? ${filter ? "AND verdict = ?" : ""} ORDER BY id DESC LIMIT 25`).bind(...(filter ? [before, verdict] : [before])),
      env.DB.prepare("SELECT verdict, COUNT(*) AS n, COUNT(tx_hash) AS onchain FROM decisions GROUP BY verdict"),
    ]);
    const n = { pass: 0, warn: 0, block: 0, onchain: 0 } as Record<string, number>;
    for (const r of counts.results as { verdict: string; n: number; onchain: number }[]) { n[r.verdict] = r.n; n.onchain += r.onchain; }
    return json({ decisions: rows.results, counts: n });
  }

  if (path === "/launches") {
    return cached(url, 15, async () => {
      // The list answers from the database at once. New launches are read after the answer (see fetch below).
      let synced = !!(await env.DB.prepare("SELECT 1 AS ok FROM launches LIMIT 1").first());
      if (!synced) synced = await syncLaunches(c, 4).then(() => true, (e) => { console.error(e); return false; });
      const rows = await listLaunches(c, { limit: Math.min(50, Math.max(1, Number(q.get("limit")) || 30)), pair: q.get("pair") ?? undefined, search: q.get("search")?.slice(0, 40) || undefined });
      return { launches: rows, synced };
    });
  }

  if (path === "/scan") {
    return cached(url, 30, async () => {
      const t = await resolveToken(c, q.get("token") ?? "");
      if (t.native) throw new UserError("ETH is the gas token. Paste a token contract address instead.");
      const s = await scanToken(c, t);
      return { address: t.address, name: t.name, symbol: t.symbol, level: s.level, signals: s.signals, supply: s.supply, launchStatus: s.launchStatus };
    });
  }

  if (path === "/markets") return cached(url, 20, async () => { const m = await marketRows(c); return { markets: m.rows, ts: m.ts }; });

  if (path === "/asset") {
    const range = q.get("range") ?? "7d";
    if (!(range in RANGES)) throw new UserError("Choose 24h, 7d or 30d.");
    const a = await assetPage(c, (q.get("t") ?? "").slice(0, 12), range as keyof typeof RANGES);
    return json({ ...a, closed: a.kind !== "crypto" && stocksClosedIn(c, country) });
  }

  if (path === "/quote") {
    const r = await runTool(c, url.origin, { wallet: null, maxEth: null, strict: false, recipients: [] }, "swap_quote", { from_token: q.get("from") ?? "", to_token: q.get("to") ?? "", amount: q.get("amount") ?? "" });
    return json(r.data);
  }

  // Check anything: a token, a transaction or a message.
  if (path === "/check") {
    const text = String(post ? (await body<{ text: string }>()).text ?? "" : q.get("q") ?? "").slice(0, 20_000).trim();
    if (!text) throw new UserError("Paste something to check first.");
    const none = { wallet: null, maxEth: null, strict: false, recipients: [] };
    if (/^0x[0-9a-fA-F]{64}$/.test(text)) { const r = await runTool(c, url.origin, none, "explain_transaction", { hash: text }); return json({ kind: "transaction", text: r.text, ...r.data }); }
    if (/^0x[0-9a-fA-F]{40}$/.test(text) || /^\$?[A-Za-z.]{1,7}$/.test(text)) {
      const t = await resolveToken(c, text);
      if (t.native) throw new UserError("ETH is the gas token. Paste a token, a transaction or a message instead.");
      const r = await runTool(c, url.origin, none, "scan_token", { token: t.address });
      return json({ kind: "token", name: t.name, symbol: t.symbol, stock: !!stockByAddress(c, t.address), ...r.data });
    }
    const r = await runTool(c, url.origin, none, "check_text", { text });
    return json({ kind: "message", ...r.data });
  }

  if (path === "/prepare" && post) {
    const b = await body<{ tool: string; wallet: string; args: Record<string, unknown> }>();
    if (!FORMS.has(b.tool)) throw new UserError("That form does not exist.");
    const args = b.args ?? {}, wants = [args.to_token, ...(Array.isArray(args.assets) ? args.assets.slice(0, 8).map((x: any) => x?.token) : [])].filter((x): x is string => typeof x === "string");
    if (stocksClosedIn(c, country)) for (const t of wants) { const k = await resolveToken(c, t); if (stockByAddress(c, k.address)) throw new UserError(CLOSED_TEXT); }
    const r = await runTool(c, url.origin, { wallet: toAddress(String(b.wallet ?? ""), "Wallet"), maxEth: null, strict: false, recipients: [] }, b.tool, Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "number" && k !== "slippage_pct" ? String(v) : v])));
    return json(r.data);
  }

  if (path === "/terminal" && post) {
    if (env.RATE_AI && !(await env.RATE_AI.limit({ key: request.headers.get("cf-connecting-ip") ?? "local" })).success) return json({ error: "That was a lot of requests at once. Give it a minute." }, 429);
    const b = await body<{ text: string; wallet?: string; history?: { me: boolean; t: string }[] }>(), text = String(b.text ?? "").trim().slice(0, 2000);
    if (!text) throw new UserError("Type something first.");
    const history = (Array.isArray(b.history) ? b.history : []).slice(-6).map((h) => ({ me: !!h?.me, t: String(h?.t ?? "").slice(0, 400) })).filter((h) => h.t);
    const policy: Policy = { wallet: b.wallet ? toAddress(String(b.wallet), "Wallet") : null, maxEth: null, strict: false, recipients: [] };
    return json(await answer({ c, origin: url.origin, policy, country }, text, history));
  }

  if (path === "/wallet") return json(await walletOverview(c, toAddress(q.get("address") ?? "", "Wallet")));

  if (path === "/allowances") {
    const w = toAddress(q.get("address") ?? "", "Wallet"), t = await resolveToken(c, q.get("token") ?? "");
    if (t.native) throw new UserError("ETH has no allowances. Paste a token contract address instead.");
    return json({ token: { address: t.address, symbol: t.symbol }, allowances: await allowances(c, w, t) });
  }

  if (path === "/pause") {
    if (!post) {
      const w = toAddress(q.get("address") ?? "", "Wallet");
      return json({ paused: !!(await env.DB.prepare("SELECT 1 FROM pauses WHERE wallet = ?").bind(w.toLowerCase()).first()) });
    }
    const b = await body<{ wallet: string; action: string; issued: string; signature: string }>();
    const wallet = toAddress(String(b.wallet ?? ""), "Wallet");
    if (b.action !== "pause" && b.action !== "resume") throw new UserError("Choose pause or resume.");
    const age = Date.now() - Date.parse(String(b.issued));
    if (!(age > -60_000 && age < 10 * 60_000)) throw new UserError("This request is too old. Sign it again.");
    const message = pauseMessage(url.host, b.action, wallet, b.issued);
    const ok = await c.client.verifyMessage({ address: wallet, message, signature: String(b.signature) as Hex }).catch(() => false);
    if (!ok) throw new UserError("The signature does not belong to this wallet.");
    // Each signature works once, so an old one cannot undo a newer choice.
    const last = await env.DB.prepare("SELECT value FROM cursors WHERE name = ?").bind(`pause:${wallet.toLowerCase()}`).first<{ value: number }>();
    if (last && Date.parse(b.issued) <= last.value) throw new UserError("This request was already used. Sign it again.");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO cursors (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").bind(`pause:${wallet.toLowerCase()}`, Date.parse(b.issued)),
      b.action === "pause"
        ? env.DB.prepare("INSERT OR REPLACE INTO pauses (wallet, paused_at) VALUES (?, ?)").bind(wallet.toLowerCase(), Math.floor(Date.now() / 1000))
        : env.DB.prepare("DELETE FROM pauses WHERE wallet = ?").bind(wallet.toLowerCase()),
    ]);
    return json({ paused: b.action === "pause" });
  }

  const m = /^\/slips\/([A-Za-z0-9]+)(\/check|\/sent)?$/.exec(path);
  if (m) {
    if (m[2] === "/check") return json(await recheck(c, m[1], country));
    if (m[2] === "/sent") {
      if (!post) return json({ error: "Use POST." }, 405);
      return json(await recordSent(c, m[1], String((await body<{ hash: string }>()).hash ?? "")));
    }
    const s = await loadDraft(c, m[1]);
    return json({ ...s.draft, status: s.status, txHash: s.txHash, now: Math.floor(Date.now() / 1000) });
  }
  return json({ error: "Not found." }, 404);
}

export const pauseMessage = (host: string, action: string, wallet: string, issued: string) =>
  `Averent (${host})\n\nAction: ${action} this wallet\nWallet: ${getAddress(wallet)}\nIssued: ${issued}\n\nThis signature is free and moves no funds.`;

/** True for one visit at a time, at most once per `every` seconds. */
async function myTurn(env: Env, name: string, every: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const turn = await env.DB.prepare("INSERT INTO cursors (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = ?2 WHERE value <= ?3").bind(name, now, now - every).run();
  return turn.meta.changes > 0;
}
/** Runs after the answer was sent: writes down prices, reads new launches and clears old rows. */
async function upkeep(env: Env, every: number): Promise<void> {
  const c = context(env), log = (e: unknown) => console.error(e);
  await Promise.all([
    myTurn(env, "upkeep", every).then((ok) => (ok ? Promise.all([remember(c).catch(log), cleanUp(c).catch(log)]) : null)).catch(log),
    myTurn(env, "reading", 20).then((ok) => (ok ? syncLaunches(c, 6) : null)).catch(log),
  ]);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (await limited(env, request, "mcp")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests. Wait a minute and try again." } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "60", ...CORS } });
      }
      let policy: Policy;
      try { policy = readPolicy(url); } catch (e) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32602, message: e instanceof UserError ? e.message : "The MCP URL could not be read." } }), { status: 400, headers: { "content-type": "application/json", ...CORS } });
      }
      const c = context(env);
      const res = await createMcpHandler(() => createServer(c, url.origin, policy)).fetch(request);
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
      return out;
    }

    if (url.pathname.startsWith("/s/")) {
      const page = await env.ASSETS.fetch(new Request(new URL("/sign", url), { headers: request.headers }));
      const out = new Response(page.body, page);
      out.headers.set("cache-control", "no-store");
      out.headers.set("referrer-policy", "no-referrer");
      out.headers.set("x-robots-tag", "noindex");
      out.headers.set("content-security-policy", "frame-ancestors 'none'");
      return out;
    }

    // Every page asks for the status, so visits keep prices and launches fresh without a timer.
    if (url.pathname === "/api/status" || url.pathname === "/api/launches") ctx.waitUntil(upkeep(env, 300));
    if (url.pathname.startsWith("/api/")) {
      try { return await api(request, env, url); } catch (e) {
        if (e instanceof UserError) return json({ error: e.message }, 400);
        console.error(e);
        return json({ error: "Base did not answer in time. Try again in a moment." }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(upkeep(env, 60));
  },
} satisfies ExportedHandler<Env>;


