import { AuditLog } from "../audit/auditLog.js";
import { ContractKindRegistry } from "./contractTypes.js";
import type { CompliancePort, Credential, Decision, Tier } from "../ports/compliance.js";
import type { CoreBankingPort } from "../ports/core-banking.js";
import type { ContractExecutor, SpecId, TxRef } from "../ports/contract-spec.js";
import { HttpError } from "../util.js";
import { Asset, AssetKind, LedgerTx, LedgerView, SYSTEM_KINDS, WalletKind } from "./ledgerView.js";
import { ContractRole, DraftIntent, IntentOrchestrator, KeyTier, LedgerFailure, OrchestratorPorts } from "./orchestrator.js";

export { ContractKindRegistry };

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
  intentId?: string;
  intentHash?: string;
  ruleDecisionHash?: string;
  receipts?: string[];
  tx?: string;
}

export interface FiscMessage {
  msgId: string;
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
  /** 日內：on-chain supply vs event-listener supply vs core token reserve. */
  rows: Array<{ asset: string; issuer: string; currency: string; supply: number; ledgerSupply: number; tokenReserve: number; diff: number }>;
  /** 日終：per-wallet balances, event-listener projection vs ledger. */
  walletBreaks: Array<{ wallet: string; asset: string; view: number; ledger: number }>;
}

/** Key references (key pillar). Each role of the token contract has its own key (five powers). */
export const KEYS = {
  mint: (bank: string) => `k:T1m:${bank}`,
  redeem: (bank: string) => `k:T1r:${bank}`,
  compliance: "k:TC:DEMO",
  pause: "k:T0e:DEMO",
  root: "k:T0:DEMO",
  ops: "k:T2:DEMO-OPS",
  custody: "k:T3:DEMO-CUSTODY",
} as const;

/**
 * L3 營運平台 — programmable payment engine and issuance (鑄銷管理) for the
 * 17 application scenarios (SA/SD v4 slides 19, 25).
 *
 * Applications (L4) call this class only. It owns the intent orchestrator
 * (the only holder of LedgerPort + CustodyPort), reaches core banking and
 * compliance through their pillar ports, and exposes the L2 reference
 * contracts as the programmable payment engine.
 */
export class ProgrammablePlatform implements ContractExecutor {
  readonly view: LedgerView;
  readonly orchestrator: IntentOrchestrator;
  readonly contracts: ContractKindRegistry;
  readonly mintOrders = new Map<string, MintOrder>();
  readonly fisc: FiscMessage[] = [];
  paused = false;
  private seq = 0;
  private offsetMs = 0;
  private readonly base: () => Date;

  constructor(
    private readonly deps: {
      /** LedgerPort + CustodyPort (+ compliance, approvals) go to the orchestrator only (P1). */
      ports: OrchestratorPorts;
      core: CoreBankingPort;
      compliance: CompliancePort;
      audit: AuditLog;
      mode: "sim" | "live";
      clock?: () => Date;
    },
  ) {
    this.base = deps.clock ?? (() => new Date());
    this.view = new LedgerView(deps.ports.ledger, deps.mode);
    this.orchestrator = new IntentOrchestrator({ ...deps.ports, view: this.view, audit: deps.audit, clock: () => this.now() });
    this.contracts = new ContractKindRegistry(this);
  }

  /** Platform clock: wall clock + demo offset. Pass it to every component (ledger, pillars). */
  readonly clock = (): Date => new Date(this.base().getTime() + this.offsetMs);

  now(): Date {
    return this.clock();
  }

  get mode(): "sim" | "live" {
    return this.deps.mode;
  }

  get ledgerId(): string {
    return this.orchestrator.ledgerId;
  }

  get rulePack(): string {
    return this.deps.compliance.rulePack;
  }

  get escrow() {
    return this.contracts.escrow;
  }
  get swap() {
    return this.contracts.swap;
  }
  get mandate() {
    return this.contracts.mandate;
  }
  get collateral() {
    return this.contracts.collateral;
  }

  /** Creates keys (key pillar), binds the bank's deposit tokens (L1/L2) and opens bank books. */
  async init(): Promise<this> {
    const tiers: Array<[string, KeyTier, "HSM" | "MPC"]> = [
      [KEYS.mint(BANK.DEMO), "T1m", "HSM"], [KEYS.redeem(BANK.DEMO), "T1r", "HSM"],
      [KEYS.mint(BANK.PEER), "T1m", "HSM"], [KEYS.redeem(BANK.PEER), "T1r", "HSM"],
      [KEYS.compliance, "TC", "HSM"], [KEYS.pause, "T0e", "HSM"], [KEYS.root, "T0", "HSM"],
      [KEYS.ops, "T2", "MPC"], [KEYS.custody, "T3", "MPC"],
    ];
    for (const [keyRef, tier, backend] of tiers) await this.orchestrator.provisionKey(keyRef, tier, backend);
    await this.registerAsset({ id: TOKEN.TWD, kind: "DEPOSIT_TOKEN", issuer: BANK.DEMO, currency: "TWD", name: "示範銀行新臺幣存款代幣", allowlisted: true, scale: 2 });
    await this.registerAsset({ id: TOKEN.USD, kind: "DEPOSIT_TOKEN", issuer: BANK.DEMO, currency: "USD", name: "示範銀行美元存款代幣（海外分行）", allowlisted: true, scale: 2 });
    await this.registerAsset({ id: TOKEN.PEER_TWD, kind: "DEPOSIT_TOKEN", issuer: BANK.PEER, currency: "TWD", name: "他行新臺幣存款代幣", allowlisted: true, scale: 2 });
    await this.openParty("bank:DEMO", "示範銀行", "BANK", BANK.DEMO);
    await this.openParty("bank:PEER", "他行", "BANK", BANK.PEER);
    return this;
  }

  /** Binds an asset on the ledger with the five-power role keys. */
  private async registerAsset(a: Asset): Promise<Asset> {
    if (this.view.assets().some((x) => x.id === a.id)) return this.view.asset(a.id);
    const deposit = a.kind === "DEPOSIT_TOKEN";
    const roles: Partial<Record<ContractRole, string>> = deposit
      ? { MINTER: KEYS.mint(a.issuer), BURNER: KEYS.redeem(a.issuer), FREEZER: KEYS.compliance, PAUSER: KEYS.pause, UPGRADER: KEYS.root }
      : { MINTER: KEYS.ops, BURNER: KEYS.ops, FREEZER: KEYS.compliance, PAUSER: KEYS.pause, UPGRADER: KEYS.root };
    await this.orchestrator.bindAsset({ asset: a.id, scale: a.scale, allowlisted: a.allowlisted, roles, metadata: { kind: a.kind, issuer: a.issuer } });
    this.view.addAsset(a);
    return a;
  }

  private async openParty(id: string, owner: string, kind: WalletKind, bank: string): Promise<string> {
    if (this.view.hasWallet(id)) return id;
    const system = SYSTEM_KINDS.includes(kind);
    await this.orchestrator.openAccount(id, kind === "BANK" || kind === "CONTRACT" ? KEYS.ops : KEYS.custody, system);
    this.view.addWallet({ id, owner, kind, bank });
    return id;
  }

  ref(prefix: string): string {
    return `${prefix}-${String(++this.seq).padStart(6, "0")}`;
  }

  /** Demo/test only: move the platform clock forward (deadlines, expiry). */
  advance(ms: number): void {
    this.offsetMs += ms;
  }

  audit(scenario: string, action: string, detail: string, opts: { actor?: string; amount?: number; result?: "SUCCESS" | "REFUSED" | "ALERT" | "INFO"; chainRef?: string } = {}) {
    this.deps.audit.append({
      actor: opts.actor ?? "SCENARIO", actorName: opts.actor ? undefined : "應用案例引擎", role: "programmable", action: `SCN_${action}`,
      result: opts.result ?? "SUCCESS", target: `S${scenario}`, amount: opts.amount, chain: this.ledgerId, chainRef: opts.chainRef, detail,
    });
  }

  private assertOpen() {
    if (this.paused) throw new HttpError(409, "PAUSED", "可程式化平台已暫停（對帳不一致）");
  }

  // --- intents (every token movement) ------------------------------------------------

  private async run(d: DraftIntent): Promise<LedgerTx[]> {
    return (await this.orchestrator.execute(d)).txs;
  }

  /** Token movements an application asks for directly (payments between wallets). */
  async transfer(asset: string, from: string, to: string, amount: number, memo: string, scenario?: string): Promise<LedgerTx> {
    this.assertOpen();
    return (await this.run({ type: "TRANSFER", asset, legs: [{ from, to, amount }], memo, scenario }))[0];
  }

  /** Several transfers that either all apply or none (atomic DvP / PvP / batch). */
  async atomic(legs: Array<{ asset: string; from: string; to: string; amount: number }>, memo: string, scenario?: string): Promise<LedgerTx[]> {
    this.assertOpen();
    if (!legs.length) throw new HttpError(422, "NO_LEGS", "沒有交割腳");
    return this.run({ type: "ATOMIC", asset: legs[0].asset, legs, memo, scenario });
  }

  /** Issues a non-deposit asset (fund units, bonds, titles) — MINTER of that asset is the T2 operator key. */
  async issue(asset: string, to: string, amount: number, memo: string, scenario?: string): Promise<LedgerTx> {
    if (this.view.asset(asset).kind === "DEPOSIT_TOKEN") throw new HttpError(422, "USE_TOKENIZE", "存款代幣只能經 tokenize（先入代幣專戶）鑄造");
    return (await this.run({ type: "MINT", asset, legs: [{ to, amount }], memo, scenario }))[0];
  }

  /** ContractExecutor (port for the L2 reference contracts). */
  async call(spec: SpecId, call: string, args: Record<string, string>, legs: Array<{ asset: string; from: string; to: string; amount: number }>, memo: string, scenario?: string): Promise<TxRef[]> {
    this.assertOpen();
    const caps = { ESCROW: "CONTRACT_ESCROW", SWAP: "CONTRACT_SWAP", MANDATE: "CONTRACT_MANDATE", COLLATERAL: "CONTRACT_COLLATERAL" } as Record<string, string>;
    return this.run({
      type: "CONTRACT_CALL", asset: legs[0].asset, legs, memo, scenario,
      contract: { specId: spec, version: "1.0.0", call, args },
      requiredCapabilities: ["TOKEN_BASIC", ...(caps[spec] ? [caps[spec]] : [])],
    });
  }

  async openContractAccount(contractId: string): Promise<string> {
    return this.openParty(`contract:${contractId}`, contractId, "CONTRACT", "-");
  }

  balance(party: string, asset: string): number {
    return this.view.balance(party, asset);
  }

  // --- parties -------------------------------------------------------------------------

  /** Opens a customer: core account (with balance), wallet, and optionally a credential. */
  async onboard(p: { id: string; name: string; kind: WalletKind; bank?: string; currency?: string; deposit?: number; tier?: Tier; flags?: string[] }) {
    const bank = p.bank ?? BANK.DEMO;
    const wallet = await this.openParty(`w:${p.id}`, p.name, p.kind, bank);
    await this.deps.core.openAccount(bank, p.id, p.name, p.currency ?? "TWD", p.deposit ?? 0);
    if (p.tier) await this.issueCredential({ subject: p.name, wallet, tier: p.tier, flags: p.flags });
    return { wallet, account: p.id, bank };
  }

  async openWallet(id: string, name: string, kind: WalletKind, bank: string = BANK.DEMO, tier?: Tier, flags?: string[]): Promise<string> {
    const wallet = await this.openParty(`w:${id}`, name, kind, bank);
    if (tier) await this.issueCredential({ subject: name, wallet, tier, flags });
    return wallet;
  }

  /**
   * GL1 identity: the compliance pillar issues the credential (personal data
   * stays off-chain); the IDENTITY contract gets only account, expiry and the
   * per-transaction limit, written with the compliance key (TC).
   */
  async issueCredential(input: { subject: string; wallet: string; tier: Tier; validDays?: number; flags?: string[] }): Promise<Credential> {
    const vc = await this.deps.compliance.issueCredential(input);
    await this.run({
      type: "CONTRACT_CALL", asset: TOKEN.TWD, legs: [], memo: `白名單登錄 ${vc.id}`,
      contract: { specId: "IDENTITY", version: "1.0.0", call: "allow", args: { account: input.wallet, until: vc.expiresAt, perTxLimit: String(vc.perTxLimit) } },
      requiredCapabilities: ["ALLOWLIST_ONCHAIN"],
    });
    return vc;
  }

  async revokeCredential(wallet: string): Promise<void> {
    await this.deps.compliance.revokeCredential(wallet);
    await this.run({
      type: "CONTRACT_CALL", asset: TOKEN.TWD, legs: [], memo: `白名單移除 ${wallet}`,
      contract: { specId: "IDENTITY", version: "1.0.0", call: "disallow", args: { account: wallet } },
      requiredCapabilities: ["ALLOWLIST_ONCHAIN"],
    });
  }

  /** Scenario contract check: refuse with 403 if the credential does not allow it. */
  async requireCredential(wallet: string, amount: number, flag?: string): Promise<Credential> {
    const why = await this.deps.compliance.refusal(wallet, amount, flag);
    if (why) throw new HttpError(403, "CREDENTIAL_REFUSED", why);
    return (await this.deps.compliance.credential(wallet))!;
  }

  credentialRefusal(wallet: string, amount: number, flag?: string): Promise<string | undefined> {
    return this.deps.compliance.refusal(wallet, amount, flag);
  }

  /** Compliance-pillar decisions for applications (each stamped with a decisionHash). */
  get decide(): Pick<CompliancePort, "identityReview" | "documentReview" | "paymentFraud" | "sanctions" | "agentDrift" | "credit"> {
    return this.deps.compliance;
  }

  async registerSecurity(id: string, kind: AssetKind, issuer: string, name: string): Promise<Asset> {
    return this.registerAsset({ id, kind, issuer, name, allowlisted: false, scale: 0 });
  }

  tokenOf(bank: string, currency: string): string {
    const a = this.view.assets().find((x) => x.kind === "DEPOSIT_TOKEN" && x.issuer === bank && x.currency === currency);
    if (!a) throw new HttpError(422, "NO_TOKEN", `${bank} 未發行 ${currency} 存款代幣`);
    return a.id;
  }

  // --- core banking reads for applications --------------------------------------------

  account(bank: string, id: string) {
    return this.deps.core.account(bank, id);
  }

  tokenReserve(bank: string, currency: string) {
    return this.deps.core.tokenReserve(bank, currency);
  }

  cbReserveOf(bank: string) {
    return this.deps.core.cbReserveOf(bank);
  }

  // --- issuance / redemption -------------------------------------------------------------

  /**
   * 活存 → 代幣專戶 → MINT (T1m, maker + checker). Saga ①: if the ledger
   * definitely refuses (REJECTED / EXPIRED / refused before submit) the
   * deposit is put back; if the outcome is unknown it is left reserved for
   * manual follow-up (H-5: never release on uncertainty).
   */
  async tokenize(scenario: string, p: { bank?: string; account: string; wallet: string; amount: number; ref?: string; maker?: string; checker?: string }): Promise<LedgerTx> {
    this.assertOpen();
    assertAmount(p.amount);
    const bank = p.bank ?? BANK.DEMO;
    const acct = await this.deps.core.account(bank, p.account);
    const asset = this.tokenOf(bank, acct.currency);
    const ref = p.ref ?? this.ref("TKZ");
    // Receiver check first so a refusal leaves the core untouched.
    const w = this.view.wallet(p.wallet);
    if (!SYSTEM_KINDS.includes(w.kind)) {
      const why = await this.deps.compliance.refusal(p.wallet, p.amount);
      if (why) throw new HttpError(403, "NOT_ALLOWLISTED", `${p.wallet} 不得收受 ${asset}：${why}`);
    }
    await this.deps.core.toTokenReserve(bank, p.account, p.amount, ref);
    let tx: LedgerTx;
    try {
      tx = (await this.run({ type: "MINT", asset, legs: [{ to: p.wallet, amount: p.amount }], memo: `活存轉換為存款代幣 ${ref}`, businessRef: ref, scenario, maker: p.maker, checker: p.checker }))[0];
    } catch (e) {
      if (e instanceof LedgerFailure && e.definite) {
        await this.deps.core.reverseToDeposit(bank, p.account, p.amount, ref);
        this.audit(scenario, "REVERSAL", `鑄造未上鏈，已沖回活存 ${ref}：${e.message}`, { amount: p.amount, result: "ALERT" });
      }
      throw e;
    }
    this.audit(scenario, "MINT", `${acct.owner} ${asset} ${p.amount}（${ref}）`, { amount: p.amount, chainRef: tx.txId });
    return tx;
  }

  /** BURN from the wallet (T1r) → 代幣專戶 → 活存. Core is credited only after FINAL. */
  async redeem(scenario: string, p: { wallet: string; asset: string; amount: number; account: string; ref?: string }): Promise<LedgerTx> {
    this.assertOpen();
    const a = this.view.asset(p.asset);
    const ref = p.ref ?? this.ref("RDM");
    const tx = (await this.run({ type: "BURN", asset: p.asset, legs: [{ from: p.wallet, amount: p.amount }], memo: `贖回為存款 ${ref}`, businessRef: ref, scenario }))[0];
    await this.deps.core.fromTokenReserve(a.issuer, p.account, p.amount, ref);
    this.audit(scenario, "REDEEM", `${p.wallet} ${p.asset} ${p.amount}（${ref}）`, { amount: p.amount, chainRef: tx.txId });
    return tx;
  }

  // --- corporate mint with dual control (scenario 10) -------------------------------------

  async requestMint(p: { corporate: string; coreAccount: string; wallet: string; amount: number; maker: string }): Promise<MintOrder> {
    this.assertOpen();
    assertAmount(p.amount);
    const why = (await this.deps.compliance.refusal(p.wallet, p.amount)) ?? ((await this.deps.core.available(BANK.DEMO, p.coreAccount)) < p.amount ? "活存可用餘額不足" : undefined);
    if (why) throw new HttpError(422, "MINT_PRECHECK", why);
    const o: MintOrder = { id: this.ref("MO"), corporate: p.corporate, coreAccount: p.coreAccount, wallet: p.wallet, amount: p.amount, status: "PENDING_APPROVAL", maker: p.maker };
    await this.deps.core.hold(BANK.DEMO, p.coreAccount, o.id, p.amount);
    this.mintOrders.set(o.id, o);
    return o;
  }

  /** Checker approves on their device (FIDO2 over intentHash); T1m signs only after gates 1–3. */
  async approveMint(id: string, checker: string, scenario = "10"): Promise<MintOrder> {
    const o = this.mintOrders.get(id);
    if (!o) throw new HttpError(404, "UNKNOWN_ORDER", "鑄造訂單不存在");
    if (o.status !== "PENDING_APPROVAL") throw new HttpError(409, "NOT_PENDING", `訂單狀態為 ${o.status}`);
    if (checker === o.maker) throw new HttpError(403, "SOD_SELF_APPROVAL", "職能分離：覆核者不得為建單者");
    await this.deps.core.releaseHold(BANK.DEMO, o.coreAccount, o.id);
    const tx = await this.tokenize(scenario, { account: o.coreAccount, wallet: o.wallet, amount: o.amount, ref: o.id, maker: o.maker, checker });
    const exec = this.view.txs().find((t) => t.txId === tx.txId)!;
    o.intentId = exec.intentId;
    o.checker = checker;
    o.tx = tx.txId;
    o.status = "MINTED";
    return o;
  }

  // --- interbank via FISC (scenario 05) --------------------------------------------------

  async payDomestic(scenario: string, p: { fromWallet: string; toWallet: string; amount: number; memo: string }): Promise<{ txs: LedgerTx[]; fisc?: FiscMessage }> {
    this.assertOpen();
    const from = this.view.wallet(p.fromWallet);
    const to = this.view.wallet(p.toWallet);
    const payerToken = this.tokenOf(from.bank, "TWD");
    if (from.bank === to.bank) return { txs: [await this.transfer(payerToken, p.fromWallet, p.toWallet, p.amount, p.memo, scenario)] };
    const payeeToken = this.tokenOf(to.bank, "TWD");
    const why = await this.deps.compliance.refusal(p.toWallet, p.amount);
    if (why) throw new HttpError(403, "NOT_ALLOWLISTED", `${p.toWallet} 不得收受 ${payeeToken}：${why}`);
    const e2e = this.ref("E2E");
    const burn = (await this.run({ type: "BURN", asset: payerToken, legs: [{ from: p.fromWallet, amount: p.amount }], memo: `跨行付款銷毀 ${e2e}`, scenario }))[0];
    const msg: FiscMessage = { msgId: this.ref("FISC"), type: "pacs.008", debtorAgent: from.bank, creditorAgent: to.bank, amount: p.amount, currency: "TWD", endToEndId: e2e, status: "ACCEPTED" };
    this.fisc.push(msg);
    await this.deps.core.interbankSettle(from.bank, to.bank, p.amount, e2e);
    msg.status = "SETTLED";
    msg.settledAt = this.now().toISOString();
    const mint = (await this.run({ type: "MINT", asset: payeeToken, legs: [{ to: p.toWallet, amount: p.amount }], memo: `跨行入帳鑄造 ${e2e}`, scenario }))[0];
    this.audit(scenario, "INTERBANK", `${from.bank}→${to.bank} ${p.amount}；財金 ${msg.msgId}（${msg.type}）`, { amount: p.amount, chainRef: mint.txId });
    return { txs: [burn, mint], fisc: msg };
  }

  // --- FX between the bank's own tokens (07, 13, 14) ---------------------------------------

  async convertFx(scenario: string, p: { wallet: string; twd: number; rate10k: number }): Promise<{ usd: number; txs: LedgerTx[] }> {
    this.assertOpen();
    const usd = Math.floor((p.twd * 10_000) / p.rate10k);
    if (usd <= 0) throw new HttpError(422, "FX_TOO_SMALL", "換匯金額過小");
    const ref = this.ref("FX");
    const burn = (await this.run({ type: "BURN", asset: TOKEN.TWD, legs: [{ from: p.wallet, amount: p.twd }], memo: `換匯賣出新臺幣 ${ref}`, scenario }))[0];
    await this.deps.core.fxConvert(BANK.DEMO, { currency: "TWD", amount: p.twd }, { currency: "USD", amount: usd }, ref);
    const mint = (await this.run({ type: "MINT", asset: TOKEN.USD, legs: [{ to: p.wallet, amount: usd }], memo: `換匯買入美元 ${ref}`, scenario }))[0];
    return { usd, txs: [burn, mint] };
  }

  // --- loans (04, 17) -----------------------------------------------------------------

  async disburseLoan(scenario: string, p: { borrower: string; principal: number; rateBps: number; payTo: string }) {
    this.assertOpen();
    assertAmount(p.principal);
    const loan = await this.contracts.create<import("../assets/reference/contracts.js").Loan>("LOAN", scenario, { borrower: p.borrower, asset: TOKEN.TWD, principal: p.principal, rateBps: p.rateBps, outstanding: p.principal, repayments: [] }, "ACTIVE");
    const why = await this.deps.compliance.refusal(p.payTo, p.principal);
    if (why) throw new HttpError(403, "NOT_ALLOWLISTED", `${p.payTo} 不得收受 ${TOKEN.TWD}：${why}`);
    await this.deps.core.lendToTokenReserve(BANK.DEMO, "TWD", p.principal, loan.id);
    const tx = (await this.run({ type: "MINT", asset: TOKEN.TWD, legs: [{ to: p.payTo, amount: p.principal }], memo: `貸款撥付 ${loan.id}`, scenario }))[0];
    loan.disbursedTo = p.payTo;
    this.contracts.event(loan, "DISBURSED", p.payTo, tx);
    return { loan, tx };
  }

  async repayLoan(scenario: string, loanId: string, fromWallet: string, amount: number): Promise<LedgerTx> {
    const loan = this.contracts.get<import("../assets/reference/contracts.js").Loan>(loanId, "LOAN");
    if (amount > loan.outstanding) throw new HttpError(422, "OVERPAY", "還款超過未償餘額");
    const tx = (await this.run({ type: "BURN", asset: TOKEN.TWD, legs: [{ from: fromWallet, amount }], memo: `還款 ${loan.id}`, scenario }))[0];
    await this.deps.core.repayFromTokenReserve(BANK.DEMO, "TWD", amount, `${loan.id}-R${loan.repayments.length + 1}`);
    loan.outstanding -= amount;
    loan.repayments.push({ ts: this.now().toISOString(), amount });
    if (loan.outstanding === 0) loan.status = "REPAID";
    this.contracts.event(loan, "REPAID", String(amount), tx);
    return tx;
  }

  // --- receivables (17) ---------------------------------------------------------------

  async issueReceivable(scenario: string, p: { id: string; obligor: string; holderWallet: string; face: number; maturityDays: number }) {
    const asset = `RCV-${p.id}`;
    await this.registerSecurity(asset, "RECEIVABLE", p.obligor, `應付帳款憑證 ${p.id}`);
    const r = await this.contracts.create<import("../assets/reference/contracts.js").Receivable>("RECEIVABLE", scenario, {
      obligor: p.obligor, asset, face: p.face, maturity: new Date(this.now().getTime() + p.maturityDays * 86_400_000).toISOString(), pledged: {},
    }, "ISSUED");
    const tx = await this.issue(asset, p.holderWallet, p.face, `發行可拆分付款憑證 ${r.id}`, scenario);
    this.contracts.event(r, "ISSUED", p.holderWallet, tx);
    return r;
  }

  pledgeReceivable(id: string, holderWallet: string, units: number): void {
    const r = this.contracts.get<import("../assets/reference/contracts.js").Receivable>(id, "RECEIVABLE");
    const held = this.view.balance(holderWallet, r.asset);
    const already = r.pledged[holderWallet] ?? 0;
    if (units > held - already) {
      this.contracts.event(r, "DOUBLE_FINANCING_REFUSED", `${holderWallet} 持有 ${held}，已質押 ${already}，再申請 ${units}`);
      throw new HttpError(409, "DOUBLE_FINANCING", "憑證已用於融資，不得重複融資");
    }
    r.pledged[holderWallet] = already + units;
    this.contracts.event(r, "PLEDGED", `${holderWallet} ${units}`);
  }

  async settleReceivable(scenario: string, id: string, obligorWallet: string, lenderFor: (holder: string) => string | undefined): Promise<LedgerTx[]> {
    const r = this.contracts.get<import("../assets/reference/contracts.js").Receivable>(id, "RECEIVABLE");
    const holders = this.view.wallets().map((w) => ({ w: w.id, units: this.view.balance(w.id, r.asset) })).filter((h) => h.units > 0);
    const legs: Array<{ asset: string; from: string; to: string; amount: number }> = [];
    for (const h of holders) {
      const pledged = r.pledged[h.w] ?? 0;
      const lender = pledged ? lenderFor(h.w) : undefined;
      if (pledged && lender) legs.push({ asset: TOKEN.TWD, from: obligorWallet, to: lender, amount: pledged });
      if (h.units - (lender ? pledged : 0) > 0) legs.push({ asset: TOKEN.TWD, from: obligorWallet, to: h.w, amount: h.units - (lender ? pledged : 0) });
    }
    const pay = (await this.call("RECEIVABLE", "settle", { contractId: r.id }, legs, `憑證到期兌付 ${r.id}`, scenario)) as LedgerTx[];
    const burns: LedgerTx[] = [];
    for (const h of holders) burns.push((await this.run({ type: "BURN", asset: r.asset, legs: [{ from: h.w, amount: h.units }], memo: `憑證註銷 ${r.id}`, scenario }))[0]);
    r.status = "REDEEMED";
    this.contracts.event(r, "REDEEMED", `${holders.length} 位持有人`);
    return [...pay, ...burns];
  }

  // --- reconciliation (slide 22: 日內總量 + 日終逐戶) -------------------------------------

  async reconcile(): Promise<Reconciliation> {
    const rows: Reconciliation["rows"] = [];
    for (const a of this.view.assets().filter((x) => x.kind === "DEPOSIT_TOKEN")) {
      const supply = this.view.supply(a.id);
      const ledgerSupply = Number(BigInt((await this.orchestrator.supplyOf(a.id)).replace(".", "")) / 10n ** BigInt(a.scale));
      const tokenReserve = await this.deps.core.tokenReserve(a.issuer, a.currency!);
      rows.push({ asset: a.id, issuer: a.issuer, currency: a.currency!, supply, ledgerSupply, tokenReserve, diff: Math.max(Math.abs(supply - tokenReserve), Math.abs(ledgerSupply - tokenReserve)) });
    }
    const walletBreaks: Reconciliation["walletBreaks"] = [];
    for (const w of this.view.wallets()) {
      for (const [asset, v] of Object.entries(this.view.holdings(w.id))) {
        const a = this.view.asset(asset);
        const l = Number(BigInt((await this.orchestrator.balanceOf(w.id, asset)).replace(".", "")) / 10n ** BigInt(a.scale));
        if (l !== v) walletBreaks.push({ wallet: w.id, asset, view: v, ledger: l });
      }
    }
    const ok = rows.every((r) => r.diff === 0) && walletBreaks.length === 0;
    if (!ok && !this.paused) {
      this.paused = true;
      this.audit("--", "INVARIANT", "流通量／逐戶餘額與代幣專戶不一致，已暫停（差異零容忍）", { result: "ALERT" });
    }
    return { ok, rows, walletBreaks };
  }

  async snapshot() {
    return {
      mode: this.mode,
      ledger: this.orchestrator.describe(),
      rulePack: this.rulePack,
      paused: this.paused,
      assets: this.view.assets().map((a) => ({ ...a, supply: this.view.supply(a.id) })),
      wallets: await Promise.all(this.view.wallets().map(async (w) => ({ ...w, holdings: this.view.holdings(w.id), credential: await this.deps.compliance.credential(w.id) }))),
      contracts: this.contracts.list(),
      fisc: this.fisc,
      reconciliation: await this.reconcile(),
    };
  }
}

export function assertAmount(amount: number, what = "金額"): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpError(422, "BAD_AMOUNT", `${what}須為正整數`);
}

export type { Decision };
