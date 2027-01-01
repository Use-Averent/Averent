import type { Address } from "viem";
import type { Ctx } from "./chain";

/** Coinbase Tokenized Stocks on Base, with the Chainlink feed that publishes the reference price where there is one.
 *  Copied from Coinbase's public list (api.coinbase.com/v1/tokenized-stocks) on 27 December 2026. On chain each ticker ends in "c", for example NVDAc. */
const LIST: [string, string, "stock" | "etf", Address, Address?][] = [
  ["NVDA", "NVIDIA", "stock", "0xb20000000000000000000078ee7ce2fE4908108C", "0x04689a41629776563E6822F76f2e57D148d28513"],
  ["GOOGL", "Alphabet", "stock", "0xb2000000000000000000002D0BA3164cc74f58B7", "0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2"],
  ["SPCX", "SpaceX", "stock", "0xb2000000000000000000007b9fcbd005511aCBd5", "0x6A634B235903C4ad6376892180d6fF8612e3Fa68"],
  ["SNDK", "Sandisk", "stock", "0xb200000000000000000000397293Cb8cda9a10c5", "0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA"],
  ["META", "Meta", "stock", "0xb2000000000000000000008bC8786B856E61707C", "0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D"],
  ["IVV", "S&P 500 ETF", "etf", "0xb200000000000000000000EdD89A22DAA6Fc7810"],
  ["SOXX", "Semiconductor ETF", "etf", "0xb200000000000000000000eFd976D1442314Ec82"],
  ["IQQ", "Nasdaq 100 ETF", "etf", "0xB20000000000000000000054E32549296d805CB2"],
  ["AAPL", "Apple", "stock", "0xb200000000000000000000C2e324d24d7eEcd1fb", "0x787f13dEa48Db0897CbCDD985de77809D837F988"],
  ["TSLA", "Tesla", "stock", "0xb2000000000000000000001e800a7f5189430cD0", "0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4"],
  ["AMZN", "Amazon", "stock", "0xb200000000000000000000d9192b6B456483C2E8", "0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295"],
  ["MSFT", "Microsoft", "stock", "0xB200000000000000000000Ab99cFa739E253872B", "0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c"],
  ["ANT", "Anthropic", "stock", "0xb20000000000000000000016e38FD364d271Ba28", "0xeEDc7412E991a3F2BD693eb2aC7fB0F27d4660dA"],
  ["AMD", "AMD", "stock", "0xB2000000000000000000000d8Ce462E99ee7A47B"],
  ["PLTR", "Palantir", "stock", "0xb2000000000000000000007d16372840dF4dAbbe"],
  ["HOOD", "Robinhood Markets", "stock", "0xb2000000000000000000006F944897540579D3f2"],
  ["ORCL", "Oracle", "stock", "0xb200000000000000000000347AFbA223D7B6b63C"],
  ["MSTR", "Strategy", "stock", "0xb2000000000000000000004884b426556b92883d", "0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a"],
  ["CRCL", "Circle", "stock", "0xB20000000000000000000019f6E7C675b73C2e4D", "0x0231cF2635D1E17bB5c2462cc7504Ba1fBd61f33"],
  ["HIMS", "Hims & Hers", "stock", "0xB20000000000000000000043a599976181Bcf336"],
  ["MU", "Micron", "stock", "0xb200000000000000000000Fd2f87532B90095211"],
  ["AVGO", "Broadcom", "stock", "0xB200000000000000000000Fc737aeA6196aB5a4c"],
  ["INTC", "Intel", "stock", "0xB2000000000000000000004AFF16039bA04bdFBc", "0xAB657C39bac0D5886250D70849e2E3E008F2EECB"],
  ["NFLX", "Netflix", "stock", "0xb20000000000000000000058B8c947e44011dFE6"],
  ["TTWO", "Take-Two", "stock", "0xB200000000000000000000f720C26062Bc3067Da"],
  ["MRNA", "Moderna", "stock", "0xB200000000000000000000e215e9B76ecBA02468"],
  ["LLY", "Eli Lilly", "stock", "0xB200000000000000000000f1a0F91e34892E4718"],
  ["MRVL", "Marvell", "stock", "0xB200000000000000000000eC3c4c7395Cc609813"],
  ["BE", "Bloom Energy", "stock", "0xb20000000000000000000016f9dfe862feBA122b"],
  ["MCD", "McDonald's", "stock", "0xb200000000000000000000d2f4cf2f7DEBB244BB"],
  ["KO", "Coca-Cola", "stock", "0xb200000000000000000000ffef181DB6dC5ed6A3"],
  ["SNOW", "Snowflake", "stock", "0xB2000000000000000000004AcDC9A922FCfBCc7f"],
  ["ADBE", "Adobe", "stock", "0xB20000000000000000000034533Ed3961f222Cd4"],
  ["BRKB", "Berkshire Hathaway", "stock", "0xb20000000000000000000024170488e788CBbCb4"],
  ["AAOI", "Applied Optoelectronics", "stock", "0xb200000000000000000000cf36D05963A3E2205c"],
  ["SKHY", "SK hynix", "stock", "0xb200000000000000000000187f7071D6E321a7d2"],
  ["LITE", "Lumentum", "stock", "0xB200000000000000000000eDA6C2c6F11E0F838f"],
  ["WDC", "Western Digital", "stock", "0xb2000000000000000000008fde21a1F5c69FeC0b"],
  ["NOW", "ServiceNow", "stock", "0xB20000000000000000000082Cd2C7801305808Df"],
  ["GME", "GameStop", "stock", "0xb2000000000000000000007790ed6E48e06eD935"],
  ["UBER", "Uber", "stock", "0xb200000000000000000000cAE20cb1446462e24c"],
  ["CRWV", "CoreWeave", "stock", "0xB200000000000000000000F111184A74720787E6"],
];

/** Every Coinbase Tokenized Stock has 8 decimals. */
export const STOCK_DECIMALS = 8;
export interface Stock { symbol: string; name: string; kind: "stock" | "etf"; address: Address; feed: Address | null }
const ALL: Stock[] = LIST.map(([symbol, name, kind, address, feed]) => ({ symbol, name, kind, address, feed: feed ?? null }));

export function stocks(c: Ctx): Stock[] {
  if (!c.env.STOCKS) return ALL;
  const over = JSON.parse(c.env.STOCKS) as Record<string, Address>;
  return ALL.map((s) => ({ ...s, address: over[s.symbol] ?? s.address }));
}
/** Accepts NVDA and the name on chain, NVDAc. */
export const stockBySymbol = (c: Ctx, s: string) => { const k = s.trim().toUpperCase().replace(/^\$/, "").replace(".", ""); return stocks(c).find((x) => x.symbol === k) ?? stocks(c).find((x) => x.symbol + "C" === k) ?? null; };
export const stockByAddress = (c: Ctx, a: string) => stocks(c).find((x) => x.address.toLowerCase() === a.toLowerCase()) ?? null;

/** Coinbase offers its stock tokens outside the United States and some other countries. The list can be changed in wrangler.jsonc. */
export const stocksClosedIn = (c: Ctx, country: string | null | undefined) =>
  !!country && (c.env.STOCK_CLOSED_COUNTRIES ?? "US,PR,GU,VI,AS,MP,UM,CA,GB,AU,SG").split(",").map((x) => x.trim().toUpperCase()).includes(country.toUpperCase());
export const CLOSED_TEXT = "Stock tokens are open in eligible countries, and yours is not on that list today. Crypto swaps, transfers and every other tool are ready for you.";
