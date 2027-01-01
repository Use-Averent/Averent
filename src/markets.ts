import type { Address } from "viem";
import { ETH, same, UserError, type Ctx } from "./chain";
import { STOCK_DECIMALS, stocks, stockBySymbol } from "./stocks";
import { address, asks, read, uint } from "./reads";

const DEX = "https://api.dexscreener.com", GECKO = "https://api.geckoterminal.com/api/v2";
const now = () => Math.floor(Date.now() / 1000);
const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) && x !== null && x !== "" ? n : null; };

async function getJson(c: Ctx, url: string): Promise<any> {
  // Test only: one local server answers for both market services.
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

export interface Row { symbol: string; name: string; kind: "stock" | "etf" | "crypto"; address: string; price: number | null; change24h: number | null; volume24h: number | null; liquidity: number | null; pool: string | null; official: number | null; officialAt: number | null; gapPct: number | null }
interface Official { price: number; ts: number }

/** Chainlink's reference prices for the stock tokens that have a feed. They follow the exchange and hold the last value while it is closed. */
async function officials(c: Ctx): Promise<Record<string, Official>> {
  return kept(c, "official", 60, async () => {
    const list = stocks(c).filter((s) => s.feed), out: Record<string, Official> = {};
    const r = await read(c, list.map((s) => asks.latestRound(s.feed!)));
    list.forEach((s, i) => { const answer = uint(r[i], 1), ts = uint(r[i], 3); if (answer && ts && answer < 2n ** 255n) out[s.symbol] = { price: Number(answer) / 1e8, ts: Number(ts) }; });
    if (!Object.keys(out).length) throw new Error("no reference prices");
    return out;
  }).then((x) => x.data, () => ({}));
}
export const officialPrice = async (c: Ctx, symbol: string): Promise<Official | null> => (await officials(c))[symbol] ?? null;

interface Asset { symbol: string; name: string; kind: "stock" | "etf" | "crypto"; address: Address; decimals: number }
const assets = (c: Ctx): Asset[] => [
  { symbol: "ETH", name: "Ether", kind: "crypto", address: c.a.weth, decimals: 18 }, { symbol: "cbBTC", name: "Coinbase Bitcoin", kind: "crypto", address: c.a.btc, decimals: 8 },
  ...stocks(c).map((s) => ({ symbol: s.symbol, name: s.name, kind: s.kind, address: s.address, decimals: STOCK_DECIMALS }))];

interface Pool { token: Address; decimals: number; quote: Address; pool: Address }

/** What each pool holds of its paying side, and the price it shows. */
async function readPools(c: Ctx, pools: Pool[]) {
  const r = await read(c, pools.flatMap((p) => [asks.slot0(p.pool), asks.balanceOf(p.quote, p.pool)]));
  return pools.flatMap((p, i) => {
    const slot = uint(r[2 * i]), held = uint(r[2 * i + 1]), usd = same(p.quote, c.a.usdc), digits = usd ? 6 : 18;
    if (slot === null || held === null) return [];
    const root = Number(slot) / 2 ** 96, ratio = root * root;
    if (!ratio) return [];
    return [{ ...p, usd, price: (BigInt(p.token) < BigInt(p.quote) ? ratio : 1 / ratio) * 10 ** (p.decimals - digits), held: Number(held) / 10 ** digits }];
  });
}
type PoolState = Awaited<ReturnType<typeof readPools>>[number];
const deepest = (list: PoolState[]) => list.reduce<PoolState | null>((m, x) => (!m || x.held > m.held ? x : m), null);

type Best = Record<string, { p: number; l: number; a: string }>;
/** Prices straight from the Aero pools where these assets trade. */
async function fromChain(c: Ctx, list: Asset[]): Promise<Best> {
  // Finding the pools takes many reads, so the two deepest per asset are remembered for a day.
  const { data: pools } = await kept(c, "pools", 86_400, async () => {
    const wanted = list.flatMap((t) => [c.a.usdc, c.a.weth].filter((q) => !same(q, t.address)).flatMap((quote) => [1, 10, 50, 100, 200].map((spacing) => ({ token: t.address, decimals: t.decimals, quote, spacing }))));
    const r = await read(c, wanted.map((x) => asks.getPool(c.a.aeroFactory, x.token, x.quote, x.spacing)));
    const all = await readPools(c, wanted.flatMap(({ token, decimals, quote }, i) => { const pool = address(r[i]); return pool ? [{ token, decimals, quote, pool }] : []; }));
    const eth = deepest(all.filter((x) => same(x.token, c.a.weth)))?.price;
    if (!eth) throw new Error("no pools");
    const worth = (x: PoolState) => x.held * (x.usd ? 1 : eth);
    return list.flatMap((t) => all.filter((x) => same(x.token, t.address)).sort((x, y) => worth(y) - worth(x)).slice(0, 2)).map(({ token, decimals, quote, pool }): Pool => ({ token, decimals, quote, pool }));
  });
  const state = await readPools(c, pools), eth = deepest(state.filter((x) => same(x.token, c.a.weth)))?.price, best: Best = {};
  if (!eth) throw new Error("no ETH price on chain");
  for (const x of state) {
    const unit = x.usd ? 1 : eth, key = x.token.toLowerCase(), l = 2 * x.held * unit;
    // A nearly empty pool can show any price.
    if (l > 1000 && (!best[key] || l > best[key].l)) best[key] = { p: Number((x.price * unit).toPrecision(7)), l, a: x.pool };
  }
  return best;
}

type Flow = Record<string, { v: number | null; c: number | null; l: number | null }>;
/** Volume and 24-hour change of the same pools. DexScreener often turns away Cloudflare's shared addresses, so GeckoTerminal is second. */
async function flows(c: Ctx, best: Best): Promise<Flow> {
  const keyOf = new Map(Object.entries(best).map(([k, x]) => [x.a.toLowerCase(), k])), at = [...keyOf.keys()], out: Flow = {};
  for (let i = 0; i < at.length; i += 30) {
    const part = at.slice(i, i + 30).join(",");
    const dex = async () => { for (const p of (await getJson(c, `${DEX}/latest/dex/pairs/base/${part}`))?.pairs ?? []) {
      const key = keyOf.get(String(p?.pairAddress).toLowerCase()), first = key === String(p?.baseToken?.address).toLowerCase();
      if (key) out[key] = { v: num(p.volume?.h24), c: first ? num(p.priceChange?.h24) : null, l: num(p.liquidity?.usd) }; } };
    const gecko = async () => { for (const p of (await getJson(c, `${GECKO}/networks/base/pools/multi/${part}`))?.data ?? []) {
      const a = p?.attributes, key = keyOf.get(String(a?.address).toLowerCase()), first = key === String(p?.relationships?.base_token?.data?.id).split("_")[1]?.toLowerCase();
      if (key) out[key] = { v: num(a.volume_usd?.h24), c: first ? num(a.price_change_percentage?.h24) : null, l: num(a.reserve_in_usd) }; } };
    await dex().catch(gecko);
  }
  if (!Object.keys(out).length) throw new Error("no volumes");
  return out;
}

/** Runs from the timer: writes down one price per asset every 15 minutes, for the charts and the 24-hour change. */
export async function remember(c: Ctx): Promise<void> {
  const { rows, ts } = await marketRows(c), slot = Math.floor(ts / 900) * 900, add = c.env.DB.prepare("INSERT OR IGNORE INTO history (symbol, ts, price) VALUES (?,?,?)");
  if (ts < now() - 900) return; // an old answer is not a new price
  await c.env.DB.batch([...rows.filter((r) => r.price).map((r) => add.bind(r.symbol, slot, r.price)), c.env.DB.prepare("DELETE FROM history WHERE ts < ?").bind(now() - 31 * 86_400)]);
}

export async function marketRows(c: Ctx): Promise<{ rows: Row[]; ts: number }> {
  const list = assets(c);
  const [m, ref, before] = await Promise.all([
    kept(c, "prices", 30, () => fromChain(c, list)), officials(c),
    // SQLite takes the price from the row that holds the highest ts.
    kept(c, "dayago", 300, async () => (await c.env.DB.prepare("SELECT symbol, price, MAX(ts) AS ts FROM history WHERE ts BETWEEN ? AND ? GROUP BY symbol").bind(now() - 90_000, now() - 86_400).all<{ symbol: string; price: number }>()).results).then((x) => x.data, () => []),
  ]);
  const flow = await kept(c, "flows", 600, () => flows(c, m.data)).then((x) => x.data, (): Flow => ({}));
  const old = new Map(before.map((x) => [x.symbol, x.price]));
  const rows = list.map((x): Row => {
    const key = x.address.toLowerCase(), d = m.data[key], f = flow[key], o = ref[x.symbol] ?? null, price = d?.p ?? null;
    return { symbol: x.symbol, name: x.name, kind: x.kind, address: x.symbol === "ETH" ? ETH : x.address, price, change24h: price && old.get(x.symbol) ? Math.round((price / old.get(x.symbol)! - 1) * 10_000) / 100 : f?.c ?? null, volume24h: f?.v ?? null, liquidity: f?.l ?? d?.l ?? null, pool: d?.a ?? null,
      official: o?.price ?? null, officialAt: o?.ts ?? null, gapPct: o && price ? Math.round((price / o.price - 1) * 10_000) / 100 : null };
  });
  return { rows, ts: m.ts };
}

export const RANGES = { "24h": ["minute?aggregate=15", 96, 120, 900], "7d": ["hour", 168, 600, 3600], "30d": ["hour?aggregate=4", 180, 1800, 14_400] } as const;

export async function assetPage(c: Ctx, key: string, range: keyof typeof RANGES) {
  const { rows, ts } = await marketRows(c);
  const row = rows.find((r) => r.symbol.toUpperCase() === (stockBySymbol(c, key)?.symbol ?? key.toUpperCase().replace(/^BTC$/, "CBBTC")));
  if (!row) throw new UserError("That asset is not on the list. Use Check for any other token address.");
  const [path, limit, age, step] = RANGES[range];
  const chart = await kept(c, `chart:${row.symbol}:${range}`, age, async () => {
    const service = async () => { if (!row.pool) return []; const d = await getJson(c, `${GECKO}/networks/base/pools/${row.pool}/ohlcv/${path}${path.includes("?") ? "&" : "?"}limit=${limit}&currency=usd&token=${row.symbol === "ETH" ? c.a.weth : row.address}`);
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
