import { parseAbi, type Address } from "viem";
import { abi, ETH, same, UserError, type Ctx } from "./chain";
import { stocks, stockBySymbol, type Stock } from "./stocks";
import { findPayWith, v4Prices, type PayWith } from "./swap";

const DEX = "https://api.dexscreener.com", GECKO = "https://api.geckoterminal.com/api/v2", HOOD = "https://api.robinhood.com/rhj";
const now = () => Math.floor(Date.now() / 1000);
const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) && x !== null && x !== "" ? n : null; };

async function getJson(c: Ctx, url: string): Promise<any> {
  // Test only: one local server answers for all three price services.
  const target = c.env.DATA_TEST_URL ? c.env.DATA_TEST_URL + "?u=" + encodeURIComponent(url) : url;
  const r = await fetch(target, { headers: { accept: "application/json", "user-agent": "averent" }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

/** Answers kept in the database, so many visitors cost one request. Old answers are used when a service is down. */
export async function kept<T>(c: Ctx, key: string, seconds: number, make: () => Promise<T>): Promise<{ data: T; ts: number }> {
  const row = await c.env.DB.prepare("SELECT ts, body FROM cache WHERE key = ?").bind(key).first<{ ts: number; body: string }>();
  if (row && row.ts > now() - seconds) return { data: JSON.parse(row.body), ts: row.ts };
  try {
    const data = await make(), ts = now();
    await c.env.DB.prepare("INSERT INTO cache (key, ts, body) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body").bind(key, ts, JSON.stringify(data)).run();
    return { data, ts };
  } catch (e) {
    if (row && row.ts > now() - 86_400) return { data: JSON.parse(row.body), ts: row.ts };
    throw e;
  }
}

export interface Row { symbol: string; name: string; kind: "stock" | "etf" | "crypto"; address: string; price: number | null; change24h: number | null; volume24h: number | null; liquidity: number | null; pool: string | null; official: number | null; gapPct: number | null; halted: boolean; payWith?: PayWith }
interface Official { price: number; halted: boolean; ts: number }

async function official(c: Ctx, symbol: string): Promise<Official | null> {
  const q = (await getJson(c, `${HOOD}/prices/${symbol}`))?.quotes?.[0];
  const bid = num(q?.tokenBid) ?? num(q?.bid), ask = num(q?.tokenAsk) ?? num(q?.ask);
  if (!bid || !ask) return null;
  return { price: (bid + ask) / 2, halted: q.isTradingHalt === true, ts: Math.floor(Date.parse(q.generatedAt) / 1000) || now() };
}

/** Robinhood's own price for one stock token, at most 30 seconds old. */
export async function officialPrice(c: Ctx, symbol: string): Promise<Official | null> {
  return kept(c, "hood:" + symbol, 30, () => official(c, symbol)).then((x) => x.data, () => null);
}

/** Runs from the timer: reads Robinhood's price for the whole list. */
export async function syncOfficial(c: Ctx): Promise<number> {
  const list = stocks(c), out: Record<string, Official> = {};
  for (let i = 0; i < list.length; i += 6) {
    await Promise.all(list.slice(i, i + 6).map(async (s) => { const o = await official(c, s.symbol).catch(() => null); if (o) out[s.symbol] = o; }));
  }
  if (Object.keys(out).length) await c.env.DB.prepare("INSERT INTO cache (key, ts, body) VALUES ('official', ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body").bind(now(), JSON.stringify(out)).run();
  return Object.keys(out).length;
}

type Best = Record<string, { p: number | null; c?: number | null; v?: number | null; l: number | null; a?: string }>;

async function fromDex(c: Ctx, addresses: string[]): Promise<Best> {
  const pairs = await getJson(c, `${DEX}/tokens/v1/robinhood/${addresses.join(",")}`);
  if (!Array.isArray(pairs) || !pairs.length) throw new Error("no pairs");
  const best: Best = {};
  for (const p of pairs) {
    const base = String(p?.baseToken?.address ?? "").toLowerCase(), liq = num(p?.liquidity?.usd) ?? 0;
    if (!best[base] || liq > (best[base].l ?? 0)) best[base] = { p: num(p.priceUsd), c: num(p.priceChange?.h24), v: num(p.volume?.h24), l: liq, a: String(p.pairAddress ?? "") };
    // ETH is usually the other side of a pool, so its price comes from the ratio.
    const quote = String(p?.quoteToken?.address ?? "").toLowerCase();
    if (same(quote, c.a.weth) && num(p.priceUsd) && num(p.priceNative) && (!best._eth || liq > (best._eth.l ?? 0))) best._eth = { p: num(p.priceUsd)! / num(p.priceNative)!, l: liq };
  }
  return best;
}

/** The same numbers from GeckoTerminal. DexScreener often turns away Cloudflare's shared addresses. */
async function fromGecko(c: Ctx, addresses: string[]): Promise<Best> {
  const d = await getJson(c, `${GECKO}/networks/robinhood/tokens/multi/${addresses.join(",")}?include=top_pools`);
  if (!Array.isArray(d?.data) || !d.data.length) throw new Error("no tokens");
  const pools = new Map<string, any>((d.included ?? []).map((x: any) => [x.id, x])), best: Best = {};
  for (const t of d.data) {
    const pool = pools.get(t?.relationships?.top_pools?.data?.[0]?.id), at = pool?.attributes;
    // The 24-hour change belongs to the first token of the pool, so it is left empty for the other one.
    const first = pool?.relationships?.base_token?.data?.id === t.id;
    best[String(t?.attributes?.address ?? "").toLowerCase()] = { p: num(t?.attributes?.price_usd), c: first ? num(at?.price_change_percentage?.h24) : null, v: num(at?.volume_usd?.h24), l: num(at?.reserve_in_usd) ?? 0, a: String(at?.address ?? "") };
  }
  return best;
}

const V3 = parseAbi([
  "function factory() view returns (address)",
  "function getPool(address a, address b, uint24 fee) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 cardinality, uint16 next, uint8 feeProtocol, bool unlocked)",
]);
interface Pool { token: string; quote: Address; pool: Address }

/** What each pool holds of its paying side, and the price it shows. Every listed asset has 18 decimals. */
async function readPools(c: Ctx, pools: Pool[]) {
  const r = await c.client.multicall({ batchSize: 0, contracts: pools.flatMap((p) => [
    { address: p.pool, abi: V3, functionName: "slot0" }, { address: p.quote, abi: abi.erc20, functionName: "balanceOf", args: [p.pool] }]) as any });
  return pools.flatMap((p, i) => {
    const slot = r[2 * i], held = r[2 * i + 1], usd = same(p.quote, c.a.usdg), digits = usd ? 6 : 18;
    if (slot.status !== "success" || held.status !== "success") return [];
    const root = Number((slot.result as any)[0]) / 2 ** 96, ratio = root * root;
    if (!ratio) return [];
    return [{ ...p, usd, price: (BigInt(p.token) < BigInt(p.quote) ? ratio : 1 / ratio) * 10 ** (18 - digits), held: Number(held.result) / 10 ** digits }];
  });
}
type PoolState = Awaited<ReturnType<typeof readPools>>[number];
const deepest = (list: PoolState[]) => list.reduce<PoolState | null>((m, x) => (!m || x.held > m.held ? x : m), null);

/** Straight from the Uniswap pools, for when both price services are busy. It has no 24-hour volume. */
async function fromChain(c: Ctx, addresses: string[]): Promise<Best> {
  // Finding the pools takes many reads, so the two deepest per asset are remembered for a day.
  const { data: pools } = await kept(c, "pools", 86_400, async () => {
    const factory = await c.client.readContract({ address: c.a.v3Quoter, abi: V3, functionName: "factory" });
    const asks = addresses.flatMap((token) => [c.a.usdg, c.a.weth].filter((q) => !same(q, token)).flatMap((quote) => [100, 500, 3000, 10000].map((fee) => ({ token, quote, fee }))));
    const r = await c.client.multicall({ batchSize: 0, contracts: asks.map((x) => ({ address: factory, abi: V3, functionName: "getPool" as const, args: [x.token as Address, x.quote, x.fee] as const })) });
    const all = await readPools(c, asks.flatMap(({ token, quote }, i) => (r[i].status === "success" && !same(r[i].result as string, ETH) ? [{ token, quote, pool: r[i].result as Address }] : [])));
    const eth = deepest(all.filter((x) => same(x.token, c.a.weth)))?.price;
    if (!eth) throw new Error("no pools");
    const worth = (x: PoolState) => x.held * (x.usd ? 1 : eth);
    return addresses.flatMap((t) => all.filter((x) => x.token === t).sort((x, y) => worth(y) - worth(x)).slice(0, 2)).map(({ token, quote, pool }): Pool => ({ token, quote, pool }));
  });
  const state = await readPools(c, pools), eth = deepest(state.filter((x) => same(x.token, c.a.weth)))?.price, best: Best = {};
  if (!eth) throw new Error("no ETH price on chain");
  for (const x of state) {
    const unit = x.usd ? 1 : eth, key = x.token.toLowerCase(), l = 2 * x.held * unit;
    // A nearly empty pool can show any price.
    if (l > 1000 && (!best[key] || l > (best[key].l ?? 0))) best[key] = { p: Number((x.price * unit).toPrecision(7)), l, a: x.pool };
  }
  // Some assets, such as ORCL, trade only in a v4 pool.
  const rest = addresses.filter((a) => !best[a.toLowerCase()]) as Address[];
  if (rest.length) for (const [key, p] of Object.entries(await v4Prices(c, rest).catch(() => ({} as Record<string, number>)))) best[key] = { p, l: null };
  return best;
}

const VOLUME_AGE = 2 * 3600;
/** Both price services often turn away Cloudflare, and the chain has no volume, nor the liquidity of a v4 pool. The last real figures of each asset stay until a service answers again. */
async function keepVolume(c: Ctx, best: Best): Promise<Best> {
  const row = await c.env.DB.prepare("SELECT body FROM cache WHERE key = 'volume'").first<{ body: string }>();
  const saved: Record<string, { v: number; l?: number | null; a?: string; ts: number }> = row ? JSON.parse(row.body) : {};
  let fresh = false;
  for (const [key, x] of Object.entries(best)) {
    if (typeof x.v === "number") { saved[key] = { v: x.v, l: x.l, a: x.a, ts: now() }; fresh = true; }
    else if (saved[key] && saved[key].ts > now() - VOLUME_AGE) { x.v = saved[key].v; x.l ??= saved[key].l ?? null; x.a ??= saved[key].a; }
  }
  if (fresh) await c.env.DB.prepare("INSERT INTO cache (key, ts, body) VALUES ('volume', ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body").bind(now(), JSON.stringify(saved)).run();
  const missing = Object.entries(saved).filter(([key, x]) => !best[key] && x.ts > now() - VOLUME_AGE).map(([key, x]) => [key, { p: null, v: x.v, l: x.l ?? null, a: x.a }]);
  return { ...best, ...Object.fromEntries(missing) };
}

interface Ways { next: number; seen: Record<string, PayWith> }
const readWays = async (c: Ctx): Promise<Ways> => {
  const row = await c.env.DB.prepare("SELECT body FROM cache WHERE key = 'paywith'").first<{ body: string }>();
  return row ? JSON.parse(row.body) : { next: 0, seen: {} };
};
/** Checks six assets at a time for a pool that takes ETH or USDG. The timer goes round the list; a visit only fills in a list that is not complete yet. */
export async function syncPayWith(c: Ctx, onlyMissing = false): Promise<void> {
  const all = [c.a.pons, ...stocks(c).map((s) => s.address)] as Address[], b = await readWays(c);
  // Starting at a different place each time keeps one unanswered asset from holding up the rest.
  const turn = now() % all.length, part = onlyMissing ? [...all.slice(turn), ...all.slice(0, turn)].filter((a) => !(a.toLowerCase() in b.seen)).slice(0, 6) : Array.from({ length: Math.min(6, all.length) }, (_, i) => all[(b.next + i) % all.length]);
  if (!part.length) return;
  Object.assign(b.seen, await findPayWith(c, part));
  if (!onlyMissing) b.next = (b.next + part.length) % all.length;
  await c.env.DB.prepare("INSERT INTO cache (key, ts, body) VALUES ('paywith', ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body").bind(now(), JSON.stringify(b)).run();
}

/** Runs from the timer: writes down one price per asset every 15 minutes, for the charts and the 24-hour change. */
export async function remember(c: Ctx): Promise<void> {
  const { rows, ts } = await marketRows(c), slot = Math.floor(ts / 900) * 900, add = c.env.DB.prepare("INSERT OR IGNORE INTO history (symbol, ts, price) VALUES (?,?,?)");
  if (ts < now() - 900) return; // an old answer is not a new price
  await c.env.DB.batch([...rows.filter((r) => r.price).map((r) => add.bind(r.symbol, slot, r.price)), c.env.DB.prepare("DELETE FROM history WHERE ts < ?").bind(now() - 31 * 86_400)]);
}

export async function marketRows(c: Ctx): Promise<{ rows: Row[]; ts: number }> {
  const list: (Stock | { symbol: string; name: string; kind: "crypto"; address: string })[] = [
    { symbol: "ETH", name: "Ether", kind: "crypto", address: c.a.weth }, { symbol: "PONS", name: "Pons", kind: "crypto", address: c.a.pons }, ...stocks(c)];
  const [m, saved, before, pools] = await Promise.all([
    kept(c, "dex", 30, () => { const at = list.map((x) => x.address); return fromDex(c, at).catch(() => fromGecko(c, at)).catch(() => fromChain(c, at)).then((x) => keepVolume(c, x)); }),
    c.env.DB.prepare("SELECT body FROM cache WHERE key = 'official'").first<{ body: string }>(),
    // SQLite takes the price from the row that holds the highest ts.
    kept(c, "dayago", 300, async () => (await c.env.DB.prepare("SELECT symbol, price, MAX(ts) AS ts FROM history WHERE ts BETWEEN ? AND ? GROUP BY symbol").bind(now() - 90_000, now() - 86_400).all<{ symbol: string; price: number }>()).results).then((x) => x.data, () => []),
    readWays(c),
  ]);
  const old = new Map(before.map((x) => [x.symbol, x.price]));
  const hood: Record<string, Official> = saved ? JSON.parse(saved.body) : {};
  const rows = list.map((x): Row => {
    const d = m.data[x.address.toLowerCase()], o = hood[x.symbol] ?? null;
    const price = d?.p ?? (x.symbol === "ETH" ? m.data._eth?.p ?? null : null);
    return { symbol: x.symbol, name: x.name, kind: x.kind, address: x.symbol === "ETH" ? ETH : x.address, price, change24h: d?.c ?? (price && old.get(x.symbol) ? Math.round((price / old.get(x.symbol)! - 1) * 10_000) / 100 : null), volume24h: d?.v ?? null, liquidity: d?.l ?? null, pool: d?.a || null,
      official: o?.price ?? null, gapPct: o && price ? Math.round((price / o.price - 1) * 10_000) / 100 : null, halted: o?.halted ?? false, payWith: x.symbol === "ETH" ? "ETH" : pools.seen[x.address.toLowerCase()] };
  });
  return { rows, ts: m.ts };
}

export const RANGES = { "24h": ["minute?aggregate=15", 96, 120, 900], "7d": ["hour", 168, 600, 3600], "30d": ["hour?aggregate=4", 180, 1800, 14_400] } as const;

export async function assetPage(c: Ctx, key: string, range: keyof typeof RANGES) {
  const { rows, ts } = await marketRows(c);
  const row = rows.find((r) => r.symbol === key.toUpperCase());
  if (!row) throw new UserError("That asset is not on the list. Use Check for any other token address.");
  const fresh = row.kind === "crypto" ? null : await officialPrice(c, row.symbol);
  if (fresh) { row.official = fresh.price; row.halted = fresh.halted; row.gapPct = row.price ? Math.round((row.price / fresh.price - 1) * 10_000) / 100 : null; }
  const [path, limit, age, step] = RANGES[range];
  const chart = await kept(c, `chart:${row.symbol}:${range}`, age, async () => {
    const service = async () => { if (!row.pool) return []; const d = await getJson(c, `${GECKO}/networks/robinhood/pools/${row.pool}/ohlcv/${path}${path.includes("?") ? "&" : "?"}limit=${limit}&currency=usd&token=${row.symbol === "ETH" ? c.a.weth : row.address}`);
    return (d?.data?.attributes?.ohlcv_list ?? []).map((x: number[]) => [x[0], Number(Number(x[4]).toPrecision(7))]).reverse() as [number, number][]; };
    const drawn = await service().catch(() => []);
    if (drawn.length > 1) return drawn;
    // The prices this site wrote down itself: the last one of every step.
    const own = await c.env.DB.prepare("SELECT MAX(ts) AS ts, price FROM history WHERE symbol = ? AND ts > ? GROUP BY ts / ? ORDER BY ts").bind(row.symbol, now() - step * limit, step).all<{ ts: number; price: number }>();
    if (own.results.length < 2) throw new Error("no history yet"); // an empty chart is not kept
    return own.results.map((x): [number, number] => [x.ts, Number(x.price.toPrecision(7))]);
  }).then((x) => x.data, () => [] as [number, number][]);
  return { ...row, chart, ts };
}
export { stockBySymbol };
