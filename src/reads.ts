import { toFunctionSelector, type Address, type Hex } from "viem";
import { reason, type Ctx, UserError } from "./chain";

/* Many small reads in one request. viem's own multicall is thorough but costs far more processor time than the
   free Cloudflare plan allows per visit, so the few calls a price needs are written out here by hand. */
export interface Ask { to: Address; data: string }
const sel = (f: string) => toFunctionSelector(`function ${f}`).slice(2);
const SEL = {
  aggregate: sel("aggregate3((address,bool,bytes)[])"), getPool: sel("getPool(address,address,int24)"), liquidity: sel("liquidity()"), slot0: sel("slot0()"),
  balanceOf: sel("balanceOf(address)"), latestRound: sel("latestRoundData()"), v3: sel("quoteExactInput(bytes,uint256)"), aero: sel("quoteExactInput(address[],address,uint256)"),
  v4: sel("quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))"),
};
const word = (n: bigint | number) => n.toString(16).padStart(64, "0"), addr = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const padded = (hex: string) => hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");

export const asks = {
  getPool: (to: Address, a: Address, b: Address, spacing: number): Ask => ({ to, data: SEL.getPool + addr(a) + addr(b) + word(spacing) }),
  liquidity: (to: Address): Ask => ({ to, data: SEL.liquidity }),
  slot0: (to: Address): Ask => ({ to, data: SEL.slot0 }),
  latestRound: (to: Address): Ask => ({ to, data: SEL.latestRound }),
  balanceOf: (to: Address, who: Address): Ask => ({ to, data: SEL.balanceOf + addr(who) }),
  v3: (to: Address, path: Hex, amount: bigint): Ask => ({ to, data: SEL.v3 + word(64) + word(amount) + word((path.length - 2) / 2) + padded(path.slice(2)) }),
  aero: (to: Address, pools: Address[], tokenIn: Address, amount: bigint): Ask => ({ to, data: SEL.aero + word(96) + addr(tokenIn) + word(amount) + word(pools.length) + pools.map(addr).join("") }),
  v4: (to: Address, k: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }, zeroForOne: boolean, amount: bigint): Ask =>
    ({ to, data: SEL.v4 + word(32) + addr(k.currency0) + addr(k.currency1) + word(k.fee) + word(k.tickSpacing) + addr(k.hooks) + word(zeroForOne ? 1 : 0) + word(amount) + word(256) + word(0) }),
};

/** One aggregate3 call on Multicall3. Every read may fail on its own. */
export function pack(list: Ask[]): Hex {
  const offsets: string[] = [], bodies: string[] = []; let at = list.length * 32;
  for (const { to, data } of list) {
    const body = addr(to) + word(1) + word(96) + word(data.length / 2) + padded(data);
    offsets.push(word(at)); bodies.push(body); at += body.length / 2;
  }
  return `0x${SEL.aggregate}${word(32)}${word(list.length)}${offsets.join("")}${bodies.join("")}`;
}
/** The raw answer of each read, or null when that read failed. */
export function unpack(hex: string, n: number): (string | null)[] {
  const s = hex.slice(2), int = (at: number) => parseInt(s.slice(at, at + 64), 16), start = int(0) * 2;
  if (int(start) !== n) throw new Error("unexpected answer");
  const base = start + 64;
  return Array.from({ length: n }, (_, i) => {
    const at = base + int(base + i * 64) * 2;
    if (int(at) !== 1) return null;
    const data = at + int(at + 64) * 2, size = int(data) * 2;
    return size ? s.slice(data + 64, data + 64 + size) : null;
  });
}

export const BUSY = "Base is busy right now. Try again in a moment.";
/** Asks again when the network was busy, so a busy network never looks like a missing pool. */
export async function read(c: Ctx, list: Ask[]): Promise<(string | null)[]> {
  if (!list.length) return [];
  const params = [{ to: c.a.multicall3, data: pack(list) }, "latest"] as any;
  for (let i = 0; ; i++) {
    try {
      const r = await c.client.request({ method: "eth_call", params });
      return unpack(r as string, list.length);
    } catch (e) {
      if (reason(e).reverted) return list.map(() => null);
      if (i === 1) { console.error("read", list.length, String((e as any)?.details ?? (e as any)?.message).slice(0, 200)); throw new UserError(BUSY); }
      await new Promise((ok) => setTimeout(ok, 350 * (i + 1)));
    }
  }
}
/** The n-th 32-byte value of an answer. */
export const uint = (x: string | null, n = 0): bigint | null => (x && x.length >= (n + 1) * 64 ? BigInt("0x" + x.slice(n * 64, (n + 1) * 64)) : null);
export const address = (x: string | null): Address | null => (x && x.length >= 64 && !/^0+$/.test(x.slice(24, 64)) ? `0x${x.slice(24, 64)}` : null);
