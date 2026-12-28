import type { Address } from "viem";
import type { Ctx } from "./chain";

/** Robinhood Stock Tokens. Addresses copied from docs.robinhood.com/chain/contracts on 22 December 2026. */
const LIST: [string, string, "stock" | "etf", Address][] = [
  ["NVDA", "NVIDIA", "stock", "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC"],
  ["TSLA", "Tesla", "stock", "0x322F0929c4625eD5bAd873c95208D54E1c003b2d"],
  ["AAPL", "Apple", "stock", "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9"],
  ["MSFT", "Microsoft", "stock", "0xe93237C50D904957Cf27E7B1133b510C669c2e74"],
  ["AMZN", "Amazon", "stock", "0x12f190a9F9d7D37a250758b26824B97CE941bF54"],
  ["GOOGL", "Alphabet", "stock", "0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3"],
  ["META", "Meta", "stock", "0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35"],
  ["SPCX", "SpaceX", "stock", "0x4a0E65A3EcceC6dBe60AE065F2e7bb85Fae35eEa"],
  ["PLTR", "Palantir", "stock", "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A"],
  ["AMD", "AMD", "stock", "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC"],
  ["AVGO", "Broadcom", "stock", "0x156E175DD063a8cE274C50654eF40e0032b3fbcF"],
  ["TSM", "Taiwan Semiconductor", "stock", "0x58FfE4a942d3885bAa22D7520691F611EF09e7AA"],
  ["MU", "Micron", "stock", "0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD"],
  ["INTC", "Intel", "stock", "0xc72b96e0E48ecd4DC75E1e45396e26300BC39681"],
  ["ORCL", "Oracle", "stock", "0xb0992820E760d836549ba69BC7598b4af75dEE03"],
  ["NFLX", "Netflix", "stock", "0xE0444EF8BF4eD74f74FD73686e2ddF4C1c5591E8"],
  ["COIN", "Coinbase", "stock", "0x6330D8C3178a418788dF01a47479c0ce7CCF450b"],
  ["MSTR", "Strategy", "stock", "0xec262a75e413fAfD0dF80480274532C79D42da09"],
  ["CRCL", "Circle", "stock", "0xdF0992E440dD0be65BD8439b609d6D4366bf1CB5"],
  ["RDDT", "Reddit", "stock", "0x05b37Fb53A299a1b874A619e1c4C404D52C36F4C"],
  ["GME", "GameStop", "stock", "0x1b0E319c6A659F002271B69dB8A7df2F911c153E"],
  ["AMC", "AMC Entertainment", "stock", "0x05a3d1Cd21d0C88145E82600E62e7E496e0F222B"],
  ["SPY", "S&P 500 ETF", "etf", "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C"],
  ["QQQ", "Nasdaq 100 ETF", "etf", "0xD5f3879160bc7c32ebb4dC785F8a4F505888de68"],
  ["GLD", "Gold ETF", "etf", "0xC9a981FEE1F9DEc688bb123ccDeCc63D0deBFC4e"],
];

export interface Stock { symbol: string; name: string; kind: "stock" | "etf"; address: Address }
const BASE: Stock[] = LIST.map(([symbol, name, kind, address]) => ({ symbol, name, kind, address }));

export function stocks(c: Ctx): Stock[] {
  if (!c.env.STOCKS) return BASE;
  const over = JSON.parse(c.env.STOCKS) as Record<string, Address>;
  return BASE.map((s) => ({ ...s, address: over[s.symbol] ?? s.address }));
}
export const stockBySymbol = (c: Ctx, s: string) => stocks(c).find((x) => x.symbol === s.trim().toUpperCase().replace(/^\$/, "")) ?? null;
export const stockByAddress = (c: Ctx, a: string) => stocks(c).find((x) => x.address.toLowerCase() === a.toLowerCase()) ?? null;

/** Stock Tokens are not offered in these countries. The list can be changed in wrangler.jsonc. */
export const stocksClosedIn = (c: Ctx, country: string | null | undefined) =>
  !!country && (c.env.STOCK_CLOSED_COUNTRIES ?? "US,CA,GB,CH").split(",").map((x) => x.trim().toUpperCase()).includes(country.toUpperCase());
export const CLOSED_TEXT = "Stock tokens are open in selected countries only. From your country you can swap crypto, send and use every other tool.";
