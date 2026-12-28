import { concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, numberToHex, type Address, type Hex } from "viem";
import { abi, ETH, same, UserError, type Ctx, type Token } from "./chain";
import { stockByAddress } from "./stocks";

const V3_FEES = [100, 500, 3000, 10000] as const;
const ROUTER_ITSELF = "0x0000000000000000000000000000000000000002" as const;
/** Tells the Universal Router to use everything it holds of a token at that moment. */
const ALL_HELD = 1n << 255n;

interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

export type Route =
  | { kind: "v3"; path: Hex; hops: number; label: string }
  | { kind: "v4"; key: PoolKey; zeroForOne: boolean; label: string }
  /** Two steps in one transaction: ETH and USDG on Uniswap v3, USDG and the token on v4. */
  | { kind: "via"; path: Hex; key: PoolKey; zeroForOne: boolean; buy: boolean; label: string }
  | { kind: "curve"; curve: Address; side: "buy" | "sell"; label: string };

export interface Quote { route: Route; amountOut: bigint; impactPct: number | null }

export interface Launch {
  version: "v2" | "v3"; token: Address; curve: Address; deployer: Address; pair: Address;
  threshold: bigint; poolFee: number; tickSpacing: number; phase: number; hook: Address;
}

/** Reads the Pons launch record of a token, or null when Pons did not launch it. */
export async function ponsLaunch(c: Ctx, token: Address): Promise<Launch | null> {
  if (same(token, ETH)) return null;
  const r = await c.client.multicall({
    contracts: [
      { address: c.a.ponsV3, abi: abi.pons, functionName: "getLaunchedToken", args: [token] },
      { address: c.a.ponsV2, abi: abi.pons, functionName: "getLaunchedToken", args: [token] },
      { address: c.a.ponsV3, abi: abi.pons, functionName: "hookOf", args: [token] },
      { address: c.a.ponsV2, abi: abi.pons, functionName: "memeHook" },
    ],
  });
  for (const [i, version] of [[0, "v3"], [1, "v2"]] as const) {
    const rec = r[i];
    if (rec.status !== "success") continue;
    const l = rec.result as any;
    if (!l.exists) continue;
    const hook = version === "v3" ? r[2] : r[3];
    return {
      version, token, curve: l.curve, deployer: l.deployer, pair: l.pairToken,
      threshold: l.graduationThreshold, poolFee: Number(l.poolFee), tickSpacing: Number(l.tickSpacing),
      phase: Number(l.phase), hook: hook.status === "success" ? (hook.result as Address) : ETH,
    };
  }
  return null;
}

const wrapped = (c: Ctx, t: Address) => (same(t, ETH) ? c.a.weth : t);

function v3Path(tokens: Address[], fees: number[]): Hex {
  let p: Hex = tokens[0].toLowerCase() as Hex;
  fees.forEach((f, i) => { p = concatHex([p, numberToHex(f, { size: 3 }), tokens[i + 1].toLowerCase() as Hex]); });
  return p;
}

/** WETH and USDG trade in the tight pools, other tokens in the wide ones. */
const legFees = (c: Ctx, x: Address, y: Address) => ([x, y].every((t) => same(t, c.a.weth) || same(t, c.a.usdg)) ? [500, 3000] : [500, 3000, 10000]);

const V4_POOLS = [[500, 10], [3000, 60], [10000, 200]] as const;
const plainKey = (x: Address, y: Address, fee: number, tickSpacing: number): PoolKey => {
  const [currency0, currency1] = BigInt(x) < BigInt(y) ? [x, y] : [y, x];
  return { currency0, currency1, fee, tickSpacing, hooks: ETH };
};
/** ETH to USDG to the token, or the same way back. */
const viaUsdg = (c: Ctx, token: Address, buy: boolean, key: PoolKey): Route[] => [100, 500].map((f) => ({
  kind: "via" as const, buy, key, path: v3Path(buy ? [c.a.weth, c.a.usdg] : [c.a.usdg, c.a.weth], [f]), zeroForOne: same(buy ? c.a.usdg : token, key.currency0), label: "Uniswap v3 and v4 through USDG",
}));

/** Every Uniswap pool that could hold this pair. Pools that do not exist simply give no quote. */
function uniswapRoutes(c: Ctx, tokenIn: Address, tokenOut: Address): Route[] {
  const out: Route[] = [];
  const inW = wrapped(c, tokenIn), outW = wrapped(c, tokenOut);
  if (same(inW, outW)) return out;

  for (const f of V3_FEES) out.push({ kind: "v3", hops: 1, path: v3Path([inW, outW], [f]), label: `Uniswap v3, ${f / 10000}% pool` });
  for (const mid of [c.a.weth, c.a.usdg]) {
    if (same(mid, inW) || same(mid, outW)) continue;
    const via = same(mid, c.a.weth) ? "WETH" : "USDG";
    for (const f1 of legFees(c, inW, mid)) for (const f2 of legFees(c, mid, outW)) {
      out.push({ kind: "v3", hops: 2, path: v3Path([inW, mid, outW], [f1, f2]), label: `Uniswap v3 through ${via}` });
    }
  }
  // Tokens also trade in plain Uniswap v4 pools.
  if (stockByAddress(c, tokenIn) || stockByAddress(c, tokenOut) || same(tokenIn, c.a.usdg) || same(tokenOut, c.a.usdg)) for (const [fee, tickSpacing] of V4_POOLS) {
    const key = plainKey(tokenIn, tokenOut, fee, tickSpacing);
    out.push({ kind: "v4", key, zeroForOne: same(tokenIn, key.currency0), label: `Uniswap v4, ${fee / 10000}% pool` });
  }
  // A token whose good v4 pool holds USDG can still be paid in ETH, or sold for it.
  const token = same(tokenIn, ETH) ? tokenOut : same(tokenOut, ETH) ? tokenIn : null;
  if (token && !same(token, c.a.usdg)) for (const [fee, tickSpacing] of V4_POOLS) out.push(...viaUsdg(c, token, same(tokenIn, ETH), plainKey(c.a.usdg, token, fee, tickSpacing)));
  return out;
}

async function routes(c: Ctx, tokenIn: Address, tokenOut: Address): Promise<Route[]> {
  const out = uniswapRoutes(c, tokenIn, tokenOut);
  if (same(wrapped(c, tokenIn), wrapped(c, tokenOut)) || [tokenIn, tokenOut].some((t) => stockByAddress(c, t))) return out;

  // A Pons token trades against the pair it launched with.
  const [li, lo] = await Promise.all([ponsLaunch(c, tokenIn), ponsLaunch(c, tokenOut)]);
  for (const [l, side, other] of [[lo, "buy", tokenIn], [li, "sell", tokenOut]] as const) {
    if (!l) continue;
    if (!same(l.pair, other)) {
      // Launched against USDG: ETH gets there in two steps once the pool is live.
      if (same(other, ETH) && same(l.pair, c.a.usdg) && !(l.version === "v2" && l.phase === 0)) out.push(...viaUsdg(c, l.token, side === "buy", { ...plainKey(l.token, l.pair, l.poolFee, l.tickSpacing || 200), hooks: l.hook }));
      continue;
    }
    if (l.version === "v2" && l.phase === 0) {
      out.push({ kind: "curve", curve: l.curve, side, label: "Pons bonding curve" });
    } else {
      const flip = BigInt(l.token) < BigInt(l.pair);
      const key: PoolKey = {
        currency0: flip ? l.token : l.pair, currency1: flip ? l.pair : l.token,
        fee: l.poolFee, tickSpacing: l.tickSpacing || 200, hooks: l.hook,
      };
      out.push({ kind: "v4", key, zeroForOne: same(tokenIn, key.currency0), label: `Uniswap v4, Pons ${l.version} pool` });
    }
  }
  return out;
}

async function curveQuote(c: Ctx, curve: Address, side: "buy" | "sell", amounts: bigint[], wallet: Address): Promise<(bigint | null)[]> {
  const r = await c.client.multicall({
    contracts: [
      { address: curve, abi: abi.curve, functionName: "getReserves" },
      { address: curve, abi: abi.curve, functionName: "feeBps" },
      { address: curve, abi: abi.curve, functionName: "creatorTaxBps" },
      { address: curve, abi: abi.curve, functionName: "currentSnipeTaxBps", args: [wallet] },
    ],
  });
  if (r[0].status !== "success") return amounts.map(() => null);
  const [q, t] = r[0].result as readonly [bigint, bigint];
  const bps = (i: number) => (r[i].status === "success" ? (r[i].result as bigint) : 0n);
  const keep = 10_000n - bps(1) - bps(2) - (side === "buy" ? bps(3) : 0n);
  return amounts.map((a) => {
    if (side === "buy") { const net = (a * keep) / 10_000n; return (t * net) / (q + net); }
    return (((q * a) / (t + a)) * keep) / 10_000n;
  });
}

async function quotePools(c: Ctx, asks: { route: Route; amount: bigint }[]): Promise<(bigint | null)[]> {
  if (!asks.length) return [];
  const onV3 = (path: Hex, amount: bigint) => ({ address: c.a.v3Quoter, abi: abi.v3Quoter, functionName: "quoteExactInput", args: [path, amount] });
  const onV4 = (r: { key: PoolKey; zeroForOne: boolean }, amount: bigint) => ({ address: c.a.v4Quoter, abi: abi.v4Quoter, functionName: "quoteExactInputSingle", args: [{ poolKey: r.key, zeroForOne: r.zeroForOne, exactAmount: amount, hookData: "0x" }] });
  const read = async (calls: (ReturnType<typeof onV3> | ReturnType<typeof onV4>)[]): Promise<(bigint | null)[]> => {
    if (!calls.length) return [];
    // Two-step routes share their first step, so each question is asked once.
    const name = (x: (typeof calls)[number]) => JSON.stringify([x.address, x.args], (_, v) => (typeof v === "bigint" ? v.toString() : v)), once = new Map(calls.map((x) => [name(x), x]));
    const res = await c.client.multicall({ contracts: [...once.values()] as any, batchSize: 0 });
    const got = new Map([...once.keys()].map((k, i) => [k, res[i].status === "success" ? ((res[i].result as any)[0] as bigint) : null]));
    return calls.map((x) => got.get(name(x)) ?? null);
  };
  const first = await read(asks.map(({ route: r, amount }) => (r.kind === "v3" || (r.kind === "via" && r.buy) ? onV3(r.path, amount) : onV4(r as any, amount))));
  const next = asks.flatMap(({ route: r }, i) => (r.kind === "via" && first[i] ? [{ i, r, amount: first[i]! }] : []));
  const second = await read(next.map(({ r, amount }) => (r.buy ? onV4(r, amount) : onV3(r.path, amount))));
  asks.forEach(({ route }, i) => { if (route.kind === "via") first[i] = null; });
  next.forEach(({ i }, k) => { first[i] = second[k]; });
  return first;
}
const impactOf = (full: bigint, amount: bigint, small: bigint | null, probe: bigint) =>
  small ? Math.round(Math.max(0, 100 - Number((full * probe * 1_000_000n) / (small * amount)) / 10_000) * 100) / 100 : null;

/** Best pool for several purchases paid in ETH, in as few chain reads as possible. */
export async function quoteBasket(c: Ctx, legs: { token: Token; amount: bigint }[]): Promise<(Quote | null)[]> {
  const best: (Quote | null)[] = [];
  for (let i = 0; i < legs.length; i += 2) { // more than two in one read is too heavy for the RPC
    const part = legs.slice(i, i + 2), asks = part.map((l) => uniswapRoutes(c, ETH, l.token.address).map((route) => ({ route, amount: l.amount })));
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

/** Whether a small purchase finds a usable pool, paid in ETH or in USDG. A token is left out when the chain did not answer. */
async function usable(c: Ctx, tokens: Address[], pay: Address, amount: bigint): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (let i = 0; i < tokens.length; i += 2) { // more than two in one read is too heavy for the RPC
    const part = tokens.slice(i, i + 2), asks = part.map((t) => uniswapRoutes(c, pay, t).map((route) => ({ route, amount })));
    const flat = await quotePools(c, asks.flat());
    if (flat.every((x) => x === null)) continue; // a busy RPC looks the same as no pool
    let at = 0;
    const best = asks.map((a) => a.reduce<{ route: Route; n: bigint } | null>((b, { route }) => { const n = flat[at++]; return n && (!b || n > b.n) ? { route, n } : b; }, null));
    const live = best.flatMap((b, k) => (b ? [{ b, k }] : [])), small = await quotePools(c, live.map(({ b }) => ({ route: b.route, amount: amount / 1000n })));
    best.forEach((b, k) => { if (!b) out[part[k].toLowerCase()] = false; });
    live.forEach(({ b, k }, j) => { const impact = impactOf(b.n, amount, small[j], amount / 1000n); if (impact !== null) out[part[k].toLowerCase()] = impact <= 15; });
  }
  return out;
}
export type PayWith = "ETH" | "USDG" | null;
/** What each token can be bought with. ETH comes first; USDG is tried for the rest. */
export async function findPayWith(c: Ctx, tokens: Address[]): Promise<Record<string, PayWith>> {
  const eth = await usable(c, tokens, ETH, 10n ** 16n), rest = tokens.filter((t) => eth[t.toLowerCase()] === false), out: Record<string, PayWith> = {};
  const usdg = rest.length ? await usable(c, rest, c.a.usdg, 15_000_000n) : {};
  for (const [k, ok] of Object.entries(eth)) if (ok) out[k] = "ETH"; else if (k in usdg) out[k] = usdg[k] ? "USDG" : null;
  return out;
}

/** Middle price in USDG of tokens that trade only in a plain Uniswap v4 pool: buys and sells back a little, so the pool fee cancels out. */
export async function v4Prices(c: Ctx, tokens: Address[]): Promise<Record<string, number>> {
  const spend = 10_000_000n, out: Record<string, number> = {};
  const asks = tokens.flatMap((t) => uniswapRoutes(c, c.a.usdg, t).flatMap((route) => (route.kind === "v4" ? [{ t, route }] : [])));
  const got = await quotePools(c, asks.map(({ route }) => ({ route, amount: spend })));
  const live = asks.flatMap((a, i) => (got[i] ? [{ ...a, got: got[i]! }] : []));
  const back = await quotePools(c, live.map((a) => ({ route: { ...a.route, zeroForOne: !a.route.zeroForOne }, amount: a.got })));
  const kept: Record<string, number> = {};
  live.forEach((a, i) => {
    const share = back[i] ? Number(back[i]) / Number(spend) / (1 - a.route.key.fee / 1e6) ** 2 : 0, k = a.t.toLowerCase();
    // A nearly empty pool returns much less than went in, and its price means nothing.
    if (share > 0.97 && share > (kept[k] ?? 0)) { kept[k] = share; out[k] = Number((Math.sqrt(Number(spend) * Number(back[i])) / 1e6 / (Number(a.got) / 1e18)).toPrecision(7)); }
  });
  return out;
}

/** One transaction that buys every asset of a basket with ETH, through Uniswap's Universal Router. */
export function buildBasket(c: Ctx, legs: { token: Token; amount: bigint; minOut: bigint; quote: Quote }[], x: { wallet: Address; deadline: bigint; fee: Fee | null }): { to: Address; value: bigint; data: Hex } {
  const cmds: number[] = [], inputs: Hex[] = [], fee = x.fee && x.fee.bps > 0 ? x.fee : null;
  const add = (cmd: number, types: string[], values: unknown[]) => { cmds.push(cmd); inputs.push(encodeAbiParameters(types.map((type) => ({ type })) as any, values as any)); };
  const viaWeth = legs.filter((l) => l.quote.route.kind === "v3" || l.quote.route.kind === "via").reduce((s, l) => s + l.amount, 0n);
  if (viaWeth) add(0x0b, ["address", "uint256"], [ROUTER_ITSELF, viaWeth]); // WRAP_ETH
  for (const l of legs) {
    const gross = fee ? (l.minOut * 10_000n + BigInt(9_999 - fee.bps)) / BigInt(10_000 - fee.bps) : l.minOut, r = l.quote.route;
    if (r.kind === "v3") {
      // V3_SWAP_EXACT_IN. This router also reads a list of minimum prices per hop and reverts with
      // SliceOutOfBounds when it is missing. Empty means no extra limit: `gross` still protects the total.
      add(0x00, ["address", "uint256", "uint256", "bytes", "bool", "uint256[]"], [fee ? ROUTER_ITSELF : x.wallet, l.amount, gross, r.path, false, []]);
      if (fee) {
        add(0x06, ["address", "address", "uint256"], [l.token.address, fee.wallet, BigInt(fee.bps)]); // PAY_PORTION
        add(0x04, ["address", "address", "uint256"], [l.token.address, x.wallet, l.minOut]); // SWEEP
      }
    } else if (r.kind === "v4") { cmds.push(0x10); inputs.push(v4Input(r, { address: ETH, symbol: "ETH", name: "Ether", decimals: 18, native: true }, l.token, l.amount, gross, l.minOut, fee)); }
    else if (r.kind === "via") for (const [cmd, input] of viaBuy(c, r, l.token, l.amount, gross, l.minOut, fee)) { cmds.push(cmd); inputs.push(input); }
  }
  const value = legs.reduce((s, l) => s + l.amount, 0n);
  return { to: c.a.universalRouter, value, data: encodeFunctionData({ abi: abi.universalRouter, functionName: "execute", args: [encodePacked(cmds.map(() => "uint8") as any, cmds as any), inputs, x.deadline] }) };
}

/** How many permissions a sale still needs on Uniswap v3 and on v4. Null when the chain did not answer. */
async function signaturesLeft(c: Ctx, token: Address, wallet: Address, amount: bigint): Promise<{ v3: number; v4: number } | null> {
  const r = await c.client.multicall({ contracts: [
    { address: token, abi: abi.erc20, functionName: "allowance", args: [wallet, c.a.v3Router] },
    { address: token, abi: abi.erc20, functionName: "allowance", args: [wallet, c.a.permit2] },
    { address: c.a.permit2, abi: abi.permit2, functionName: "allowance", args: [wallet, token, c.a.universalRouter] },
  ] as any });
  if (r.some((x) => x.status !== "success")) return null;
  const [router, permit, inner] = r.map((x) => x.result) as [bigint, bigint, readonly [bigint, number]];
  return { v3: router < amount ? 1 : 0, v4: (permit < amount ? 1 : 0) + (inner[0] < amount || Number(inner[1]) < Math.floor(Date.now() / 1000) + 120 ? 1 : 0) };
}
/** Routes this close to the best price (0.3%) count as equal, and the one with the fewest signatures left wins. */
const NEAR_BPS = 30n;

/** Quotes every route at full size, then the best one at 1/1000 of it to get the price impact. */
export async function bestQuote(c: Ctx, tokenIn: Token, tokenOut: Token, amountIn: bigint, wallet: Address, withImpact = true): Promise<Quote | null> {
  const list = await routes(c, tokenIn.address, tokenOut.address);
  const pools = list.filter((r) => r.kind !== "curve");
  const quote = (rs: Route[], amount: bigint) => quotePools(c, rs.map((route) => ({ route, amount })));

  const probe = amountIn / 1000n > 0n ? amountIn / 1000n : 1n;
  const found: { route: Route; amountOut: bigint; small?: bigint | null }[] = [];
  (await quote(pools, amountIn)).forEach((n, i) => { if (n) found.push({ route: pools[i], amountOut: n }); });
  for (const r of list) if (r.kind === "curve") {
    const [full, small] = await curveQuote(c, r.curve, r.side, [amountIn, probe], wallet);
    if (full) found.push({ route: r, amountOut: full, small });
  }
  if (!found.length) return null;
  const top = (l: typeof found) => l.reduce((x, y) => (y.amountOut > x.amountOut ? y : x));
  let best = top(found);
  // v3 and v4 need separate permissions, so a sale stays on the one the wallet already allowed.
  const near = found.filter((x) => x.amountOut * 10_000n >= best.amountOut * (10_000n - NEAR_BPS)), v3 = near.filter((x) => x.route.kind === "v3"), v4 = near.filter((x) => x.route.kind === "v4" || x.route.kind === "via");
  if (withImpact && !same(tokenIn.address, ETH) && !same(wallet, ETH) && best.route.kind !== "curve" && v3.length && v4.length) {
    const left = await signaturesLeft(c, tokenIn.address, wallet, amountIn).catch(() => null);
    if (left && left.v3 !== left.v4) best = top(left.v3 < left.v4 ? v3 : v4);
  }
  if (!withImpact) return { route: best.route, amountOut: best.amountOut, impactPct: null };
  const small = best.small !== undefined ? best.small : (await quote([best.route], probe))[0];
  return { route: best.route, amountOut: best.amountOut, impactPct: impactOf(best.amountOut, amountIn, small, probe) };
}

export interface Fee { bps: number; wallet: Address }

export interface BuildInput { tokenIn: Token; tokenOut: Token; amountIn: bigint; minOut: bigint; wallet: Address; deadline: bigint; fee: Fee | null }

/** minOut is what the wallet must receive after the fee. */
export function buildSwap(c: Ctx, q: Quote, x: BuildInput): { to: Address; value: bigint; data: Hex } {
  const value = x.tokenIn.native ? x.amountIn : 0n;
  const fee = x.fee && x.fee.bps > 0 ? x.fee : null;
  // Smallest total whose remainder after the fee still covers minOut.
  const gross = fee ? (x.minOut * 10_000n + BigInt(9_999 - fee.bps)) / BigInt(10_000 - fee.bps) : x.minOut;

  if (q.route.kind === "curve") {
    const args = [x.amountIn, x.minOut, x.wallet] as const;
    return { to: q.route.curve, value, data: encodeFunctionData({ abi: abi.curve, functionName: q.route.side, args }) };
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

  if (q.route.kind === "via") {
    const steps = q.route.buy ? [[0x0b, wrapInput(x.amountIn)] as [number, Hex], ...viaBuy(c, q.route, x.tokenOut, x.amountIn, gross, x.minOut, fee)] : viaSell(c, q.route, x.tokenIn, x.amountIn, gross, x.minOut, x.wallet, fee);
    return { to: c.a.universalRouter, value, data: encodeFunctionData({ abi: abi.universalRouter, functionName: "execute", args: [encodePacked(steps.map(() => "uint8") as any, steps.map(([cmd]) => cmd) as any), steps.map(([, input]) => input), x.deadline] }) };
  }

  return { to: c.a.universalRouter, value, data: encodeFunctionData({ abi: abi.universalRouter, functionName: "execute", args: ["0x10", [v4Input(q.route, x.tokenIn, x.tokenOut, x.amountIn, gross, x.minOut, fee)], x.deadline] }) };
}

/** The router on Robinhood Chain reads a minimum price per hop before the hook data. Without that field, pools that
 *  do not hold ETH revert. 0 means no extra limit: the minimum amount still guards the trade. Simulated on 28 December 2026. */
const v4Single = (route: { key: PoolKey; zeroForOne: boolean }, amountIn: bigint, least: bigint): Hex => encodeAbiParameters(
  [{ type: "tuple", components: [
    { name: "poolKey", type: "tuple", components: [
      { name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" },
      { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] },
    { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" },
    { name: "amountOutMinimum", type: "uint128" }, { name: "minHopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }],
  [{ poolKey: route.key, zeroForOne: route.zeroForOne, amountIn, amountOutMinimum: least, minHopPriceX36: 0n, hookData: "0x" }],
);
type Via = Extract<Route, { kind: "via" }>;
const pack = (types: string[], values: unknown[]): Hex => encodeAbiParameters(types.map((type) => ({ type })) as any, values as any);
const wrapInput = (amount: bigint) => pack(["address", "uint256"], [ROUTER_ITSELF, amount]);
const v3Input = (amount: bigint, least: bigint, path: Hex) => pack(["address", "uint256", "uint256", "bytes", "bool", "uint256[]"], [ROUTER_ITSELF, amount, least, path, false, []]);
const v4Actions = (list: [number, Hex][]): Hex => pack(["bytes", "bytes[]"], [encodePacked(list.map(() => "uint8") as any, list.map(([a]) => a) as any), list.map(([, p]) => p)]);

/** WETH that the router holds becomes USDG on v3, and all of that USDG buys the token on v4. The minimum guards the end result. */
function viaBuy(c: Ctx, r: Via, token: Token, amountIn: bigint, gross: bigint, minOut: bigint, fee: Fee | null): [number, Hex][] {
  return [[0x00, v3Input(amountIn, 0n, r.path)], [0x10, v4Actions([
    [0x0b, pack(["address", "uint256", "bool"], [c.a.usdg, ALL_HELD, false])], // SETTLE from the router
    [0x06, v4Single(r, 0n, gross)], // 0 means everything that was settled
    ...(fee ? [[0x10, pack(["address", "address", "uint256"], [token.address, fee.wallet, BigInt(fee.bps)])] as [number, Hex]] : []),
    [0x0f, pack(["address", "uint256"], [token.address, minOut])],
  ])]];
}

/** The token becomes USDG on v4, all of that USDG becomes WETH on v3, and it leaves the router as ETH. */
function viaSell(c: Ctx, r: Via, token: Token, amountIn: bigint, gross: bigint, minOut: bigint, wallet: Address, fee: Fee | null): [number, Hex][] {
  return [[0x10, v4Actions([
    [0x06, v4Single(r, amountIn, 0n)],
    [0x0c, pack(["address", "uint256"], [token.address, amountIn])],
    [0x0e, pack(["address", "address", "uint256"], [c.a.usdg, ROUTER_ITSELF, 0n])], // TAKE everything into the router
  ])], [0x00, v3Input(ALL_HELD, gross, r.path)],
  [0x0c, pack(["address", "uint256"], [ROUTER_ITSELF, gross])], // UNWRAP_WETH
  ...(fee ? [[0x06, pack(["address", "address", "uint256"], [ETH, fee.wallet, BigInt(fee.bps)])] as [number, Hex]] : []),
  [0x04, pack(["address", "address", "uint256"], [ETH, wallet, minOut])]];
}

/** Uniswap v4 step for the Universal Router. */
function v4Input(route: Extract<Route, { kind: "v4" }>, tokenIn: Token, tokenOut: Token, amountIn: bigint, gross: bigint, minOut: bigint, fee: Fee | null): Hex {
  const swap = v4Single(route, amountIn, gross);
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
  const spender = q.route.kind === "curve" ? q.route.curve : q.route.kind === "v3" ? c.a.v3Router : c.a.permit2;
  const allowance = await c.client.readContract({ address: token.address, abi: abi.erc20, functionName: "allowance", args: [wallet, spender] });
  if (allowance < amount) {
    return { spender, via: "token", why: q.route.kind !== "v3" && q.route.kind !== "curve" ? "Uniswap v4 moves tokens through Permit2" : "The swap contract needs permission for this amount" };
  }
  if (q.route.kind !== "v4" && q.route.kind !== "via") return null;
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
  const r = await c.client.multicall({
    contracts: [500, 3000, 100, 10000].map((f) => ({ address: c.a.v3Quoter, abi: abi.v3Quoter, functionName: "quoteExactInput" as const, args: [v3Path([c.a.weth, c.a.usdg], [f]), 10n ** 16n] as const })),
    batchSize: 0,
  });
  const best = r.reduce((m, x) => (x.status === "success" && (x.result as any)[0] > m ? (x.result as any)[0] : m), 0n);
  return best ? Number(best) / 1e4 : null; // 0.01 ETH in USDG (6 decimals)
}

/** The ETH side of this trade has only nearly empty pools, while the USDG side trades well. */
export class BestWithUsdg extends UserError {
  constructor(public swap: { from: string; to: string; amount: string | null }) { super("Best price is with USDG."); }
}
/** The same limit as the check on the slip: above it a price comes from a pool that is too small for the trade. */
export const MAX_IMPACT = 15;
/** Call this before showing a price. It points to USDG when that is where the token really trades. */
export async function preferUsdg(c: Ctx, q: Quote | null, i: Token, o: Token, amount: bigint, wallet: Address): Promise<void> {
  if (q && (q.impactPct === null || q.impactPct <= MAX_IMPACT)) return;
  const isEth = (t: Token) => t.native || same(t.address, c.a.weth), buying = isEth(i), other = buying ? o : i;
  if (buying === isEth(o) || same(other.address, c.a.usdg)) return;
  const usdg: Token = { address: c.a.usdg, symbol: "USDG", name: "Global Dollar", decimals: 6, native: false } as Token;
  const price = buying ? await ethPrice(c) : null, spend = buying ? (price ? BigInt(Math.round((Number(amount) / 1e18) * price * 100)) * 10_000n : 0n) : amount;
  if (spend <= 0n) return;
  const u = await (buying ? bestQuote(c, usdg, o, spend, wallet) : bestQuote(c, i, usdg, spend, wallet));
  if (!u || u.impactPct === null || u.impactPct > MAX_IMPACT) return;
  throw new BestWithUsdg(buying ? { from: "USDG", to: o.symbol, amount: (Number(spend) / 1e6).toFixed(2) } : { from: i.symbol, to: "USDG", amount: null });
}

export function requireQuote(q: Quote | null, a: Token, b: Token): Quote {
  if (q) return q;
  throw new UserError(`No pool found for ${a.symbol} to ${b.symbol}. If the token launched on Pons with another pair asset, swap into that asset first.`);
}
