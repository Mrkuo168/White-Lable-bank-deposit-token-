import { keccak256, toUtf8Bytes } from "ethers";
import { AuditLog } from "../audit/auditLog.js";
import { InstructionSigner } from "../chains/signer.js";
import { canonicalJson, HttpError } from "../util.js";
import { ContractRegistry, CollateralService, EscrowService, Loan, MandateService, Receivable, SwapService } from "./contracts.js";
import { ClientCoreBanking } from "./core.js";
import { CredentialRegistry, Tier } from "./credentials.js";
import { Asset, AssetKind, assertAmount, LedgerTx, ProgrammableLedger, SimContractLedger, WalletKind } from "./ledger.js";
import { RiskEngine, RuleBasedRiskEngine } from "./risk.js";

/** Our bank, a second domestic bank, and the deposit tokens each issues. */
export const BANK = { DEMO: "DEMO", PEER: "PEER" } as const;
export const TOKEN = { TWD: "TWDTD", USD: "USDTD", PEER_TWD: "TWDTD-PEER" } as const;

export interface MintOrder {
  id: string;
  corporate: string;
  coreAccount: string;
  wallet: string;
  amount: number;
  status: "PENDING_APPROVAL" | "MINTED" | "REJECTED";
  maker: string;
  checker?: string;
  digest?: string;
  signature?: string;
  signer?: string;
  tx?: string;
}

export interface FiscMessage {
  msgId: string;
  /** ISO 20022 message type the FISC interface would carry. */
  type: "pacs.008" | "pacs.009";
  debtorAgent: string;
  creditorAgent: string;
  amount: number;
  currency: "TWD";
  endToEndId: string;
  settledAt?: string;
  status: "ACCEPTED" | "SETTLED" | "REJECTED";
}

export interface Reconciliation {
  ok: boolean;
  rows: Array<{ asset: string; issuer: string; currency: string; supply: number; tokenReserve: number; diff: number }>;
}

/**
 * Programmable deposit-token platform: the control plane for the 17 client
 * application scenarios. Ledger, core banking, risk engine and the FISC
 * interface are injected, so the same orchestration runs against the
 * simulator today and an L2 / Canton adapter later.
 */
export class ProgrammablePlatform {
  readonly ledger: ProgrammableLedger;
  readonly creds: CredentialRegistry;
  readonly core: ClientCoreBanking;
  readonly risk: RiskEngine;
  readonly contracts: ContractRegistry;
  readonly escrow: EscrowService;
  readonly swap: SwapService;
  readonly mandate: MandateService;
  readonly collateral: CollateralService;
  readonly mintOrders = new Map<string, MintOrder>();
  readonly fisc: FiscMessage[] = [];
  paused = false;
  private seq = 0;
  private offsetMs = 0;

  constructor(readonly opts: { audit: AuditLog; signer: InstructionSigner; risk?: RiskEngine; clock?: () => Date }) {
    const base = opts.clock ?? (() => new Date());
    const clock = () => new Date(base().getTime() + this.offsetMs);
    this.creds = new CredentialRegistry(clock);
    this.ledger = new SimContractLedger(this.creds, clock);
    this.core = new ClientCoreBanking(clock);
    this.risk = opts.risk ?? new RuleBasedRiskEngine();
    this.contracts = new ContractRegistry(this.ledger, clock);
    this.escrow = new EscrowService(this.contracts);
    this.swap = new SwapService(this.contracts);
    this.mandate = new MandateService(this.contracts);
    this.collateral = new CollateralService(this.contracts);
    this.ledger.registerAsset({ id: TOKEN.TWD, kind: "DEPOSIT_TOKEN", issuer: BANK.DEMO, currency: "TWD", name: "示範銀行新臺幣存款代幣", allowlisted: true });
    this.ledger.registerAsset({ id: TOKEN.USD, kind: "DEPOSIT_TOKEN", issuer: BANK.DEMO, currency: "USD", name: "示範銀行美元存款代幣（海外分行）", allowlisted: true });
    this.ledger.registerAsset({ id: TOKEN.PEER_TWD, kind: "DEPOSIT_TOKEN", issuer: BANK.PEER, currency: "TWD", name: "他行新臺幣存款代幣", allowlisted: true });
    this.ledger.openWallet({ id: "bank:DEMO", owner: "示範銀行", kind: "BANK", bank: BANK.DEMO });
    this.ledger.openWallet({ id: "bank:PEER", owner: "他行", kind: "BANK", bank: BANK.PEER });
    this.core.setCbReserve(BANK.DEMO, 50_000_000_000);
    this.core.setCbReserve(BANK.PEER, 50_000_000_000);
  }

  now(): Date {
    return this.contracts.now();
  }

  /** Demo/test only: move the platform clock forward (deadlines, expiry). */
  advance(ms: number): void {
    this.offsetMs += ms;
  }

  ref(prefix: string): string {
    return `${prefix}-${String(++this.seq).padStart(6, "0")}`;
  }

  audit(scenario: string, action: string, detail: string, opts: { actor?: string; amount?: number; result?: "SUCCESS" | "REFUSED" | "ALERT" | "INFO"; chainRef?: string } = {}) {
    this.opts.audit.append({
      actor: opts.actor ?? "SCENARIO", actorName: opts.actor ? undefined : "應用案例引擎", role: "programmable", action: `SCN_${action}`,
      result: opts.result ?? "SUCCESS", target: `S${scenario}`, amount: opts.amount, chain: `PROGRAMMABLE-${this.ledger.mode.toUpperCase()}`, chainRef: opts.chainRef, detail,
    });
  }

  private assertOpen() {
    if (this.paused) throw new HttpError(409, "PAUSED", "可程式化平台已暫停（對帳不一致）");
  }

  // --- parties ---------------------------------------------------------------

  /** Opens a customer: core account (with balance), wallet, and optionally a credential. */
  onboard(p: { id: string; name: string; kind: WalletKind; bank?: string; currency?: string; deposit?: number; tier?: Tier; flags?: string[] }) {
    const bank = p.bank ?? BANK.DEMO;
    const wallet = `w:${p.id}`;
    this.ledger.openWallet({ id: wallet, owner: p.name, kind: p.kind, bank });
    this.core.open(bank, p.id, p.name, p.currency ?? "TWD", p.deposit ?? 0);
    if (p.tier) this.creds.issue({ subject: p.name, wallet, tier: p.tier, flags: p.flags });
    return { wallet, account: p.id, bank };
  }

  openWallet(id: string, name: string, kind: WalletKind, bank: string = BANK.DEMO, tier?: Tier, flags?: string[]) {
    const wallet = `w:${id}`;
    this.ledger.openWallet({ id: wallet, owner: name, kind, bank });
    if (tier) this.creds.issue({ subject: name, wallet, tier, flags });
    return wallet;
  }

  registerSecurity(id: string, kind: AssetKind, issuer: string, name: string): Asset {
    return this.ledger.registerAsset({ id, kind, issuer, name, allowlisted: false });
  }

  tokenOf(bank: string, currency: string): string {
    const a = this.ledger.assets().find((x) => x.kind === "DEPOSIT_TOKEN" && x.issuer === bank && x.currency === currency);
    if (!a) throw new HttpError(422, "NO_TOKEN", `${bank} 未發行 ${currency} 存款代幣`);
    return a.id;
  }

  // --- issuance / redemption ---------------------------------------------------

  /** 活存 → 代幣專戶 → mint to the customer's wallet (scenarios 02, 03, 08, 16 …). */
  tokenize(scenario: string, p: { bank?: string; account: string; wallet: string; amount: number; ref?: string }): LedgerTx {
    this.assertOpen();
    assertAmount(p.amount);
    const bank = p.bank ?? BANK.DEMO;
    const acct = this.core.account(bank, p.account);
    const asset = this.tokenOf(bank, acct.currency);
    const ref = p.ref ?? this.ref("TKZ");
    // Check the receiver first so a refusal leaves the core untouched.
    this.creds.checkReceiver(this.ledger.wallet(p.wallet), this.ledger.asset(asset), p.amount);
    this.core.toTokenReserve(bank, p.account, p.amount, ref);
    const tx = this.ledger.mint(asset, p.wallet, p.amount, `活存轉換為存款代幣 ${ref}`, scenario);
    this.audit(scenario, "MINT", `${acct.owner} ${asset} ${p.amount}（${ref}）`, { amount: p.amount, chainRef: tx.txId });
    return tx;
  }

  /** Burn from the wallet → 代幣專戶 → 活存. */
  redeem(scenario: string, p: { wallet: string; asset: string; amount: number; account: string; ref?: string }): LedgerTx {
    const a = this.ledger.asset(p.asset);
    const ref = p.ref ?? this.ref("RDM");
    const tx = this.ledger.burn(p.asset, p.wallet, p.amount, `贖回為存款 ${ref}`, scenario);
    this.core.fromTokenReserve(a.issuer, p.account, p.amount, ref);
    this.audit(scenario, "REDEEM", `${p.wallet} ${p.asset} ${p.amount}（${ref}）`, { amount: p.amount, chainRef: tx.txId });
    return tx;
  }

  // --- corporate mint with dual control and signature (scenario 10) -------------

  requestMint(p: { corporate: string; coreAccount: string; wallet: string; amount: number; maker: string }): MintOrder {
    this.assertOpen();
    assertAmount(p.amount);
    const acct = this.core.account(BANK.DEMO, p.coreAccount);
    const why = this.creds.refusal(p.wallet, p.amount) ?? (this.core.available(acct) < p.amount ? "活存可用餘額不足" : undefined);
    if (why) throw new HttpError(422, "MINT_PRECHECK", why);
    const o: MintOrder = { id: this.ref("MO"), corporate: p.corporate, coreAccount: p.coreAccount, wallet: p.wallet, amount: p.amount, status: "PENDING_APPROVAL", maker: p.maker };
    this.core.hold(BANK.DEMO, p.coreAccount, o.id, p.amount);
    this.mintOrders.set(o.id, o);
    return o;
  }

  async approveMint(id: string, checker: string, scenario = "10"): Promise<MintOrder> {
    const o = this.mintOrders.get(id);
    if (!o) throw new HttpError(404, "UNKNOWN_ORDER", "鑄造訂單不存在");
    if (o.status !== "PENDING_APPROVAL") throw new HttpError(409, "NOT_PENDING", `訂單狀態為 ${o.status}`);
    if (checker === o.maker) throw new HttpError(403, "SOD_SELF_APPROVAL", "職能分離：覆核者不得為建單者");
    this.core.releaseHold(BANK.DEMO, o.coreAccount, o.id);
    o.digest = keccak256(toUtf8Bytes(canonicalJson({ id: o.id, wallet: o.wallet, amount: o.amount, asset: TOKEN.TWD })));
    o.signature = await this.opts.signer.signDigest(o.digest);
    o.signer = this.opts.signer.address();
    o.checker = checker;
    const tx = this.tokenize(scenario, { account: o.coreAccount, wallet: o.wallet, amount: o.amount, ref: o.id });
    o.tx = tx.txId;
    o.status = "MINTED";
    return o;
  }

  // --- interbank via FISC (scenario 05) ----------------------------------------

  /**
   * Payer's bank burns its token; the FISC platform settles bank reserves
   * (wholesale settlement); the payee's bank mints its own token. Same-bank
   * payments skip FISC and move the token directly.
   */
  payDomestic(scenario: string, p: { fromWallet: string; toWallet: string; amount: number; memo: string }): { txs: LedgerTx[]; fisc?: FiscMessage } {
    this.assertOpen();
    const from = this.ledger.wallet(p.fromWallet);
    const to = this.ledger.wallet(p.toWallet);
    const payerToken = this.tokenOf(from.bank, "TWD");
    if (from.bank === to.bank) return { txs: [this.ledger.transfer(payerToken, p.fromWallet, p.toWallet, p.amount, p.memo, scenario)] };
    const payeeToken = this.tokenOf(to.bank, "TWD");
    this.creds.checkReceiver(to, this.ledger.asset(payeeToken), p.amount);
    const e2e = this.ref("E2E");
    const burn = this.ledger.burn(payerToken, p.fromWallet, p.amount, `跨行付款銷毀 ${e2e}`, scenario);
    const msg: FiscMessage = { msgId: this.ref("FISC"), type: "pacs.008", debtorAgent: from.bank, creditorAgent: to.bank, amount: p.amount, currency: "TWD", endToEndId: e2e, status: "ACCEPTED" };
    this.fisc.push(msg);
    this.core.interbankSettle(from.bank, to.bank, p.amount, e2e);
    msg.status = "SETTLED";
    msg.settledAt = this.now().toISOString();
    const mint = this.ledger.mint(payeeToken, p.toWallet, p.amount, `跨行入帳鑄造 ${e2e}`, scenario);
    this.audit(scenario, "INTERBANK", `${from.bank}→${to.bank} ${p.amount}；財金 ${msg.msgId}（${msg.type}）`, { amount: p.amount, chainRef: mint.txId });
    return { txs: [burn, mint], fisc: msg };
  }

  // --- FX between the bank's own tokens (07, 13, 14) ----------------------------

  /** Bank FX desk converts TWDTD held in `wallet` into USDTD at `rate` (TWD per USD, 4 decimals as integer ×10000). */
  convertFx(scenario: string, p: { wallet: string; twd: number; rate10k: number }): { usd: number; txs: LedgerTx[] } {
    this.assertOpen();
    const usd = Math.floor((p.twd * 10_000) / p.rate10k);
    if (usd <= 0) throw new HttpError(422, "FX_TOO_SMALL", "換匯金額過小");
    const ref = this.ref("FX");
    const burn = this.ledger.burn(TOKEN.TWD, p.wallet, p.twd, `換匯賣出新臺幣 ${ref}`, scenario);
    this.core.fxConvert(BANK.DEMO, { currency: "TWD", amount: p.twd }, { currency: "USD", amount: usd }, ref);
    const mint = this.ledger.mint(TOKEN.USD, p.wallet, usd, `換匯買入美元 ${ref}`, scenario);
    return { usd, txs: [burn, mint] };
  }

  // --- loans (04, 17) -------------------------------------------------------------

  /** Books a loan and issues its proceeds as deposit tokens straight to `payTo`. */
  disburseLoan(scenario: string, p: { borrower: string; principal: number; rateBps: number; payTo: string }): { loan: Loan; tx: LedgerTx } {
    this.assertOpen();
    assertAmount(p.principal);
    const loan = this.contracts.create<Loan>("LOAN", scenario, { borrower: p.borrower, asset: TOKEN.TWD, principal: p.principal, rateBps: p.rateBps, outstanding: p.principal, repayments: [] }, "ACTIVE");
    this.creds.checkReceiver(this.ledger.wallet(p.payTo), this.ledger.asset(TOKEN.TWD), p.principal);
    this.core.lendToTokenReserve(BANK.DEMO, "TWD", p.principal, loan.id);
    const tx = this.ledger.mint(TOKEN.TWD, p.payTo, p.principal, `貸款撥付 ${loan.id}`, scenario);
    loan.disbursedTo = p.payTo;
    this.contracts.event(loan, "DISBURSED", p.payTo, tx);
    return { loan, tx };
  }

  repayLoan(scenario: string, loanId: string, fromWallet: string, amount: number): LedgerTx {
    const loan = this.contracts.get<Loan>(loanId, "LOAN");
    if (amount > loan.outstanding) throw new HttpError(422, "OVERPAY", "還款超過未償餘額");
    const tx = this.ledger.burn(TOKEN.TWD, fromWallet, amount, `還款 ${loan.id}`, scenario);
    this.core.repayFromTokenReserve(BANK.DEMO, "TWD", amount, `${loan.id}-R${loan.repayments.length + 1}`);
    loan.outstanding -= amount;
    loan.repayments.push({ ts: this.now().toISOString(), amount });
    if (loan.outstanding === 0) loan.status = "REPAID";
    this.contracts.event(loan, "REPAID", String(amount), tx);
    return tx;
  }

  // --- receivables (17) -------------------------------------------------------------

  issueReceivable(scenario: string, p: { id: string; obligor: string; holderWallet: string; face: number; maturityDays: number }): Receivable {
    const asset = `RCV-${p.id}`;
    this.registerSecurity(asset, "RECEIVABLE", p.obligor, `應付帳款憑證 ${p.id}`);
    const r = this.contracts.create<Receivable>("RECEIVABLE", scenario, {
      obligor: p.obligor, asset, face: p.face, maturity: new Date(this.now().getTime() + p.maturityDays * 86_400_000).toISOString(), pledged: {},
    }, "ISSUED");
    const tx = this.ledger.mint(asset, p.holderWallet, p.face, `發行可拆分付款憑證 ${r.id}`, scenario);
    this.contracts.event(r, "ISSUED", p.holderWallet, tx);
    return r;
  }

  /** Pledge units for financing; units already pledged by the holder cannot be pledged again. */
  pledgeReceivable(id: string, holderWallet: string, units: number): void {
    const r = this.contracts.get<Receivable>(id, "RECEIVABLE");
    const held = this.ledger.balance(holderWallet, r.asset);
    const already = r.pledged[holderWallet] ?? 0;
    if (units > held - already) {
      this.contracts.event(r, "DOUBLE_FINANCING_REFUSED", `${holderWallet} 持有 ${held}，已質押 ${already}，再申請 ${units}`);
      throw new HttpError(409, "DOUBLE_FINANCING", "憑證已用於融資，不得重複融資");
    }
    r.pledged[holderWallet] = already + units;
    this.contracts.event(r, "PLEDGED", `${holderWallet} ${units}`);
  }

  /** At maturity the obligor pays every holder pro rata; pledged units pay the lender. */
  settleReceivable(scenario: string, id: string, obligorWallet: string, lenderFor: (holder: string) => string | undefined): LedgerTx[] {
    const r = this.contracts.get<Receivable>(id, "RECEIVABLE");
    const holders = this.ledger.wallets().map((w) => ({ w: w.id, units: this.ledger.balance(w.id, r.asset) })).filter((h) => h.units > 0);
    const legs: Array<{ asset: string; from: string; to: string; amount: number }> = [];
    for (const h of holders) {
      const pledged = r.pledged[h.w] ?? 0;
      const lender = pledged ? lenderFor(h.w) : undefined;
      if (pledged && lender) legs.push({ asset: TOKEN.TWD, from: obligorWallet, to: lender, amount: pledged });
      if (h.units - (lender ? pledged : 0) > 0) legs.push({ asset: TOKEN.TWD, from: obligorWallet, to: h.w, amount: h.units - (lender ? pledged : 0) });
    }
    const pay = this.ledger.atomic(legs, `憑證到期兌付 ${r.id}`, scenario);
    const burns = holders.map((h) => this.ledger.burn(r.asset, h.w, h.units, `憑證註銷 ${r.id}`, scenario));
    r.status = "REDEEMED";
    this.contracts.event(r, "REDEEMED", `${holders.length} 位持有人`);
    return [...pay, ...burns];
  }

  // --- reconciliation -------------------------------------------------------------

  /** supply(deposit token) = token reserve at its issuing bank, per currency. Pauses on any break. */
  reconcile(): Reconciliation {
    const rows = this.ledger.assets().filter((a) => a.kind === "DEPOSIT_TOKEN").map((a) => {
      const supply = this.ledger.supply(a.id);
      const tokenReserve = this.core.tokenReserve(a.issuer, a.currency!);
      return { asset: a.id, issuer: a.issuer, currency: a.currency!, supply, tokenReserve, diff: supply - tokenReserve };
    });
    const ok = rows.every((r) => r.diff === 0);
    if (!ok && !this.paused) {
      this.paused = true;
      this.audit("--", "INVARIANT", "可程式化平台流通量≠代幣專戶，已暫停", { result: "ALERT" });
    }
    return { ok, rows };
  }

  snapshot() {
    return {
      mode: this.ledger.mode,
      risk: this.risk.name,
      paused: this.paused,
      assets: this.ledger.assets().map((a) => ({ ...a, supply: this.ledger.supply(a.id) })),
      wallets: this.ledger.wallets().map((w) => ({ ...w, holdings: this.ledger.holdings(w.id), credential: this.creds.get(w.id) })),
      contracts: this.contracts.list(),
      fisc: this.fisc,
      reconciliation: this.reconcile(),
    };
  }
}
