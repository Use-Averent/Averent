import type { Address, Hex } from "viem";
import { same, short, UserError, type Ctx } from "./chain";
import { CLOSED_TEXT, stocksClosedIn } from "./stocks";
import { isPaused, simulate, verdictOf, type Check, type Level } from "./checks";

const LIFETIME = 30 * 60;

export interface Line { label: string; value: string; href?: string }
export interface Draft {
  id: string; kind: string; title: string; from: Address; to: Address; value: string; data: Hex;
  lines: Line[]; checks: Check[]; verdict: Level; createdAt: number; expiresAt: number; then: string | null; gas: string | null; stock?: boolean;
}
export interface Proposal { kind: string; title: string; from: Address; to: Address; value: bigint; data: Hex; lines: Line[]; checks: Check[]; then?: string | null; stock?: boolean }

const newId = () => {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => abc[b % abc.length]).join("");
};

/** Finishes the checks, records the decision, and stores a slip unless it was blocked. */
export async function settle(c: Ctx, p: Proposal): Promise<{ verdict: Level; checks: Check[]; draft: Draft | null }> {
  const checks = [...p.checks];
  // Revoking stays possible while paused, because it only removes permissions.
  if (p.kind !== "revoke" && (await isPaused(c, p.from))) checks.unshift({ id: "pause", level: "block", text: "This wallet is paused. Its owner can resume it on the Pause page." });
  let gas: bigint | null = null;
  if (verdictOf(checks) !== "block") {
    const sim = await simulate(c, p);
    checks.push(sim.check);
    gas = sim.gas;
  }
  const verdict = verdictOf(checks);
  const now = Math.floor(Date.now() / 1000);
  let draft: Draft | null = null;
  const writes: D1PreparedStatement[] = [];
  if (verdict !== "block") {
    draft = {
      id: newId(), kind: p.kind, title: p.title, from: p.from, to: p.to, value: p.value.toString(), data: p.data,
      lines: p.lines, checks, verdict, createdAt: now, expiresAt: now + LIFETIME, then: p.then ?? null, gas: gas?.toString() ?? null, stock: p.stock ?? false,
    };
    writes.push(c.env.DB.prepare("INSERT INTO drafts (id, created_at, expires_at, wallet, status, body) VALUES (?,?,?,?,?,?)")
      .bind(draft.id, now, draft.expiresAt, p.from.toLowerCase(), "waiting", JSON.stringify(draft)));
  }
  const why = checks.find((x) => x.level === "block") ?? checks.find((x) => x.level === "warn");
  // The public feed never shows full addresses or amounts.
  writes.push(c.env.DB.prepare("INSERT INTO decisions (created_at, verdict, kind, title, wallet, target, reason, draft_id) VALUES (?,?,?,?,?,?,?,?)")
    .bind(now, verdict, p.kind, KIND[p.kind] ?? p.kind, short(p.from), short(p.to), why?.text.replace(/0x[0-9a-fA-F]{40}/g, (x) => short(x)) ?? null, draft?.id ?? null));
  await c.env.DB.batch(writes);
  return { verdict, checks, draft };
}

export const KIND: Record<string, string> = {
  transfer: "Transfer", approval: "Approval", revoke: "Revoke", wrap: "Wrap", unwrap: "Unwrap", swap: "Swap", basket: "Basket", call: "Contract call",
};

interface Row { status: string; tx_hash: string | null; body: string; expires_at: number }

export async function loadDraft(c: Ctx, id: string): Promise<{ draft: Draft; status: string; txHash: string | null }> {
  if (!/^[A-Za-z0-9]{16}$/.test(id)) throw new UserError("This signing link is incomplete. Ask your AI for the link again.");
  const row = await c.env.DB.prepare("SELECT status, tx_hash, body, expires_at FROM drafts WHERE id = ?").bind(id).first<Row>();
  if (!row) throw new UserError("This slip does not exist or was cleared. Ask your AI to prepare it again.");
  let status = row.status;
  if (status === "sent" && row.tx_hash) {
    const receipt = await c.client.getTransactionReceipt({ hash: row.tx_hash as Hex }).catch(() => null);
    if (receipt) {
      status = receipt.status === "success" ? "confirmed" : "failed";
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE drafts SET status = ? WHERE id = ?").bind(status, id),
        c.env.DB.prepare("UPDATE decisions SET tx_hash = ? WHERE draft_id = ?").bind(status === "confirmed" ? row.tx_hash : null, id),
      ]);
    }
  } else if (status === "waiting" && row.expires_at < Date.now() / 1000) status = "expired";
  return { draft: JSON.parse(row.body), status, txHash: row.tx_hash };
}

/** Second simulation, run when the person is about to sign. */
export async function recheck(c: Ctx, id: string, country?: string | null): Promise<{ ok: boolean; check: Check }> {
  const { draft, status } = await loadDraft(c, id);
  if (status !== "waiting") return { ok: false, check: { id: "status", level: "block", text: status === "expired" ? "This slip has expired. Ask your AI to prepare it again." : "This slip was already signed." } };
  if (draft.kind !== "revoke" && (await isPaused(c, draft.from))) return { ok: false, check: { id: "pause", level: "block", text: "This wallet is paused. Resume it on the Pause page first." } };
  if (draft.stock && stocksClosedIn(c, country)) return { ok: false, check: { id: "region", level: "block", text: CLOSED_TEXT } };
  const { check } = await simulate(c, { from: draft.from, to: draft.to, value: BigInt(draft.value), data: draft.data });
  return { ok: check.level !== "block", check };
}

/** Accepts a hash only when the transaction on chain is exactly the one on the slip. */
export async function recordSent(c: Ctx, id: string, hash: string): Promise<{ status: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new UserError("That is not a transaction hash.");
  const { draft, status } = await loadDraft(c, id);
  if (status !== "waiting" && status !== "expired") return { status };
  const tx = await c.client.getTransaction({ hash: hash as Hex }).catch(() => null);
  if (!tx) return { status: "pending" };
  if (!tx.to || !same(tx.from, draft.from) || !same(tx.to, draft.to) || tx.value !== BigInt(draft.value) || !same(tx.input, draft.data)) {
    throw new UserError("That transaction is not the one on this slip.");
  }
  await c.env.DB.prepare("UPDATE drafts SET status = 'sent', tx_hash = ? WHERE id = ?").bind(hash.toLowerCase(), id).run();
  return { status: "sent" };
}

export async function cleanUp(c: Ctx): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare("DELETE FROM drafts WHERE created_at < ?").bind(now - 7 * 86_400).run();
  await c.env.DB.prepare("DELETE FROM usage WHERE day < ?").bind(new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)).run();
}
