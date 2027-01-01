import { concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, numberToHex, type Address, type Hex } from "viem";
import { abi, ETH, same, UserError, type Ctx, type Token } from "./chain";
import { address, asks, BUSY, read, uint, type Ask } from "./reads";

const V3_FEES = [100, 500, 3000, 10000] as const;
/** Aero names a pool by its tick spacing instead of its fee. */
const AERO_SPACINGS = [1, 10, 50, 100, 200] as const;
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002" as const;

interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

export type Route =
  | { kind: "v3"; path: Hex; hops: number; label: string }
  | { kind: "v4"; key: PoolKey; zeroForOne: boolean; label: string }
  | { kind: "aero"; path: Hex; pools: Address[]; tokenIn: Address; label: string };

/** Above this price impact, in percent, no price is shown and no slip is made. */
export const MAX_IMPACT = 15;
export interface Quote { route: Route; amountOut: bigint; impactPct: number | null }

export interface Launch { token: Address; deployer: Address; pair: Address; poolId: Hex; tickSpacing: number; launchedAt: number; buyFeePct: number; sellFeePct: number }

/** Reads the Clanker launch record of a token, or null when Clanker did not launch it. */
export async function clankerLaunch(c: Ctx, token: Address): Promise<Launch | null> {
  if (same(token, ETH)) return null;
  const [known, rights, spacing] = await c.client.multicall({
    contracts: [
      { address: c.a.clankerFactory, abi: abi.clankerFactory, functionName: "isLaunchToken", args: [token] },
      { address: c.a.clankerFactory, abi: abi.clankerFactory, functionName: "creatorRights", args: [token] },
      { address: c.a.clankerFactory, abi: abi.clankerFactory, functionName: "tickSpacing" },
    ],
  });
  if (known.status !== "success" || !known.result || rights.status !== "success") return null;
  const { poolId, originalCreator } = rights.result;
  const cfg = await c.client.readContract({ address: c.a.clankerHook, abi: abi.clankerHook, functionName: "poolConfig", args: [poolId] });
  return { token, deployer: originalCreator, pair: cfg[3], poolId, tickSpacing: spacing.status === "success" ? Number(spacing.result) : 200, launchedAt: Number(cfg[8]), buyFeePct: cfg[12].buyTaxRate / 1e6, sellFeePct: cfg[12].sellTaxRate / 1e6 };
}

const wrapped = (c: Ctx, t: Address) => (same(t, ETH) ? c.a.weth : t);

function v3Path(tokens: Address[], fees: number[]): Hex {
  let p: Hex = tokens[0].toLowerCase() as Hex;
  fees.forEach((f, i) => { p = concatHex([p, numberToHex(f, { size: 3 }), tokens[i + 1].toLowerCase() as Hex]); });
  return p;
}

/** WETH and USDC trade in the tight pools, other tokens in the wide ones. */
const legFees = (c: Ctx, x: Address, y: Address) => ([x, y].every((t) => same(t, c.a.weth) || same(t, c.a.usdc)) ? [500, 3000] : [500, 3000, 10000]);

/** Every Uniswap pool that could hold this pair. Pools that do not exist simply give no quote. */
function uniswapRoutes(c: Ctx, tokenIn: Address, tokenOut: Address): Route[] {
  const out: Route[] = [];
  const inW = wrapped(c, tokenIn), outW = wrapped(c, tokenOut);
  if (same(inW, outW)) return out;

  for (const f of V3_FEES) out.push({ kind: "v3", hops: 1, path: v3Path([inW, outW], [f]), label: `Uniswap v3, ${f / 10000}% pool` });
  for (const mid of [c.a.weth, c.a.usdc]) {
    if (same(mid, inW) || same(mid, outW)) continue;
    const via = same(mid, c.a.weth) ? "WETH" : "USDC";
    for (const f1 of legFees(c, inW, mid)) for (const f2 of legFees(c, mid, outW)) {
      out.push({ kind: "v3", hops: 2, path: v3Path([inW, mid, outW], [f1, f2]), label: `Uniswap v3 through ${via}` });
    }
  }
  // Plain Uniswap v4 pools, without a hook.
  for (const [fee, tickSpacing] of [[500, 10], [3000, 60], [10000, 200]]) {
    const [currency0, currency1] = BigInt(tokenIn) < BigInt(tokenOut) ? [tokenIn, tokenOut] : [tokenOut, tokenIn];
    out.push({ kind: "v4", key: { currency0, currency1, fee, tickSpacing, hooks: ETH }, zeroForOne: same(tokenIn, currency0), label: `Uniswap v4, ${fee / 10000}% pool` });
  }
  return out;
}

/** Aero pools for each pair, direct or through WETH or USDC. One chain read finds every pool that exists. */
async function aeroRoutes(c: Ctx, pairs: [Address, Address][]): Promise<Route[][]> {
  const legs = new Map<string, { a: Address; b: Address; pools: { spacing: number; pool: Address }[] }>();
  const id = (a: Address, b: Address) => [a.toLowerCase(), b.toLowerCase()].sort().join();
  const want = (a: Address, b: Address) => { if (!legs.has(id(a, b))) legs.set(id(a, b), { a, b, pools: [] }); };
  const plans = pairs.map(([x, y]) => {
    const i = wrapped(c, x), o = wrapped(c, y), mids = same(i, o) ? [] : [c.a.weth, c.a.usdc].filter((m) => !same(m, i) && !same(m, o));
    if (!same(i, o)) want(i, o);
    for (const m of mids) { want(i, m); want(m, o); }
    return { i, o, mids };
  });
  const all = [...legs.values()];
  if (!all.length) return pairs.map(() => []);
  const r = await read(c, all.flatMap((l) => AERO_SPACINGS.map((s) => asks.getPool(c.a.aeroFactory, l.a, l.b, s))));
  all.forEach((l, k) => AERO_SPACINGS.forEach((spacing, n) => { const pool = address(r[k * AERO_SPACINGS.length + n]); if (pool) l.pools.push({ spacing, pool }); }));
  // An empty pool uses up all the gas of a quote, so only pools with liquidity stay.
  const every = all.flatMap((l) => l.pools);
  if (every.length) {
    const liq = await read(c, every.map((p) => asks.liquidity(p.pool)));
    const alive = new Set(every.filter((_, i) => (uint(liq[i]) ?? 0n) > 0n));
    for (const l of all) l.pools = l.pools.filter((p) => alive.has(p));
  }
  const at = (a: Address, b: Address) => legs.get(id(a, b))?.pools ?? [];
  return plans.map(({ i, o, mids }) => same(i, o) ? [] : [
    ...at(i, o).map((p): Route => ({ kind: "aero", tokenIn: i, pools: [p.pool], path: v3Path([i, o], [p.spacing]), label: "Aero" })),
    ...mids.flatMap((m) => at(i, m).flatMap((p) => at(m, o).map((q): Route => ({ kind: "aero", tokenIn: i, pools: [p.pool, q.pool], path: v3Path([i, m, o], [p.spacing, q.spacing]), label: `Aero through ${same(m, c.a.weth) ? "WETH" : "USDC"}` })))),
  ]);
}

async function routes(c: Ctx, tokenIn: Address, tokenOut: Address): Promise<Route[]> {
  const out = uniswapRoutes(c, tokenIn, tokenOut);
  if (same(wrapped(c, tokenIn), wrapped(c, tokenOut))) return out;
  const everyday = (t: Address) => [ETH, c.a.weth, c.a.usdc, c.a.btc].some((k) => same(k, t)) || t.toLowerCase().startsWith("0xb2000000000000000000");
  const [aero, li, lo] = await Promise.all([aeroRoutes(c, [[tokenIn, tokenOut]]), everyday(tokenIn) ? null : clankerLaunch(c, tokenIn), everyday(tokenOut) ? null : clankerLaunch(c, tokenOut)]);
  out.push(...aero[0]);
  // A Clanker token trades against the pair it launched with.
  for (const [l, other] of [[lo, tokenIn], [li, tokenOut]] as const) {
    if (!l || !same(l.pair, other)) continue;
    const [currency0, currency1] = BigInt(l.token) < BigInt(l.pair) ? [l.token, l.pair] : [l.pair, l.token];
    out.push({ kind: "v4", key: { currency0, currency1, fee: 0, tickSpacing: l.tickSpacing, hooks: c.a.clankerHook }, zeroForOne: same(tokenIn, currency0), label: "Uniswap v4, Clanker pool" });
  }
  return out;
}

async function quotePools(c: Ctx, list: { route: Route; amount: bigint }[]): Promise<(bigint | null)[]> {
  if (!list.length) return [];
  const calls = list.map(({ route: r, amount }) => r.kind === "v3" ? asks.v3(c.a.v3Quoter, r.path, amount)
    : r.kind === "aero" ? asks.aero(c.a.aeroQuoter, r.pools, r.tokenIn, amount)
    : asks.v4(c.a.v4Quoter, r.key, r.zeroForOne, amount));
  // Ten at a time, so one heavy route cannot use up the gas of the others.
  const parts: Ask[][] = [];
  for (let i = 0; i < calls.length; i += 10) parts.push(calls.slice(i, i + 10));
  const done = await Promise.all(parts.map((part) => read(c, part).catch(() => null)));
  if (done.every((x) => !x)) throw new UserError(BUSY);
  return done.flatMap((x, i) => x ?? parts[i].map(() => null)).map((x) => uint(x));
}
const impactOf = (full: bigint, amount: bigint, small: bigint | null, probe: bigint) =>
  small ? Math.round(Math.max(0, 100 - Number((full * probe * 1_000_000n) / (small * amount)) / 10_000) * 100) / 100 : null;

/** Best Aero pool for several purchases paid in ETH, in as few chain reads as possible. */
export async function quoteBasket(c: Ctx, legs: { token: Token; amount: bigint }[]): Promise<(Quote | null)[]> {
  const best: (Quote | null)[] = [], found = await aeroRoutes(c, legs.map((l) => [ETH, l.token.address]));
  for (let i = 0; i < legs.length; i += 4) {
    const part = legs.slice(i, i + 4), asks = part.map((l, k) => found[i + k].map((route) => ({ route, amount: l.amount })));
    const flat = await quotePools(c, asks.flat());
    let at = 0;
    for (const a of asks) {
      let b: Quote | null = null;
      for (const { route } of a) { const n = flat[at++]; if (n && (!b || n > b.amountOut)) b = { route, amountOut: n, impactPct: null }; }
      best.push(b);
    }
  }
  const probes = legs.map((l) => (l.amount / 1000n > 0n ? l.amount / 1000n : 1n));
  const live = best.flatMap((q, i) => (q ? [{ i, q }] : []));
  const small = await quotePools(c, live.map(({ i, q }) => ({ route: q.route, amount: probes[i] })));
  live.forEach(({ i, q }, k) => { q.impactPct = impactOf(q.amountOut, legs[i].amount, small[k], probes[i]); });
  return best;
}

/** One transaction that buys every asset of a basket with ETH. Aero's router sends spare ETH back after each
 *  swap, so Multicall3 calls it once per asset with exactly that asset's share. If one leg fails, all of it reverts. */
export function buildBasket(c: Ctx, legs: { token: Token; amount: bigint; minOut: bigint; quote: Quote }[], x: { wallet: Address; deadline: bigint; fee: Fee | null }): { to: Address; value: bigint; data: Hex } {
  const calls = legs.map((l) => ({ target: c.a.aeroRouter as Address, allowFailure: false, value: l.amount,
    callData: encodeFunctionData({ abi: abi.aeroRouter, functionName: "multicall", args: [aeroSteps(l.quote.route as AeroRoute, { tokenIn: null, tokenOut: l.token, amountIn: l.amount, minOut: l.minOut, ...x })] }) }));
  return { to: c.a.multicall3, value: legs.reduce((s, l) => s + l.amount, 0n), data: encodeFunctionData({ abi: abi.multicall3, functionName: "aggregate3Value", args: [calls] }) };
}

type AeroRoute = Extract<Route, { kind: "aero" }>;
/** Smallest total whose remainder after the fee still covers minOut. */
const withFee = (minOut: bigint, fee: Fee | null) => (fee && fee.bps > 0 ? (minOut * 10_000n + BigInt(9_999 - fee.bps)) / BigInt(10_000 - fee.bps) : minOut);

/** Aero's router steps for one swap. Its address zero means the router itself. */
function aeroSteps(r: AeroRoute, x: { tokenIn: Token | null; tokenOut: Token; amountIn: bigint; minOut: bigint; wallet: Address; deadline: bigint; fee: Fee | null }): Hex[] {
  const fee = x.fee && x.fee.bps > 0 ? x.fee : null, gross = withFee(x.minOut, fee);
  const steps = [encodeFunctionData({ abi: abi.aeroRouter, functionName: "exactInput", args: [{ path: r.path, recipient: x.tokenOut.native || fee ? ETH : x.wallet, deadline: x.deadline, amountIn: x.amountIn, amountOutMinimum: gross }] })];
  if (x.tokenOut.native) steps.push(fee
    ? encodeFunctionData({ abi: abi.aeroRouter, functionName: "unwrapWETH9WithFee", args: [gross, x.wallet, BigInt(fee.bps), fee.wallet] })
    : encodeFunctionData({ abi: abi.aeroRouter, functionName: "unwrapWETH9", args: [gross, x.wallet] }));
  else if (fee) steps.push(encodeFunctionData({ abi: abi.aeroRouter, functionName: "sweepTokenWithFee", args: [x.tokenOut.address, gross, x.wallet, BigInt(fee.bps), fee.wallet] }));
  return steps;
}

/** Quotes every route at full size, then the best one at 1/1000 of it to get the price impact. */
export async function bestQuote(c: Ctx, tokenIn: Token, tokenOut: Token, amountIn: bigint, wallet: Address, withImpact = true): Promise<Quote | null> {
  const pools = await routes(c, tokenIn.address, tokenOut.address);
  const probe = amountIn / 1000n > 0n ? amountIn / 1000n : 1n;
  const found: { route: Route; amountOut: bigint }[] = [];
  (await quotePools(c, pools.map((route) => ({ route, amount: amountIn })))).forEach((n, i) => { if (n) found.push({ route: pools[i], amountOut: n }); });
  if (!found.length) return null;
  const best = found.reduce((x, y) => (y.amountOut > x.amountOut ? y : x));
  if (!withImpact) return { route: best.route, amountOut: best.amountOut, impactPct: null };
  const [small] = await quotePools(c, [{ route: best.route, amount: probe }]);
  return { route: best.route, amountOut: best.amountOut, impactPct: impactOf(best.amountOut, amountIn, small, probe) };
}

export interface Fee { bps: number; wallet: Address }

export interface BuildInput { tokenIn: Token; tokenOut: Token; amountIn: bigint; minOut: bigint; wallet: Address; deadline: bigint; fee: Fee | null }

/** minOut is what the wallet must receive after the fee. */
export function buildSwap(c: Ctx, q: Quote, x: BuildInput): { to: Address; value: bigint; data: Hex } {
  const value = x.tokenIn.native ? x.amountIn : 0n;
  const fee = x.fee && x.fee.bps > 0 ? x.fee : null;
  const gross = withFee(x.minOut, fee);

  if (q.route.kind === "aero") {
    const steps = aeroSteps(q.route, x);
    if (x.tokenIn.native) steps.push(encodeFunctionData({ abi: abi.aeroRouter, functionName: "refundETH" }));
    return { to: c.a.aeroRouter, value, data: encodeFunctionData({ abi: abi.aeroRouter, functionName: "multicall", args: [steps] }) };
  }

  if (q.route.kind === "v3") {
    const viaRouter = x.tokenOut.native || !!fee;
    const steps: Hex[] = [encodeFunctionData({
      abi: abi.v3Router, functionName: "exactInput",
      args: [{ path: q.route.path, recipient: viaRouter ? ROUTER_ITSELF : x.wallet, amountIn: x.amountIn, amountOutMinimum: gross }],
    })];
    if (x.tokenOut.native) {
      steps.push(fee
        ? encodeFunctionData({ abi: abi.v3Router, functionName: "unwrapWETH9WithFee", args: [gross, x.wallet, BigInt(fee.bps), fee.wallet] })
        : encodeFunctionData({ abi: abi.v3Router, functionName: "unwrapWETH9", args: [gross, x.wallet] }));
    } else if (fee) {
      steps.push(encodeFunctionData({ abi: abi.v3Router, functionName: "sweepTokenWithFee", args: [x.tokenOut.address, gross, x.wallet, BigInt(fee.bps), fee.wallet] }));
    }
    return { to: c.a.v3Router, value, data: encodeFunctionData({ abi: abi.v3Router, functionName: "multicall", args: [x.deadline, steps] }) };
  }

  return { to: c.a.universalRouter, value, data: encodeFunctionData({ abi: abi.universalRouter, functionName: "execute", args: ["0x10", [v4Input(q.route, x.tokenIn, x.tokenOut, x.amountIn, gross, x.minOut, fee)], x.deadline] }) };
}

/** Uniswap v4 step for the Universal Router. This router on Base uses the
 *  v2.0 parameter layout (no minHopPriceX36), confirmed by simulation. */
function v4Input(route: Extract<Route, { kind: "v4" }>, tokenIn: Token, tokenOut: Token, amountIn: bigint, gross: bigint, minOut: bigint, fee: Fee | null): Hex {
  const swap = encodeAbiParameters(
    [{ type: "tuple", components: [
      { name: "poolKey", type: "tuple", components: [
        { name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" },
        { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] },
      { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" },
      { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }],
    [{ poolKey: route.key, zeroForOne: route.zeroForOne, amountIn, amountOutMinimum: gross, hookData: "0x" }],
  );
  const pair = [{ type: "address" }, { type: "uint256" }] as const;
  const params: Hex[] = [swap, encodeAbiParameters(pair, [tokenIn.address, amountIn])];
  let actions = [0x06, 0x0c]; // SWAP_EXACT_IN_SINGLE, SETTLE_ALL
  if (fee) {
    actions = [...actions, 0x10]; // TAKE_PORTION
    params.push(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [tokenOut.address, fee.wallet, BigInt(fee.bps)]));
  }
  actions.push(0x0f); // TAKE_ALL
  params.push(encodeAbiParameters(pair, [tokenOut.address, minOut]));
  return encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [encodePacked(actions.map(() => "uint8") as any, actions as any), params]);
}

export interface ApprovalNeed { spender: Address; via: "token" | "permit2"; why: string }

/** Which approval, if any, must be signed before this swap can run. */
export async function approvalNeeded(c: Ctx, q: Quote, token: Token, wallet: Address, amount: bigint): Promise<ApprovalNeed | null> {
  if (token.native) return null;
  const spender = q.route.kind === "aero" ? c.a.aeroRouter : q.route.kind === "v3" ? c.a.v3Router : c.a.permit2;
  const allowance = await c.client.readContract({ address: token.address, abi: abi.erc20, functionName: "allowance", args: [wallet, spender] });
  if (allowance < amount) {
    return { spender, via: "token", why: q.route.kind === "v4" ? "Uniswap v4 moves tokens through Permit2" : "The swap contract needs permission for this amount" };
  }
  if (q.route.kind !== "v4") return null;
  const [granted, expiration] = await c.client.readContract({ address: c.a.permit2, abi: abi.permit2, functionName: "allowance", args: [wallet, token.address, c.a.universalRouter] });
  const now = Math.floor(Date.now() / 1000);
  if (granted < amount || Number(expiration) < now + 120) return { spender: c.a.universalRouter, via: "permit2", why: "Permit2 needs to let the Uniswap router use this amount" };
  return null;
}

/** ETH value of a token amount, or null when no pool prices it. */
export async function ethValue(c: Ctx, t: Token, amount: bigint, wallet: Address): Promise<bigint | null> {
  if (t.native || same(t.address, c.a.weth)) return amount;
  if (amount === 0n) return 0n;
  const eth: Token = { address: ETH, symbol: "ETH", name: "Ether", decimals: 18, native: true };
  const q = await bestQuote(c, t, eth, amount, wallet, false);
  return q?.amountOut ?? null;
}

export async function ethPrice(c: Ctx): Promise<number | null> {
  const r = await read(c, [500, 3000, 100, 10000].map((f) => asks.v3(c.a.v3Quoter, v3Path([c.a.weth, c.a.usdc], [f]), 10n ** 16n)));
  const best = r.reduce((m, x) => { const n = uint(x) ?? 0n; return n > m ? n : m; }, 0n);
  return best ? Number(best) / 1e4 : null; // 0.01 ETH in USDC (6 decimals)
}

export function requireQuote(q: Quote | null, a: Token, b: Token): Quote {
  if (q) return q;
  throw new UserError(`No pool found for ${a.symbol} to ${b.symbol}. If it launched with another pair asset, swap into that asset first.`);
}
