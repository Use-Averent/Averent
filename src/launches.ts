import { parseAbiItem, type Address, type Hex } from "viem";
import { abi, clean, ETH, same, type Ctx } from "./chain";

const EVENT = parseAbiItem("event Launched(address indexed token, bytes32 indexed poolId, address indexed originalCreator, address quoteToken, uint256 launchSupply, int24 tickSpacing)");

const FIRST_LOOKBACK = 400_000n; // about 22 hours: Base makes five blocks a second
const MAX_BEHIND = 1_000_000n;

/** Moves the launch index forward. Safe to call often: it does nothing when up to date. */
export async function syncLaunches(c: Ctx, maxCalls = 8): Promise<{ from: number; to: number; added: number }> {
  const db = c.env.DB;
  const head = await c.client.getBlock();
  const saved = await db.prepare("SELECT value FROM cursors WHERE name = 'launches'").first<{ value: number }>();
  let from = saved ? BigInt(saved.value) + 1n : head.number - FIRST_LOOKBACK;
  if (from < 0n) from = 0n;
  if (head.number - from > MAX_BEHIND) from = head.number - MAX_BEHIND;
  const start = from;
  // The main endpoint reads long ranges. The backup reads 1,000 blocks at a time.
  let step = 45_000n, added = 0, backup = false;

  for (let call = 0; call < maxCalls && from <= head.number; call++) {
    const to = from + step - 1n > head.number ? head.number : from + step - 1n;
    let found;
    try {
      found = await (backup ? c.logsBackup! : c.logs).getLogs({ address: c.a.clankerFactory, event: EVENT, fromBlock: from, toBlock: to });
    } catch (e) {
      if (!backup && c.logsBackup) { backup = true; step = 1_000n; continue; }
      if (step <= 500n) throw e;
      step /= 4n; // the RPC refused the range, so ask for less
      if (step < 500n) step = 500n;
      continue;
    }
    if (found.length) {
      const meta = await c.client.multicall({
        batchSize: 0,
        contracts: found.flatMap((l) => (["name", "symbol"] as const).map((functionName) => ({ address: l.args.token!, abi: abi.erc20, functionName }))),
      });
      await db.batch(found.map((l, i) => db.prepare(
        "INSERT OR IGNORE INTO launches (token, pool, deployer, pair, block, ts, name, symbol, tx_hash) VALUES (?,?,?,?,?,?,?,?,?)",
      ).bind(l.args.token!.toLowerCase(), l.args.poolId!, l.args.originalCreator!, l.args.quoteToken!, Number(l.blockNumber),
        Number(head.timestamp) - Math.round(Number(head.number - l.blockNumber) / 5), // five blocks a second
        clean(meta[i * 2].result, 40), clean(meta[i * 2 + 1].result, 16), l.transactionHash)));
      added += found.length;
    }
    await db.prepare("INSERT INTO cursors (name, value) VALUES ('launches', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)").bind(Number(to)).run();
    from = to + 1n;
  }
  return { from: Number(start), to: Number(from) - 1, added };
}

export interface LaunchRow {
  token: string; pool: string; deployer: string; pair: string;
  ts: number; name: string; symbol: string; tx_hash: string;
  pairSymbol?: string; buyFeePct?: number | null; sellFeePct?: number | null; twins?: number;
}

/** `pair` is "eth" or "usdc". */
export async function listLaunches(c: Ctx, o: { limit: number; pair?: string; search?: string }): Promise<LaunchRow[]> {
  const where: string[] = [], args: unknown[] = [];
  if (o.pair === "eth" || o.pair === "usdc") { where.push("LOWER(pair) = ?"); args.push((o.pair === "eth" ? ETH : c.a.usdc).toLowerCase()); }
  if (o.search) {
    where.push("(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(symbol) LIKE ? ESCAPE '\\')");
    const like = `%${o.search.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    args.push(like, like);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT *, (SELECT COUNT(*) FROM launches b WHERE LOWER(b.symbol) = LOWER(a.symbol) AND b.token != a.token) AS twins
     FROM launches a ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY block DESC LIMIT ?`,
  ).bind(...args, o.limit).all<LaunchRow>();
  if (!results.length) return [];

  const pairs = [...new Set(results.map((r) => r.pair))].filter((p) => !same(p, ETH));
  const reads = await c.client.multicall({
    batchSize: 0,
    contracts: [
      ...pairs.map((p) => ({ address: p as Address, abi: abi.erc20, functionName: "symbol" as const })),
      ...results.map((r) => ({ address: c.a.clankerHook, abi: abi.clankerHook, functionName: "poolConfig" as const, args: [r.pool as Hex] as const })),
    ] as any,
  }).catch(() => []);
  const names = new Map(pairs.map((p, i) => [p.toLowerCase(), clean((reads[i] as any)?.result, 12) || "token"]));
  results.forEach((r, i) => {
    const cfg = (reads[pairs.length + i] as any)?.result as any[] | undefined;
    // Rates use a scale of 1e8 = 100%.
    r.buyFeePct = cfg ? Number(cfg[12].buyTaxRate) / 1e6 : null; r.sellFeePct = cfg ? Number(cfg[12].sellTaxRate) / 1e6 : null;
    if (cfg?.[8]) r.ts = Number(cfg[8]);
    r.pairSymbol = same(r.pair, ETH) ? "ETH" : names.get(r.pair.toLowerCase());
  });
  return results;
}
