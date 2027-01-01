import {
  createPublicClient, custom, defineChain, erc20Abi, formatUnits, getAddress, http, isAddress,
  parseAbi, parseUnits, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { STOCK_DECIMALS, stockBySymbol } from "./stocks";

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
  /** Countries where Stock Tokens are not offered, for example "US,CA,GB,AU,SG". */
  STOCK_CLOSED_COUNTRIES?: string;
  /** Test only: JSON that replaces contract addresses, and local stand-ins for outside services. */
  ADDRESSES?: string; STOCKS?: string; DATA_TEST_URL?: string; AI_TEST_URL?: string;
}

/** Message that is safe and useful to show to the person or their AI. */
export class UserError extends Error {}

export const EXPLORER = "https://basescan.org";
export const ETH = zeroAddress;

// Checked on 27 December 2026 against the Uniswap deployment page, the Aero (Dromos Labs)
// deployment files, the Clanker v5 contract page and live reads on Base.
const ADDRESSES = {
  weth: "0x4200000000000000000000000000000000000006",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  btc: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
  v3Quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
  v3Router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  v4Quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
  universalRouter: "0x6fF5693b99212Da76ad316178A184AB56D299b43",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
  aeroFactory: "0x9CB220581b91b0C83223012FE69688b92aD07a76",
  aeroQuoter: "0x1dDfeC5058180C207F55BB77D95AcDd0d8227868",
  aeroRouter: "0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418",
  clankerFactory: "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0",
  clankerHook: "0x5E320eA6278107968C119942E57d876c5F922AcC",
} as const;

export type Addresses = Record<keyof typeof ADDRESSES, Address>;

export interface Ctx {
  env: Env;
  a: Addresses;
  client: PublicClient;
  /** For event logs, which most public endpoints refuse. */
  logs: PublicClient; logsBackup: PublicClient | null;
}

/** The RPC that answered last. Cloudflare's shared addresses are often refused by one of them, and every failed
 *  try costs time and one of the 50 outside requests a visit may make, so the one that works is asked first. */
let working = "";
/** When each RPC last refused. It is asked last for the next 30 seconds. */
const refused = new Map<string, number>();
function steady(urls: string[]) {
  const made = new Map<string, (x: any) => Promise<any>>();
  const ask = (u: string) => { if (!made.has(u)) made.set(u, http(u, { retryCount: 0, timeout: 7_000 })({ retryCount: 0 }).request as any); return made.get(u)!; };
  return custom({
    async request(x: any) {
      const late = Date.now() - 30_000, tired = (u: string) => (refused.get(u) ?? 0) > late;
      const rest = urls.filter((u) => u !== working);
      const order = [...(urls.includes(working) ? [working] : []), ...rest.filter((u) => !tired(u)), ...rest.filter(tired)];
      let last: unknown;
      for (const u of order) {
        try { const r = await ask(u)(x); working = u; return r; } catch (e) {
          if (reason(e).reverted) { working = u; throw e; }
          last = e; refused.set(u, Date.now()); if (working === u) working = "";
          console.warn("rpc", new URL(u).host, x.method, String((e as any)?.status ?? (e as any)?.details ?? (e as any)?.message).slice(0, 120));
        }
      }
      throw last;
    },
  }, { retryCount: 0 });
}

export function context(env: Env): Ctx {
  const a = { ...ADDRESSES, ...(env.ADDRESSES ? JSON.parse(env.ADDRESSES) : {}) } as Addresses;
  const own = env.PRIVATE_RPC_URL?.trim(), rpc = own || env.RPC_URL;
  const all = [...new Set([rpc, env.RPC_URL, ...(env.RPC_BACKUPS ?? "").split(",").map((x) => x.trim()).filter(Boolean)])];
  const chain = defineChain({
    id: 8453,
    name: "Base",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    contracts: { multicall3: { address: a.multicall3 } },
  });
  const client = createPublicClient({
    chain,
    transport: steady(all),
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
  aeroFactory: parseAbi(["function getPool(address a, address b, int24 tickSpacing) view returns (address)"]),
  aeroPool: parseAbi(["function liquidity() view returns (uint128)"]),
  aeroQuoter: parseAbi(["function quoteExactInput(address[] pools, address tokenIn, uint256 amountIn) view returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList)"]),
  aeroRouter: parseAbi([
    "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
    "function multicall(bytes[] data) payable returns (bytes[] results)",
    "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
    "function unwrapWETH9WithFee(uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient) payable",
    "function sweepTokenWithFee(address token, uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient) payable",
    "function refundETH() payable",
  ]),
  multicall3: parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]),
  clankerFactory: parseAbi([
    "function creatorRights(address token) view returns ((address originalCreator, address currentCreator, address pendingCreator, address creatorFeeRecipient, bytes32 poolId, bool metadataEditable) rights)",
    "function isLaunchToken(address token) view returns (bool)",
    "function tickSpacing() view returns (int24)",
  ]),
  clankerHook: parseAbi([
    "struct ProtocolFee { uint32 protocolTaxShare; uint32 minimumProtocolFeeRate; uint32 maximumProtocolFeeRate; address protocolFeeRecipient; }",
    "struct AntiSnipe { uint32 startTotalFeeRate; uint32 windowSeconds; }",
    "struct Tax { uint32 buyTaxRate; uint32 sellTaxRate; uint32 creatorAllocationShare; uint32 burnAllocationShare; uint32 dividendAllocationShare; uint32 integratorAllocationShare; uint256 minimumDividendHolding; }",
    "function poolConfig(bytes32 poolId) view returns (bool initialized, bool tokenIsCurrency0, address token, address quoteToken, address currentCreator, address creatorFeeRecipient, ProtocolFee protocolFeeConfiguration, AntiSnipe antiSnipeConfiguration, uint48 launchTime, bool antiSnipeEnabled, address integratorFeeRecipient, address dividend, Tax taxConfiguration)",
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

/** Accepts ETH, WETH, USDC, cbBTC, an official stock ticker such as NVDA, or a token address. */
export async function resolveToken(c: Ctx, input: string, label = "Token"): Promise<Token> {
  const key = input.trim().toUpperCase().replace(/^\$/, "");
  if (key === "ETH" || same(input.trim(), ETH)) return { address: ETH, symbol: "ETH", name: "Ether", decimals: 18, native: true };
  const alias: Record<string, Address> = { WETH: c.a.weth, USDC: c.a.usdc, CBBTC: c.a.btc, BTC: c.a.btc };
  const stock = stockBySymbol(c, key);
  if (stock) return { address: stock.address, symbol: stock.symbol, name: stock.name, decimals: STOCK_DECIMALS, native: false };
  if (!alias[key] && !input.trim().startsWith("0x")) {
    throw new UserError(`"${clean(input, 24)}" is not a name Averent knows. Use ETH, WETH, USDC, cbBTC, a stock ticker such as NVDA, or paste a contract address.`);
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
  if (decimals.status !== "success") throw new UserError(`${label}: ${address} is not a token on Base.`);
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
