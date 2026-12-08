import { canonicalJson, HttpError, sha256Hex } from "../util.js";

/**
 * Programmable token layer for the client-facing application scenarios.
 *
 * Ledger-agnostic by design (SA/SD principle: "a new ledger is one more
 * adapter"). `SimContractLedger` keeps balances and contract escrow in memory
 * so every scenario can run end to end in the demo and in tests. A live
 * adapter (Ethereum L2 ERC-20 + allowlist + contracts, or Canton Daml) must
 * implement the same `ProgrammableLedger` interface; scenario code never
 * talks to a ledger directly.
 *
 * Amounts are whole units of the asset (NT$1 = 1 TWDTD, US$1 = 1 USDTD,
 * 1 fund unit, 1 bond, 1 property title).
 */

export type AssetKind = "DEPOSIT_TOKEN" | "SECURITY" | "PROPERTY" | "RECEIVABLE";

export interface Asset {
  id: string;
  kind: AssetKind;
  /** Issuing institution (deposit tokens: the bank whose deposit liability it is). */
  issuer: string;
  /** ISO currency for deposit tokens. */
  currency?: string;
  name: string;
  /** Deposit tokens can only be held by credentialed (allowlisted) wallets. */
  allowlisted: boolean;
}

export type WalletKind = "CUSTOMER" | "CORPORATE" | "BANK" | "CONTRACT" | "AGENT" | "ISSUER";

export interface LedgerWallet {
  id: string;
  owner: string;
  kind: WalletKind;
  /** Bank that services the wallet (for interbank routing). */
  bank: string;
}

export interface LedgerTx {
  txId: string;
  seq: number;
  ts: string;
  type: "MINT" | "BURN" | "TRANSFER";
  asset: string;
  amount: number;
  from?: string;
  to?: string;
  memo: string;
  scenario?: string;
}

export interface TransferPolicy {
  /** Called before any movement into a wallet of an allowlisted asset. Throw to refuse. */
  checkReceiver(wallet: LedgerWallet, asset: Asset, amount: number): void;
}

export interface ProgrammableLedger {
  readonly mode: "sim" | "live";
  registerAsset(a: Asset): Asset;
  asset(id: string): Asset;
  openWallet(w: LedgerWallet): LedgerWallet;
  wallet(id: string): LedgerWallet;
  hasWallet(id: string): boolean;
  balance(walletId: string, asset: string): number;
  supply(asset: string): number;
  mint(asset: string, to: string, amount: number, memo: string, scenario?: string): LedgerTx;
  burn(asset: string, from: string, amount: number, memo: string, scenario?: string): LedgerTx;
  transfer(asset: string, from: string, to: string, amount: number, memo: string, scenario?: string): LedgerTx;
  /** Several transfers that either all apply or none (atomic swap / DvP / PvP). */
  atomic(legs: Array<{ asset: string; from: string; to: string; amount: number }>, memo: string, scenario?: string): LedgerTx[];
  txs(filter?: { scenario?: string; asset?: string }): LedgerTx[];
  wallets(): LedgerWallet[];
  assets(): Asset[];
  holdings(walletId: string): Record<string, number>;
}

export function assertAmount(amount: number, what = "金額"): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpError(422, "BAD_AMOUNT", `${what}須為正整數`);
}

export class SimContractLedger implements ProgrammableLedger {
  readonly mode = "sim" as const;
  private readonly assetMap = new Map<string, Asset>();
  private readonly walletMap = new Map<string, LedgerWallet>();
  private readonly bal = new Map<string, Map<string, number>>();
  private readonly supplies = new Map<string, number>();
  private readonly log: LedgerTx[] = [];
  private prev = "0".repeat(64);

  constructor(private readonly policy: TransferPolicy, private readonly clock: () => Date = () => new Date()) {}

  registerAsset(a: Asset): Asset {
    if (!this.assetMap.has(a.id)) {
      this.assetMap.set(a.id, a);
      this.supplies.set(a.id, 0);
    }
    return this.assetMap.get(a.id)!;
  }

  asset(id: string): Asset {
    const a = this.assetMap.get(id);
    if (!a) throw new HttpError(404, "UNKNOWN_ASSET", `未登錄的資產 ${id}`);
    return a;
  }

  openWallet(w: LedgerWallet): LedgerWallet {
    if (!this.walletMap.has(w.id)) {
      this.walletMap.set(w.id, w);
      this.bal.set(w.id, new Map());
    }
    return this.walletMap.get(w.id)!;
  }

  wallet(id: string): LedgerWallet {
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

  private add(walletId: string, asset: string, delta: number) {
    const m = this.bal.get(walletId)!;
    const next = (m.get(asset) ?? 0) + delta;
    if (next < 0) throw new HttpError(422, "INSUFFICIENT_BALANCE", `${walletId} 的 ${asset} 餘額不足`);
    if (next === 0) m.delete(asset);
    else m.set(asset, next);
  }

  private record(t: Omit<LedgerTx, "txId" | "seq" | "ts">): LedgerTx {
    const seq = this.log.length + 1;
    const ts = this.clock().toISOString();
    const txId = "0x" + sha256Hex(this.prev + canonicalJson({ ...t, seq, ts }));
    this.prev = txId.slice(2);
    const tx = { ...t, txId, seq, ts };
    this.log.push(tx);
    return tx;
  }

  private checkIn(to: string, asset: Asset, amount: number) {
    const w = this.wallet(to);
    if (asset.allowlisted && w.kind !== "CONTRACT") this.policy.checkReceiver(w, asset, amount);
  }

  mint(asset: string, to: string, amount: number, memo: string, scenario?: string): LedgerTx {
    assertAmount(amount);
    const a = this.asset(asset);
    this.checkIn(to, a, amount);
    this.add(to, asset, amount);
    this.supplies.set(asset, this.supply(asset) + amount);
    return this.record({ type: "MINT", asset, amount, to, memo, scenario });
  }

  burn(asset: string, from: string, amount: number, memo: string, scenario?: string): LedgerTx {
    assertAmount(amount);
    this.asset(asset);
    this.wallet(from);
    this.add(from, asset, -amount);
    this.supplies.set(asset, this.supply(asset) - amount);
    return this.record({ type: "BURN", asset, amount, from, memo, scenario });
  }

  transfer(asset: string, from: string, to: string, amount: number, memo: string, scenario?: string): LedgerTx {
    return this.atomic([{ asset, from, to, amount }], memo, scenario)[0];
  }

  atomic(legs: Array<{ asset: string; from: string; to: string; amount: number }>, memo: string, scenario?: string): LedgerTx[] {
    if (!legs.length) throw new HttpError(422, "NO_LEGS", "沒有交割腳");
    // Validate every leg against a scratch copy first: nothing moves unless all legs can.
    const scratch = new Map<string, number>();
    const key = (w: string, a: string) => `${w}\u0000${a}`;
    for (const l of legs) {
      assertAmount(l.amount);
      const a = this.asset(l.asset);
      this.wallet(l.from);
      if (l.from === l.to) throw new HttpError(422, "SELF_TRANSFER", "收付方相同");
      this.checkIn(l.to, a, l.amount);
      const k = key(l.from, l.asset);
      const have = scratch.has(k) ? scratch.get(k)! : this.balance(l.from, l.asset);
      if (have < l.amount) throw new HttpError(422, "INSUFFICIENT_BALANCE", `${l.from} 的 ${l.asset} 餘額不足`);
      scratch.set(k, have - l.amount);
      const kt = key(l.to, l.asset);
      scratch.set(kt, (scratch.has(kt) ? scratch.get(kt)! : this.balance(l.to, l.asset)) + l.amount);
    }
    return legs.map((l) => {
      this.add(l.from, l.asset, -l.amount);
      this.add(l.to, l.asset, l.amount);
      return this.record({ type: "TRANSFER", asset: l.asset, amount: l.amount, from: l.from, to: l.to, memo, scenario });
    });
  }

  txs(filter: { scenario?: string; asset?: string } = {}): LedgerTx[] {
    return this.log.filter((t) => (!filter.scenario || t.scenario === filter.scenario) && (!filter.asset || t.asset === filter.asset));
  }

  wallets(): LedgerWallet[] {
    return [...this.walletMap.values()];
  }

  assets(): Asset[] {
    return [...this.assetMap.values()];
  }

  holdings(walletId: string): Record<string, number> {
    return Object.fromEntries(this.bal.get(walletId) ?? []);
  }
}
