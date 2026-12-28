import {
  createPublicClient, defineChain, erc20Abi, fallback, formatUnits, getAddress, http, isAddress,
  parseAbi, parseUnits, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { stockBySymbol } from "./stocks";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  RPC_URL: string;
  /** Optional secret. Used instead of RPC_URL when set. */
  PRIVATE_RPC_URL?: string;
  /** Public endpoints, separated by commas, used in this order when the first one refuses. */
  RPC_BACKUPS?: string;
  /** Public endpoint that reads event logs, at most 1,000 blocks at a time. */
  LOGS_BACKUP?: string;
  FEE_BPS?: string;
  FEE_WALLET?: string;
  AI?: unknown;
  RATE_AI?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** The project's own token. Shown in the menu bar when set. */
  TOKEN_ADDRESS?: string; TOKEN_SYMBOL?: string;
  /** Countries where Stock Tokens are not offered, for example "US,CA,GB,CH". */
  STOCK_CLOSED_COUNTRIES?: string;
  /** Test only: JSON that replaces contract addresses, and local stand-ins for outside services. */
  ADDRESSES?: string; STOCKS?: string; DATA_TEST_URL?: string; AI_TEST_URL?: string;
}

/** Message that is safe and useful to show to the person or their AI. */
export class UserError extends Error {}

export const EXPLORER = "https://robinhoodchain.blockscout.com";
export const ETH = zeroAddress;

// Checked on 22 December 2026 against the Uniswap deployment pages, the Pons
// contract pages and live transactions on Robinhood Chain.
const ADDRESSES = {
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  pons: "0x39dBED3a2bd333467115dE45665cC57F813C4571",
  v3Quoter: "0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7",
  v3Router: "0xCaf681a66D020601342297493863E78C959E5cb2",
  v4Quoter: "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94",
  universalRouter: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
  ponsV2: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e",
  ponsV3: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
} as const;

export type Addresses = Record<keyof typeof ADDRESSES, Address>;

export interface Ctx {
  env: Env;
  a: Addresses;
  client: PublicClient;
  /** For event logs, which most public endpoints refuse. */
  logs: PublicClient; logsBackup: PublicClient | null;
}

export function context(env: Env): Ctx {
  const a = { ...ADDRESSES, ...(env.ADDRESSES ? JSON.parse(env.ADDRESSES) : {}) } as Addresses;
  const own = env.PRIVATE_RPC_URL?.trim(), rpc = own || env.RPC_URL;
  const all = [...new Set([rpc, env.RPC_URL, ...(env.RPC_BACKUPS ?? "").split(",").map((x) => x.trim()).filter(Boolean)])];
  const chain = defineChain({
    id: 4663,
    name: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    contracts: { multicall3: { address: a.multicall3 } },
  });
  const client = createPublicClient({
    chain,
    // Each address gets one try, then the next one answers. The whole round is repeated once.
    transport: fallback(all.map((u) => http(u, { retryCount: 0, timeout: 10_000 })), { retryCount: 1, retryDelay: 250 }),
  }) as PublicClient;
  const reader = (u: string) => createPublicClient({ chain, transport: http(u, { retryCount: 1, retryDelay: 300, timeout: 10_000 }) }) as PublicClient;
  return { env, a, client, logs: reader(env.RPC_URL), logsBackup: env.LOGS_BACKUP ? reader(env.LOGS_BACKUP) : null };
}

export const abi = {
  erc20: erc20Abi,
  ownable: parseAbi(["function owner() view returns (address)"]),
  weth: parseAbi(["function deposit() payable", "function withdraw(uint256 amount)"]),
  v3Quoter: parseAbi([
    "function quoteExactInput(bytes path, uint256 amountIn) view returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
  ]),
  v3Router: parseAbi([
    "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
    "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
    "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
    "function unwrapWETH9WithFee(uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient) payable",
    "function sweepTokenWithFee(address token, uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient) payable",
  ]),
  v4Quoter: parseAbi([
    "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
    "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
    "function quoteExactInputSingle(QuoteExactSingleParams params) view returns (uint256 amountOut, uint256 gasEstimate)",
  ]),
  universalRouter: parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]),
  permit2: parseAbi([
    "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
    "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  ]),
  pons: parseAbi([
    "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
    "function getLaunchedToken(address token) view returns (LaunchedToken)",
    "function hookOf(address token) view returns (address)",
    "function memeHook() view returns (address)",
  ]),
  curve: parseAbi([
    "function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) payable returns (uint256 tokensOut)",
    "function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient) returns (uint256 quoteOut)",
    "function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)",
    "function realQuoteReserve() view returns (uint256)",
    "function feeBps() view returns (uint256)",
    "function creatorTaxBps() view returns (uint256)",
    "function currentSnipeTaxBps(address recipient) view returns (uint256)",
  ]),
};

/** Names on chain are written by strangers: strip control characters and cap the length. */
export function clean(text: unknown, max = 40): string {
  const s = String(text ?? "").normalize("NFKC").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export const short = (x: string) => `${x.slice(0, 6)}…${x.slice(-4)}`;
export const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();

export function toAddress(value: string, label: string): Address {
  const v = value.trim();
  if (!isAddress(v, { strict: false })) throw new UserError(`${label} must be a 0x address with 40 characters after 0x.`);
  // A mixed-case address carries a checksum. A wrong one means a typo.
  if (/[a-f]/.test(v.slice(2)) && /[A-F]/.test(v.slice(2)) && !isAddress(v)) {
    throw new UserError(`${label} has a typo: its checksum does not match.`);
  }
  return getAddress(v.toLowerCase());
}

export interface Token { address: Address; symbol: string; name: string; decimals: number; native: boolean }

/** Accepts ETH, WETH, USDG, PONS, an official stock ticker such as NVDA, or a token address. */
export async function resolveToken(c: Ctx, input: string, label = "Token"): Promise<Token> {
  const key = input.trim().toUpperCase().replace(/^\$/, "");
  if (key === "ETH" || same(input.trim(), ETH)) return { address: ETH, symbol: "ETH", name: "Ether", decimals: 18, native: true };
  const alias: Record<string, Address> = { WETH: c.a.weth, USDG: c.a.usdg, PONS: c.a.pons };
  const stock = stockBySymbol(c, key);
  if (stock) return { address: stock.address, symbol: stock.symbol, name: stock.name, decimals: 18, native: false };
  if (!alias[key] && !input.trim().startsWith("0x")) {
    throw new UserError(`"${clean(input, 24)}" is not a name Averent knows. Use ETH, WETH, USDG, PONS, a stock ticker such as NVDA, or paste a contract address.`);
  }
  const address = alias[key] ?? toAddress(input, label);
  const [name, symbol, decimals] = await c.client.multicall({
    contracts: [
      { address, abi: abi.erc20, functionName: "name" },
      { address, abi: abi.erc20, functionName: "symbol" },
      { address, abi: abi.erc20, functionName: "decimals" },
    ],
  });
  // A busy network says nothing about the token.
  if (decimals.status !== "success" && /HTTP request failed|RPC Request failed|took too long|too many requests/i.test(String((decimals.error as Error)?.message))) throw decimals.error;
  if (decimals.status !== "success") throw new UserError(`${label}: ${address} is not a token on Robinhood Chain.`);
  return { address, native: false, decimals: Number(decimals.result), name: clean(name.result, 40), symbol: clean(symbol.result, 16) || short(address) };
}

export function toAmount(value: string, t: Token): bigint {
  const v = value.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(v)) throw new UserError(`Amount "${clean(value, 20)}" is not a number. Write it like 0.05.`);
  if ((v.split(".")[1] ?? "").length > t.decimals) throw new UserError(`${t.symbol} supports ${t.decimals} decimals at most.`);
  const n = parseUnits(v, t.decimals);
  if (n === 0n) throw new UserError("Amount must be more than 0.");
  return n;
}

export function fmt(amount: bigint, decimals: number, digits = 6): string {
  const s = formatUnits(amount, decimals);
  const [i, f = ""] = s.split(".");
  const whole = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (!f) return whole;
  // Small numbers keep their first significant digits instead of rounding to 0.
  const lead = i === "0" ? f.search(/[1-9]/) : 0;
  const cut = f.slice(0, Math.max(digits, i === "0" ? lead + 4 : 0)).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole;
}

/** For balances and estimates. Large numbers drop decimals nobody reads. */
export const amountText = (n: bigint, t: Token) => `${fmt(n, t.decimals, n >= 1000n * 10n ** BigInt(t.decimals) ? 2 : 6)} ${t.symbol}`;
/** For amounts the person signs. Nothing is rounded. */
export const exactText = (n: bigint, t: Token) => `${fmt(n, t.decimals, t.decimals)} ${t.symbol}`;

/** Reads the revert reason without leaking provider internals. */
export function reason(e: unknown): { reverted: boolean; text: string } {
  const err = e as { walk?: (f: (x: unknown) => boolean) => any; shortMessage?: string; message?: string };
  const seen: string[] = [];
  let cur: any = err;
  for (let i = 0; cur && i < 8; i++) { seen.push(cur.name ?? "", cur.shortMessage ?? cur.message ?? "", cur.details ?? ""); cur = cur.cause; }
  const all = seen.join(" | ");
  const reverted = /revert|ExecutionReverted|insufficient funds|exceeds (the )?balance|InsufficientFunds/i.test(all);
  if (/insufficient funds|exceeds the balance/i.test(all)) return { reverted: true, text: "The wallet does not hold enough ETH for this amount plus gas." };
  const m = /reverted with reason(?: string)?:?\s*"?([^"\n|]{2,120})|execution reverted:?\s*([^"\n|]{2,120})/i.exec(all);
  return { reverted, text: clean((m?.[1] ?? m?.[2] ?? "").replace(/\.$/, ""), 120) };
}

export type { Address, Hex };
