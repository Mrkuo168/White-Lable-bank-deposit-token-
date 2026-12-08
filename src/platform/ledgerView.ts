import { LedgerEvent, LedgerPort } from "../ports/ledger.js";
import { wholeUnits } from "../ports/intent.js";
import type { TxRef } from "../ports/contract-spec.js";
import { HttpError } from "../util.js";

/**
 * L3 營運平台 — 事件監聽 (event listener / indexer projection).
 *
 * Rebuilds balances and the transaction list from LedgerPort events only
 * (SA/SD v4 slide 9 Indexer, slide 22 reconciliation). L3 and the
 * applications read from here synchronously; nothing here writes a ledger.
 * Party and asset metadata (owner, kind, bank, currency) are L3 data — the
 * ledger only knows native accounts.
 */

export type AssetKind = "DEPOSIT_TOKEN" | "SECURITY" | "PROPERTY" | "RECEIVABLE";
export type WalletKind = "CUSTOMER" | "CORPORATE" | "BANK" | "CONTRACT" | "AGENT" | "ISSUER";

export interface Asset {
  id: string;
  kind: AssetKind;
  issuer: string;
  currency?: string;
  name: string;
  allowlisted: boolean;
  scale: number;
}

export interface Wallet {
  id: string;
  owner: string;
  kind: WalletKind;
  bank: string;
}

export interface LedgerTx extends TxRef {
  seq: number;
  ts: string;
  memo: string;
  scenario?: string;
  intentId: string;
  ledgerRef: string;
}

export const SYSTEM_KINDS: WalletKind[] = ["BANK", "ISSUER", "CONTRACT"];

export class LedgerView {
  private readonly assetMap = new Map<string, Asset>();
  private readonly walletMap = new Map<string, Wallet>();
  private readonly bal = new Map<string, Map<string, number>>();
  private readonly supplies = new Map<string, number>();
  private readonly log: LedgerTx[] = [];
  private readonly scenarioOf = new Map<string, string | undefined>();
  private cursor: string | undefined;

  constructor(private readonly ledger: LedgerPort, readonly mode: "sim" | "live") {}

  addAsset(a: Asset): void {
    if (!this.assetMap.has(a.id)) {
      this.assetMap.set(a.id, a);
      this.supplies.set(a.id, 0);
    }
  }

  addWallet(w: Wallet): void {
    if (!this.walletMap.has(w.id)) {
      this.walletMap.set(w.id, w);
      this.bal.set(w.id, new Map());
    }
  }

  tag(intentId: string, scenario?: string): void {
    this.scenarioOf.set(intentId, scenario);
  }

  /** Pulls new ledger events and applies them. Returns the transactions of `intentId`, if given. */
  async sync(intentId?: string): Promise<LedgerTx[]> {
    const out: LedgerTx[] = [];
    for await (const e of this.ledger.events(this.cursor)) {
      this.cursor = e.cursor;
      const txs = this.apply(e);
      if (e.intentId === intentId) out.push(...txs);
    }
    return out;
  }

  private apply(e: LedgerEvent): LedgerTx[] {
    return e.moves.map((m, i) => {
      const a = this.asset(m.asset);
      const amount = wholeUnits(m.amount, a.scale);
      if (m.from) this.add(m.from, m.asset, -amount);
      if (m.to) this.add(m.to, m.asset, amount);
      if (!m.from) this.supplies.set(m.asset, this.supply(m.asset) + amount);
      if (!m.to) this.supplies.set(m.asset, this.supply(m.asset) - amount);
      const tx: LedgerTx = {
        txId: e.moves.length === 1 ? e.ledgerRef : `${e.ledgerRef}:${i}`,
        ledgerRef: e.ledgerRef,
        intentId: e.intentId,
        seq: this.log.length + 1,
        ts: e.at,
        type: !m.from ? "MINT" : !m.to ? "BURN" : "TRANSFER",
        asset: m.asset,
        amount,
        from: m.from,
        to: m.to,
        memo: e.memo ?? "",
        scenario: this.scenarioOf.get(e.intentId),
      };
      this.log.push(tx);
      return tx;
    });
  }

  private add(walletId: string, asset: string, delta: number) {
    const m = this.bal.get(walletId) ?? new Map<string, number>();
    this.bal.set(walletId, m);
    const next = (m.get(asset) ?? 0) + delta;
    if (next === 0) m.delete(asset);
    else m.set(asset, next);
  }

  asset(id: string): Asset {
    const a = this.assetMap.get(id);
    if (!a) throw new HttpError(404, "UNKNOWN_ASSET", `未登錄的資產 ${id}`);
    return a;
  }

  wallet(id: string): Wallet {
    const w = this.walletMap.get(id);
    if (!w) throw new HttpError(404, "UNKNOWN_WALLET", `錢包不存在 ${id}`);
    return w;
  }

  hasWallet(id: string): boolean {
    return this.walletMap.has(id);
  }

  balance(walletId: string, asset: string): number {
    return this.bal.get(walletId)?.get(asset) ?? 0;
  }

  supply(asset: string): number {
    return this.supplies.get(asset) ?? 0;
  }

  txs(filter: { scenario?: string; asset?: string } = {}): LedgerTx[] {
    return this.log.filter((t) => (!filter.scenario || t.scenario === filter.scenario) && (!filter.asset || t.asset === filter.asset));
  }

  wallets(): Wallet[] {
    return [...this.walletMap.values()];
  }

  assets(): Asset[] {
    return [...this.assetMap.values()];
  }

  holdings(walletId: string): Record<string, number> {
    return Object.fromEntries(this.bal.get(walletId) ?? []);
  }
}
