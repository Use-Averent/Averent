import { parseAbiItem, type Address } from "viem";
import { abi, clean, ETH, same, type Ctx } from "./chain";

const V3_EVENT = parseAbiItem("event TokenLaunchedInstant(address indexed token, address indexed deployer, address indexed pairToken, uint256 launchConfigId, uint256 positionId, int24 startTick)");
const V2_EVENT = parseAbiItem("event TokenLaunched(address indexed token, address indexed curve, address indexed deployer, address pairToken, uint256 launchConfigId, uint256 graduationThreshold)");

const FIRST_LOOKBACK = 72_000n; // about two hours: blocks arrive roughly every 0.1 s
const MAX_BEHIND = 400_000n;

/** Moves the launch index forward. Safe to call often: it does nothing when up to date. */
export async function syncLaunches(c: Ctx, maxCalls = 8): Promise<{ from: number; to: number; added: number }> {
  const db = c.env.DB;
  const head = await c.client.getBlock();
  const saved = await db.prepare("SELECT value FROM cursors WHERE name = 'launches'").first<{ value: number }>();
  let from = saved ? BigInt(saved.value) + 1n : head.number - FIRST_LOOKBACK;
  if (from < 0n) from = 0n;
  if (head.number - from > MAX_BEHIND) from = head.number - MAX_BEHIND;
  const start = from;
  // The main endpoint reads long ranges but is often busy. The backup reads 1,000 blocks at a time.
  let step = 10_000n, added = 0, backup = false;

  for (let call = 0; call < maxCalls && from <= head.number; call++) {
    const to = from + step - 1n > head.number ? head.number : from + step - 1n;
    let found;
    try {
      found = await (backup ? c.logsBackup! : c.logs).getLogs({ address: [c.a.ponsV3, c.a.ponsV2], events: [V3_EVENT, V2_EVENT], fromBlock: from, toBlock: to });
    } catch (e) {
      if (!backup && c.logsBackup) { backup = true; step = 1_000n; continue; }
      if (step <= 500n) throw e;
      step /= 4n; // the RPC refused the range, so ask for less
      if (step < 500n) step = 500n;
      continue;
    }
    const rows = [
      ...found.flatMap((l) => (l.eventName === "TokenLaunchedInstant" ? [l] : [])).map((l) => ({ version: "v3", token: l.args.token!, deployer: l.args.deployer!, pair: l.args.pairToken!, curve: null as Address | null, block: l.blockNumber, tx: l.transactionHash })),
      ...found.flatMap((l) => (l.eventName === "TokenLaunched" ? [l] : [])).map((l) => ({ version: "v2", token: l.args.token!, deployer: l.args.deployer!, pair: l.args.pairToken!, curve: l.args.curve! as Address | null, block: l.blockNumber, tx: l.transactionHash })),
    ];
    if (rows.length) {
      const meta = await c.client.multicall({
        batchSize: 0,
        contracts: rows.flatMap((r) => (["name", "symbol"] as const).map((functionName) => ({ address: r.token, abi: abi.erc20, functionName }))),
      });
      await db.batch(rows.map((r, i) => db.prepare(
        "INSERT OR IGNORE INTO launches (token, version, deployer, pair, curve, block, ts, name, symbol, tx_hash) VALUES (?,?,?,?,?,?,?,?,?,?)",
      ).bind(r.token.toLowerCase(), r.version, r.deployer, r.pair, r.curve, Number(r.block),
        Number(head.timestamp) - Math.round(Number(head.number - r.block) / 9), // about nine blocks a second
        clean(meta[i * 2].result, 40), clean(meta[i * 2 + 1].result, 16), r.tx)));
      added += rows.length;
    }
    await db.prepare("INSERT INTO cursors (name, value) VALUES ('launches', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)").bind(Number(to)).run();
    from = to + 1n;
  }
  return { from: Number(start), to: Number(from) - 1, added };
}

export interface LaunchRow {
  token: string; version: "v2" | "v3"; deployer: string; pair: string; curve: string | null;
  ts: number; name: string; symbol: string; tx_hash: string;
  pairSymbol?: string; status?: string; progressPct?: number | null; twins?: number;
}

export async function listLaunches(c: Ctx, o: { limit: number; version?: string; search?: string }): Promise<LaunchRow[]> {
  const where: string[] = [], args: unknown[] = [];
  if (o.version === "v2" || o.version === "v3") { where.push("version = ?"); args.push(o.version); }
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
  const curves = results.filter((r) => r.version === "v2" && r.curve);
  const reads = await c.client.multicall({
    batchSize: 0,
    contracts: [
      ...pairs.map((p) => ({ address: p as Address, abi: abi.erc20, functionName: "symbol" as const })),
      ...curves.flatMap((r) => [
        { address: r.curve as Address, abi: abi.curve, functionName: "realQuoteReserve" as const },
        { address: c.a.ponsV2, abi: abi.pons, functionName: "getLaunchedToken" as const, args: [r.token as Address] as const },
      ]),
    ] as any,
  }).catch(() => []);
  const names = new Map(pairs.map((p, i) => [p.toLowerCase(), clean((reads[i] as any)?.result, 12) || "token"]));
  curves.forEach((r, i) => {
    const raised = (reads[pairs.length + i * 2] as any)?.result as bigint | undefined;
    const rec = (reads[pairs.length + i * 2 + 1] as any)?.result as any;
    if (!rec) return;
    r.status = Number(rec.phase) === 0 ? "On the curve" : "Graduated";
    r.progressPct = Number(rec.phase) !== 0 ? 100 : raised !== undefined && rec.graduationThreshold ? Number((raised * 10_000n) / rec.graduationThreshold) / 100 : null;
  });
  for (const r of results) {
    r.pairSymbol = same(r.pair, ETH) ? "ETH" : names.get(r.pair.toLowerCase());
    if (r.version === "v3") r.status = "Live pool";
  }
  return results;
}
