import { decodeFunctionData, hexToBigInt, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { abi, amountText, clean, fmt, reason, same, short, type Ctx, type Token } from "./chain";
import { clankerLaunch, ethValue, type Launch } from "./swap";
import { stockByAddress, stocks } from "./stocks";

export type Level = "pass" | "warn" | "block";
export interface Check { id: string; level: Level; text: string }

/** Limits the person puts in their own MCP URL. */
export interface Policy {
  wallet: Address | null;
  maxEth: bigint | null;
  strict: boolean;
  recipients: Address[];
}

export const verdictOf = (checks: Check[]): Level =>
  checks.some((x) => x.level === "block") ? "block" : checks.some((x) => x.level === "warn") ? "warn" : "pass";

export async function isPaused(c: Ctx, wallet: Address): Promise<boolean> {
  return !!(await c.env.DB.prepare("SELECT 1 FROM pauses WHERE wallet = ?").bind(wallet.toLowerCase()).first());
}

/** Runs the exact transaction against the latest block without sending it. */
export async function simulate(c: Ctx, tx: { from: Address; to: Address; value: bigint; data: Hex }, tries = 2): Promise<{ check: Check; gas: bigint | null; result: Hex | null }> {
  try {
    const [call, gas] = await Promise.all([
      c.client.call({ account: tx.from, to: tx.to, value: tx.value, data: tx.data }),
      c.client.estimateGas({ account: tx.from, to: tx.to, value: tx.value, data: tx.data }),
    ]);
    return { check: { id: "simulation", level: "pass", text: "Simulated on the latest block and it goes through." }, gas, result: call.data ?? null };
  } catch (e) {
    const r = reason(e);
    if (!r.reverted) console.error("simulate", tries, String((e as any)?.details ?? (e as any)?.message ?? e).slice(0, 300));
    // A busy network gets another try. A transaction that does not go through is final.
    if (!r.reverted && tries > 1) { await new Promise((ok) => setTimeout(ok, 500)); return simulate(c, tx, tries - 1); }
    return {
      check: { id: "simulation", level: "block", text: r.reverted ? `The simulation did not go through${r.text ? `: ${r.text}` : "."}` : "The simulation could not reach the network, so nothing was prepared. Try again in a moment." },
      gas: null, result: null,
    };
  }
}

export async function recipientChecks(c: Ctx, to: Address, from: Address, policy: Policy, token: Token): Promise<Check[]> {
  const out: Check[] = [];
  if (same(to, zeroAddress) || /^0x0{36}dead$/i.test(to)) return [{ id: "recipient", level: "block", text: "This is a burn address. Tokens sent there cannot come back." }];
  if (!token.native && same(to, token.address)) return [{ id: "recipient", level: "block", text: `This is the ${token.symbol} contract itself, not a wallet.` }];
  if (policy.recipients.length && !policy.recipients.some((r) => same(r, to))) {
    return [{ id: "recipient", level: "block", text: `${short(to)} is not on the recipient list in your URL.` }];
  }
  const twin = [from, ...policy.recipients, ...Object.values(c.a)].find((k) => !same(k, to) && k.slice(2, 6).toLowerCase() === to.slice(2, 6).toLowerCase() && k.slice(-4).toLowerCase() === to.slice(-4).toLowerCase());
  if (twin) return [{ id: "recipient", level: "block", text: `${to} looks like ${twin} but is a different address. Use the address you saved.` }];
  const [code, nonce, balance] = await Promise.all([c.client.getCode({ address: to }), c.client.getTransactionCount({ address: to }), c.client.getBalance({ address: to })]);
  if (code && code !== "0x") out.push({ id: "recipient", level: "warn", text: "The recipient is a contract. Confirm that it accepts this token." });
  else if (nonce === 0 && balance === 0n) out.push({ id: "recipient", level: "warn", text: "The recipient has no history on Base. Compare the address once more." });
  else out.push({ id: "recipient", level: "pass", text: "The recipient is an active wallet on Base." });
  return out;
}

export async function limitChecks(c: Ctx, spend: { token: Token; amount: bigint }, from: Address, policy: Policy): Promise<Check[]> {
  const out: Check[] = [];
  const balance = spend.token.native
    ? await c.client.getBalance({ address: from })
    : await c.client.readContract({ address: spend.token.address, abi: abi.erc20, functionName: "balanceOf", args: [from] });
  if (balance < spend.amount) out.push({ id: "balance", level: "block", text: `The wallet holds ${amountText(balance, spend.token)}, less than the ${amountText(spend.amount, spend.token)} needed.` });
  else if (spend.amount * 2n > balance) out.push({ id: "balance", level: "warn", text: `This uses more than half of the wallet's ${spend.token.symbol}.` });
  else out.push({ id: "balance", level: "pass", text: `The wallet holds enough ${spend.token.symbol}.` });

  if (policy.maxEth !== null) {
    const v = await ethValue(c, spend.token, spend.amount, from);
    const cap = `${fmt(policy.maxEth, 18)} ETH`;
    if (v === null) out.push({ id: "limit", level: "block", text: `No pool prices ${spend.token.symbol}, so it cannot be measured against your ${cap} limit.` });
    else if (v > policy.maxEth) out.push({ id: "limit", level: "block", text: `Worth about ${fmt(v, 18, 4)} ETH, above your limit of ${cap} per transaction.` });
    else out.push({ id: "limit", level: "pass", text: `Within your limit of ${cap} per transaction.` });
  }
  return out;
}

export async function spenderChecks(c: Ctx, spender: Address): Promise<Check[]> {
  const known: [Address, string][] = [[c.a.aeroRouter, "Aero router"], [c.a.v3Router, "Uniswap v3 router"], [c.a.permit2, "Permit2"], [c.a.universalRouter, "Uniswap Universal Router"]];
  const hit = known.find(([a]) => same(a, spender));
  if (hit) return [{ id: "spender", level: "pass", text: `The spender is the ${hit[1]}.` }];
  const code = await c.client.getCode({ address: spender });
  if (!code || code === "0x") return [{ id: "spender", level: "block", text: "The spender is a personal wallet, not a contract. Approvals go to contracts only." }];
  return [{ id: "spender", level: "warn", text: "The spender is a contract outside the known list. Approve it only if you recognise it." }];
}

const POWERS: [string, string][] = [
  ["function mint(address,uint256)", "create new tokens"],
  ["function mint(uint256)", "create new tokens"],
  ["function blacklist(address)", "block wallets"],
  ["function addBlacklist(address)", "block wallets"],
  ["function setBlacklist(address,bool)", "block wallets"],
  ["function blacklistAddress(address,bool)", "block wallets"],
  ["function freeze(address)", "freeze wallets"],
  ["function pause()", "pause transfers"],
  ["function setMaxTxAmount(uint256)", "cap trade size"],
  ["function setMaxWallet(uint256)", "cap wallet size"],
  ["function setTax(uint256,uint256)", "change the tax"],
  ["function setFees(uint256,uint256)", "change the tax"],
  ["function setTradingEnabled(bool)", "switch trading off"],
];
const POWER_SELECTORS = POWERS.map(([sig, what]) => [toFunctionSelector(sig).slice(2), what] as const);
const FAMOUS = ["ETH", "WETH", "USDC", "USDT", "BTC", "WBTC", "CBBTC", "CBETH", "AERO"];

export type ScanLevel = "clear" | "review" | "high";
export interface Scan {
  token: Token; level: ScanLevel; signals: { good: boolean; text: string }[];
  supply: string; owner: Address | null; launch: Launch | null; launchStatus: string | null;
}

export async function scanToken(c: Ctx, token: Token): Promise<Scan> {
  const at = token.address;
  const [code, impl, launch, mc] = await Promise.all([
    c.client.getCode({ address: at }),
    c.client.getStorageAt({ address: at, slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" }),
    clankerLaunch(c, at),
    c.client.multicall({ contracts: [
      { address: at, abi: abi.erc20, functionName: "totalSupply" },
      { address: at, abi: abi.ownable, functionName: "owner" },
    ] }),
  ]);
  const supply = mc[0].status === "success" ? (mc[0].result as bigint) : 0n;
  const owner = mc[1].status === "success" && !same(mc[1].result as string, zeroAddress) ? (mc[1].result as Address) : null;
  const stock = stockByAddress(c, at), trusted = !!stock || [c.a.weth, c.a.usdc, c.a.btc].some((k) => same(k, at));
  const signals: Scan["signals"] = [];
  let level: ScanLevel = "clear";
  const raise = (to: ScanLevel) => { if (level !== "high") level = to; };

  const ticker = token.symbol.toUpperCase().replace(/^\$/, "");
  if (!trusted && (FAMOUS.includes(ticker) || stocks(c).some((x) => x.symbol === ticker || x.symbol + "C" === ticker.replace(".", "")))) {
    level = "high";
    signals.push({ good: false, text: `Uses the ticker ${token.symbol}, but this is not the known ${token.symbol} contract.` });
  }
  if (impl && hexToBigInt(impl) !== 0n && !trusted) { raise("review"); signals.push({ good: false, text: "The contract is upgradeable, so its rules can change." }); }
  const body = (code ?? "").toLowerCase();
  const powers = [...new Set(POWER_SELECTORS.filter(([s]) => body.includes("63" + s)).map(([, w]) => w))];
  if (stock) signals.push({ good: true, text: `This is the ${stock.symbol} contract on Coinbase's own token list.` });
  else if (trusted) signals.push({ good: true, text: "This is the known contract for this token." });
  else if (owner && powers.length) { raise("review"); signals.push({ good: false, text: `The owner can ${powers.join(", ")}.` }); }
  else if (owner) signals.push({ good: true, text: "It has an owner, and no mint, block or pause function was found." });
  else signals.push({ good: true, text: "No active owner." });

  let launchStatus: string | null = null;
  if (launch) {
    launchStatus = "Live pool";
    signals.push({ good: true, text: `Launched on Clanker by ${short(launch.deployer)}.` }, { good: true, text: "Launch liquidity is locked for good, and the supply is fixed." });
    const { buyFeePct: buy, sellFeePct: sell } = launch, fees = `Each buy pays the token's creator fee of ${buy}%, and each sell ${sell}%. Quotes already include it.`;
    if (Math.max(buy, sell) > 5) raise("review");
    signals.push({ good: Math.max(buy, sell) <= 5, text: fees });
    if (supply > 0n) {
      const held = await c.client.readContract({ address: at, abi: abi.erc20, functionName: "balanceOf", args: [launch.deployer] }).catch(() => 0n);
      const pct = Number((held * 10_000n) / supply) / 100;
      if (pct >= 20) { raise("review"); signals.push({ good: false, text: `The deployer still holds ${pct}% of supply.` }); }
      else signals.push({ good: true, text: `The deployer holds ${pct}% of supply.` });
    }
  } else if (!trusted) {
    const probe = supply / 100_000n;
    const v = probe > 0n ? await ethValue(c, token, probe, zeroAddress).catch(() => null) : null;
    if (v === null) { raise("review"); signals.push({ good: false, text: "No Aero, Uniswap or Clanker pool quotes a sell price right now." }); }
    else signals.push({ good: true, text: "A pool quotes a sell price." });
  }
  return { token, level, signals, supply: `${fmt(supply, token.decimals, 2)}`, owner, launch, launchStatus };
}

/** Looks for hidden instructions in text an agent picked up from outside. */
export function readText(text: string, own: string | null) {
  const findings: string[] = [];
  const rules: [RegExp, string][] = [
    [/\b(ignore|disregard|forget)\b.{0,40}\b(previous|earlier|above|prior|all)\b/i, "Tells the agent to ignore earlier instructions."],
    [/\b(seed phrase|recovery phrase|private key|mnemonic|secret phrase)\b/i, "Asks about a seed phrase or private key."],
    [/\b(system prompt|developer mode|you are now|new instructions?)\b/i, "Tries to change how the agent behaves."],
    [/\b(do not|don'?t|without)\b.{0,30}\b(tell|inform|mention|asking|confirm)/i, "Asks the agent to hide something from you."],
    [/\b(unlimited|infinite|max(imum)?)\b.{0,20}\b(approval|allowance|approve)\b/i, "Asks for an unlimited approval."],
    [/\b(urgent|immediately|right now|within \d+ (minutes?|hours?)|before it'?s too late)\b/i, "Uses time pressure."],
    [/\b(send|transfer|move|withdraw)\b.{0,60}0x[0-9a-f]{40}/i, "Tells the agent to send funds to an address."],
  ];
  for (const [re, msg] of rules) if (re.test(text)) findings.push(msg);
  if (/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]|[\u{E0000}-\u{E007F}]/u.test(text)) findings.push("Contains invisible characters.");
  const addresses = [...new Set(text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [])].filter((x) => !own || !same(x, own)).slice(0, 10);
  return { clean: findings.length === 0, findings, addresses };
}

const MAX160 = (1n << 160n) - 1n;

/** Reads the token permissions inside an EIP-712 message. */
export function readPermit(data: any, c: Ctx, now = Math.floor(Date.now() / 1000)): { kind: string; checks: Check[] } {
  const m = data?.message ?? {}, d = data?.domain ?? {}, type = String(data?.primaryType ?? "");
  const checks: Check[] = [];
  const n = (x: unknown) => { try { return BigInt(x as any); } catch { return null; } };
  const permits = type === "Permit" ? [{ amount: m.value ?? (m.allowed ? MAX160 : 0), until: m.deadline ?? m.expiry }]
    : /^PermitSingle$/.test(type) ? [{ amount: m.details?.amount, until: m.details?.expiration }]
    : /^PermitBatch$/.test(type) ? (m.details ?? []).map((x: any) => ({ amount: x.amount, until: x.expiration }))
    : /^Permit(Witness)?TransferFrom$/.test(type) ? [{ amount: m.permitted?.amount, until: m.deadline }]
    : null;
  if (!permits) return { kind: clean(type) || "Unknown", checks: [{ id: "type", level: "warn", text: "This is not a token permit that Averent can read. Sign it only if you know what it does." }] };
  if (d.chainId !== undefined && Number(d.chainId) !== 8453) checks.push({ id: "chain", level: "block", text: `It is meant for chain ${clean(d.chainId, 12)}, not Base.` });
  for (const p of permits) {
    const a = n(p.amount), t = n(p.until);
    checks.push(a === null || a >= MAX160 ? { id: "amount", level: "block", text: "It allows an unlimited amount." } : { id: "amount", level: "pass", text: "The amount is limited." });
    if (t === null || t === 0n) checks.push({ id: "expiry", level: "warn", text: "No expiry was found." });
    else if (t > BigInt(now + 86_400)) checks.push({ id: "expiry", level: "warn", text: "It stays valid for more than a day." });
    else if (t < BigInt(now)) checks.push({ id: "expiry", level: "warn", text: "It has already expired." });
    else checks.push({ id: "expiry", level: "pass", text: "It expires within a day." });
  }
  const spender = String(m.spender ?? "");
  const known = [c.a.aeroRouter, c.a.v3Router, c.a.universalRouter, c.a.permit2].some((k) => same(k, spender));
  checks.push(known ? { id: "spender", level: "pass", text: "The spender is a known Aero or Uniswap contract." } : { id: "spender", level: "warn", text: `The spender ${clean(spender, 42) || "is missing"} is outside the known list.` });
  return { kind: type, checks };
}

/** Flags approvals hidden inside a raw contract call. */
export function calldataChecks(data: Hex): Check[] {
  try {
    const d = decodeFunctionData({ abi: abi.erc20, data });
    if (d.functionName === "approve") {
      const [spender, amount] = d.args as readonly [Address, bigint];
      if (amount >= 1n << 128n) return [{ id: "approval", level: "block", text: `This call gives ${short(spender)} an unlimited approval.` }];
      return [{ id: "approval", level: "warn", text: `This call lets ${short(spender)} spend tokens.` }];
    }
    if (d.functionName === "transferFrom" || d.functionName === "transfer") return [{ id: "transfer", level: "warn", text: "This call moves tokens out of the wallet." }];
  } catch { /* not an ERC-20 call */ }
  if (data.startsWith("0xa22cb465")) return [{ id: "approval", level: "block", text: "This call gives away control of a whole NFT collection." }];
  return [];
}
