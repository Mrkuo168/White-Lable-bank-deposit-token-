import { HttpError } from "../util.js";
import type { TxRef } from "../ports/contract-spec.js";
import type { LedgerTx } from "../platform/ledgerView.js";
import { BANK, ProgrammablePlatform, Reconciliation, TOKEN } from "../platform/platform.js";

/**
 * The 17 application scenarios of the PoC (PwC deck appendix slides 61–77),
 * each written as real orchestration over the programmable platform: wallets,
 * credentials, core-banking postings, contracts and ledger transfers. Step
 * numbers and labels follow the PoC swimlanes, so a run's trace can be laid
 * next to the PoC screen.
 *
 * Every scenario accepts `variant` to run its main exception path (refusal,
 * expiry, default…), which the tests use as the negative case.
 */

export interface StepTrace {
  n: number;
  label: string;
  ok: boolean;
  detail?: string;
  txs: string[];
}

export interface ScenarioRun {
  runId: string;
  scenario: string;
  title: string;
  variant?: string;
  status: "COMPLETED" | "REFUSED";
  outcome: string;
  steps: StepTrace[];
  startedAt: string;
  finishedAt: string;
  reconciliation: Reconciliation;
  error?: { code: string; message: string };
}

export interface ScenarioDef {
  id: string;
  title: string;
  segment: "零售" | "批發";
  slide: number;
  summary: string;
  contracts: string[];
  variants: Record<string, string>;
  run(ctx: Ctx): Promise<string>;
}

class Ctx {
  readonly steps: StepTrace[] = [];
  constructor(readonly p: ProgrammablePlatform, readonly runId: string, readonly scenario: string, readonly variant?: string) {}

  /** Party id unique to this run, so repeated runs never share balances. */
  id(name: string): string {
    return `${this.runId}-${name}`;
  }

  async step(n: number, label: string, fn: () => unknown | Promise<unknown>): Promise<void> {
    const s: StepTrace = { n, label, ok: false, txs: [] };
    this.steps.push(s);
    const out = await fn();
    const isTx = (x: unknown): x is LedgerTx => !!x && typeof x === "object" && "txId" in (x as object);
    const parts = ([] as unknown[]).concat(out ?? []);
    const txs = parts.filter(isTx);
    s.txs = txs.map((t) => t.txId);
    const text = parts.filter((x): x is string => typeof x === "string");
    const obj = parts.find((x): x is { detail: unknown } => !!x && typeof x === "object" && !isTx(x) && "detail" in (x as object));
    if (text.length) s.detail = text.join("；");
    else if (obj) s.detail = String(obj.detail);
    else if (txs.length) s.detail = txs.map((t) => `${t.type} ${t.amount.toLocaleString("en-US")} ${t.asset}`).join("；");
    s.ok = true;
  }
}

const DAY = 86_400_000;
const fmt = (n: number) => n.toLocaleString("en-US");

function must(d: { ok: boolean; reasons: string[] }, code: string): string {
  if (!d.ok) throw new HttpError(403, code, d.reasons.join("；"));
  return d.reasons.length ? d.reasons.join("；") : "通過";
}

export const SCENARIOS: ScenarioDef[] = [
  // ------------------------------------------------------------------ 01
  {
    id: "01", title: "客戶掌控的數位金融身分", segment: "零售", slide: 61,
    summary: "一次身分審查後核發不可轉讓憑證綁定錢包；場景合約只查驗憑證，不需重複提供個資。",
    contracts: ["白名單合約（CredentialRegistry）", "場景合約"],
    variants: { deepfake: "活體比對分數過低，憑證不核發", "no-credential": "交易對手無憑證，場景合約拒絕" },
    async run(c) {
      const cust = await c.p.onboard({ id: c.id("cust"), name: "林小姐", kind: "CUSTOMER", deposit: 200_000 });
      const shop = await c.p.openWallet(c.id("shop"), "線上精品店", "CORPORATE", BANK.DEMO, c.variant === "no-credential" ? undefined : "INSTITUTION", ["MERCHANT"]);
      await c.step(1, "客戶於銀行App申請開通錢包", async () => `錢包 ${cust.wallet}`);
      await c.step(2, "AI判讀文件並偵測冒用與深偽", async () => must(await c.p.decide.identityReview({ name: "林小姐", idNo: "A223456789", selfieMatch: c.variant === "deepfake" ? 0.42 : 0.97 }), "IDENTITY_REFUSED"));
      let tier: "STANDARD" = "STANDARD";
      await c.step(3, "依背景與行為核定風險等級", async () => `核定等級 ${tier}（單筆上限 2,000,000）`);
      await c.step(4, "憑證管理系統產生不可轉讓憑證", async () => {
        const vc = await c.p.issueCredential({ subject: "林小姐", wallet: cust.wallet, tier });
        return `${vc.id}，有效至 ${vc.expiresAt.slice(0, 10)}`;
      });
      await c.step(5, "憑證寫入白名單合約並綁定錢包", async () => await c.p.tokenize(c.scenario, { account: cust.account, wallet: cust.wallet, amount: 50_000 }));
      await c.step(6, "客戶以錢包發起交易", async () => "付款 12,800 給線上精品店");
      await c.step(7, "場景合約向白名單合約查驗憑證", async () => {
        await c.p.requireCredential(cust.wallet, 12_800);
        await c.p.requireCredential(shop, 12_800, "MERCHANT");
        return "雙方憑證有效、等級足夠";
      });
      await c.step(8, "查驗通過即執行，否則拒絕", async () => await c.p.transfer(TOKEN.TWD, cust.wallet, shop, 12_800, "場景合約付款", c.scenario));
      return "憑證核發並綁定錢包；場景合約查驗後完成付款";
    },
  },
  // ------------------------------------------------------------------ 02
  {
    id: "02", title: "高價值購買", segment: "零售", slide: 62,
    summary: "價金圈存於條件支付合約，地政過戶訊息到達即自動撥付；逾期退還買方。",
    contracts: ["價金圈存合約（Escrow）"],
    variants: { expired: "過戶訊息未於期限內到達，價金退還買方" },
    async run(c) {
      const buyer = await c.p.onboard({ id: c.id("buyer"), name: "陳先生", kind: "CUSTOMER", deposit: 15_000_000, tier: "ENHANCED" });
      const seller = await c.p.onboard({ id: c.id("seller"), name: "王女士", kind: "CUSTOMER", tier: "ENHANCED" });
      const price = 12_000_000;
      let escId = "";
      await c.step(1, "買方簽約並申請價金圈存", async () => `價金 ${fmt(price)}`);
      await c.step(2, "AI審閱契約與產權文件", async () => must(await c.p.decide.documentReview([{ kind: "買賣契約", ok: true }, { kind: "建物謄本", ok: true }]), "DOC_REVIEW_FAILED"));
      await c.step(3, "審閱通過，發行平台受理鑄造", async () => "鑄造訂單已受理");
      await c.step(4, "核心帳務將存款轉入專戶科目", async () => await c.p.tokenize(c.scenario, { account: buyer.account, wallet: buyer.wallet, amount: price }));
      await c.step(5, "價金圈存於合約，照常計息", async () => {
        const e = await c.p.escrow.open({ scenario: c.scenario, asset: TOKEN.TWD, amount: price, payer: buyer.wallet, payee: seller.wallet, conditions: [{ name: "TITLE_TRANSFERRED", by: "LAND-OFFICE" }], deadline: new Date(c.p.now().getTime() + 30 * DAY) });
        escId = e.id;
        return { detail: `${e.id}，期限 30 天；存款仍屬買方並計息` };
      });
      if (c.variant === "expired") {
        await c.step(6, "地政或監理機關回傳過戶完成訊息", async () => {
          c.p.advance(31 * DAY);
          return "逾 30 天未收到過戶訊息";
        });
        await c.step(8, "賣方贖回為存款；逾期則退還買方", async () => [await c.p.escrow.refund(escId), await c.p.redeem(c.scenario, { wallet: buyer.wallet, asset: TOKEN.TWD, amount: price, account: buyer.account })]);
        return "逾期未過戶，價金退還買方並轉回存款";
      }
      await c.step(6, "地政或監理機關回傳過戶完成訊息", async () => c.p.escrow.attest(escId, "TITLE_TRANSFERRED", "LAND-OFFICE", "收件字號 113-000123") && "過戶完成");
      await c.step(7, "合約自動撥付至賣方錢包", async () => await c.p.escrow.release(escId));
      await c.step(8, "賣方贖回為存款；逾期則退還買方", async () => await c.p.redeem(c.scenario, { wallet: seller.wallet, asset: TOKEN.TWD, amount: price, account: seller.account }));
      return "過戶完成即撥付賣方，賣方贖回為存款";
    },
  },
  // ------------------------------------------------------------------ 03
  {
    id: "03", title: "代幣化土地登記", segment: "零售", slide: 63,
    summary: "產權代幣與價金存款代幣在同步交割合約中同筆交換，消除付款未過戶風險。",
    contracts: ["產權代幣", "同步交割合約（AtomicSwap DvP）"],
    variants: { "seller-no-show": "賣方未存入產權代幣，逾期後價金退回買方" },
    async run(c) {
      const buyer = await c.p.onboard({ id: c.id("buyer"), name: "張先生", kind: "CUSTOMER", deposit: 20_000_000, tier: "ENHANCED" });
      const seller = await c.p.onboard({ id: c.id("seller"), name: "李先生", kind: "CUSTOMER", tier: "ENHANCED" });
      const land = await c.p.openWallet(c.id("land"), "地政登記系統", "ISSUER");
      const prop = `PROP-${c.runId}`;
      const price = 18_500_000;
      let swapId = "";
      await c.step(1, "地政機關發行對應登記的產權代幣", async () => {
        await c.p.registerSecurity(prop, "PROPERTY", "LAND-OFFICE", "大安區○○段 123 地號建物");
        return await c.p.issue(prop, seller.wallet, 1, "登記對應產權代幣", c.scenario);
      });
      await c.step(2, "買方於銀行App提出付款指示", async () => `價金 ${fmt(price)}`);
      await c.step(3, "AI判讀權利狀態並估價", async () => must(await c.p.decide.documentReview([{ kind: "登記謄本", ok: true }, { kind: "他項權利", ok: true }]), "DOC_REVIEW_FAILED") + `；估價 ${fmt(19_000_000)}`);
      await c.step(4, "發行平台鑄造價金的存款代幣", async () => await c.p.tokenize(c.scenario, { account: buyer.account, wallet: buyer.wallet, amount: price }));
      await c.step(5, "存款代幣進入同步交割合約", async () => {
        const s = await c.p.swap.open({ scenario: c.scenario, deadline: new Date(c.p.now().getTime() + 2 * DAY), legs: [
          { party: buyer.wallet, asset: TOKEN.TWD, amount: price, to: seller.wallet },
          { party: seller.wallet, asset: prop, amount: 1, to: buyer.wallet },
        ] });
        swapId = s.id;
        return await c.p.swap.deposit(s.id, buyer.wallet);
      });
      if (c.variant === "seller-no-show") {
        await c.step(6, "產權代幣進入同步交割合約", async () => {
          c.p.advance(3 * DAY);
          return "賣方逾期未存入";
        });
        await c.step(7, "同筆交換，價金撥付賣方", async () => await c.p.swap.unwind(swapId));
        return "賣方未交付產權代幣，合約逾期退回價金，無交割風險";
      }
      await c.step(6, "產權代幣進入同步交割合約", async () => await c.p.swap.deposit(swapId, seller.wallet));
      await c.step(7, "同筆交換，價金撥付賣方", async () => await c.p.swap.settle(swapId));
      await c.step(8, "交割結果回寫地政登記", async () => {
        if (c.p.view.balance(buyer.wallet, prop) !== 1) throw new HttpError(409, "REGISTRY_MISMATCH", "產權代幣未在買方");
        c.p.audit(c.scenario, "LAND_REGISTRY", `${prop} 所有權人更新為 張先生`);
        return "登記所有權人：張先生";
      });
      await c.step(9, "賣方贖回為存款", async () => await c.p.redeem(c.scenario, { wallet: seller.wallet, asset: TOKEN.TWD, amount: price, account: seller.account }));
      return "產權與價金同筆交換，登記回寫";
    },
  },
  // ------------------------------------------------------------------ 04
  {
    id: "04", title: "代幣化抵押貸款", segment: "零售", slide: 64,
    summary: "授信核定後於抵押權設定完成時撥款，貸款以存款代幣直接撥付賣方；還款紀錄回饋貸後監控。",
    contracts: ["貸款合約（Loan）"],
    variants: { "no-lien": "抵押權設定未完成，不撥款" },
    async run(c) {
      const borrower = await c.p.onboard({ id: c.id("borrower"), name: "黃先生", kind: "CUSTOMER", deposit: 600_000, tier: "ENHANCED" });
      const seller = await c.p.onboard({ id: c.id("seller"), name: "建商甲", kind: "CORPORATE", tier: "INSTITUTION" });
      let limit = 0;
      let rate = 0;
      let loanId = "";
      await c.step(1, "借款人於銀行App申請貸款", async () => "申貸 10,000,000；擔保品估值 15,000,000");
      await c.step(2, "AI評估還款能力並估算擔保品", async () => {
        const d = await c.p.decide.credit({ income: 1_400_000, collateralValue: 15_000_000 });
        must(d, "CREDIT_REFUSED");
        limit = d.limit;
        rate = d.rateBps;
        return `可貸額度 ${fmt(limit)}`;
      });
      await c.step(3, "授信系統核定額度與利率", async () => {
        if (limit < 10_000_000) throw new HttpError(403, "CREDIT_LIMIT", "額度不足");
        return `核定 10,000,000，年利率 ${(rate / 100).toFixed(2)}%`;
      });
      await c.step(4, "於地政機關完成抵押權設定", async () => {
        if (c.variant === "no-lien") throw new HttpError(409, "LIEN_PENDING", "抵押權設定尚未完成，不得撥款");
        return "第一順位抵押權設定完成";
      });
      await c.step(5, "發行平台鑄造貸款金額的存款代幣", async () => "授信核准，鑄造 10,000,000");
      await c.step(6, "貸款合約載入撥款與還款條件", async () => "撥款對象：賣方；240 期本息平均攤還");
      await c.step(7, "貸款直接撥付賣方錢包", async () => {
        const r = await c.p.disburseLoan(c.scenario, { borrower: borrower.wallet, principal: 10_000_000, rateBps: rate, payTo: seller.wallet });
        loanId = r.loan.id;
        return r.tx;
      });
      await c.step(8, "還款紀錄送AI貸後預警", async () => [
        await c.p.tokenize(c.scenario, { account: borrower.account, wallet: borrower.wallet, amount: 52_000 }),
        await c.p.repayLoan(c.scenario, loanId, borrower.wallet, 52_000),
      ]);
      await c.step(9, "賣方贖回為存款", async () => await c.p.redeem(c.scenario, { wallet: seller.wallet, asset: TOKEN.TWD, amount: 10_000_000, account: seller.account }));
      return "貸款直撥賣方，首期還款入帳";
    },
  },
  // ------------------------------------------------------------------ 05
  {
    id: "05", title: "零售支付", segment: "零售", slide: 65,
    summary: "掃共通支付碼付款：本行銷毀、財金平台行間清算、他行鑄造；同行直接移轉。",
    contracts: ["支付合約", "財金跨行介面（pacs.008）"],
    variants: { "same-bank": "商家在同一銀行，略過 6–8", fraud: "詐欺評分過高，付款攔阻" },
    async run(c) {
      const sameBank = c.variant === "same-bank";
      const consumer = await c.p.onboard({ id: c.id("consumer"), name: "吳小姐", kind: "CUSTOMER", deposit: 30_000, tier: "STANDARD" });
      const merchant = await c.p.openWallet(c.id("merchant"), "巷口咖啡", "CORPORATE", sameBank ? BANK.DEMO : BANK.PEER, "INSTITUTION", ["MERCHANT"]);
      const amount = c.variant === "fraud" ? 180_000 : 1_280;
      let fisc: unknown;
      await c.step(1, "消費者以銀行App掃共通支付碼", async () => `付款 ${fmt(amount)} 給巷口咖啡（${sameBank ? "同行" : "他行"}）`);
      await c.step(2, "AI於送出前完成詐欺評分", async () => must(await c.p.decide.paymentFraud({ amount, payer: consumer.wallet, payee: merchant, newPayee: c.variant === "fraud", hour: c.variant === "fraud" ? 2 : 14 }), "FRAUD_BLOCKED"));
      await c.step(3, "低風險放行，發行平台受理", async () => "受理");
      await c.step(4, "核心帳務同步扣減專戶存款", async () => await c.p.tokenize(c.scenario, { account: consumer.account, wallet: consumer.wallet, amount }));
      let r!: Awaited<ReturnType<ProgrammablePlatform["payDomestic"]>>;
      await c.step(5, "支付合約銷毀付款方的代幣", async () => {
        r = await c.p.payDomestic(c.scenario, { fromWallet: consumer.wallet, toWallet: merchant, amount, memo: "共通支付碼付款" });
        fisc = r.fisc;
        return sameBank ? [r.txs[0], "同行直接移轉，不需銷毀"] : r.txs[0];
      });
      if (!sameBank) {
        await c.step(6, "跨行付款指示送至財金平台", async () => `${r.fisc!.msgId}（${r.fisc!.type}）`);
        await c.step(7, "批發型CBDC行間清算", async () => `準備金 ${BANK.DEMO}→${BANK.PEER} ${fmt(amount)}`);
        await c.step(8, "商家往來銀行鑄造等額代幣", async () => r.txs[1]);
      }
      await c.step(9, "商家即時入帳；同行略過6–8", async () => `商家餘額 ${fmt(c.p.view.balance(merchant, sameBank ? TOKEN.TWD : TOKEN.PEER_TWD))}`);
      return fisc ? "跨行付款經財金平台清算，商家即時入帳" : "同行付款，商家即時入帳";
    },
  },
  // ------------------------------------------------------------------ 06
  {
    id: "06", title: "代理式商務", segment: "零售", slide: 66,
    summary: "使用者把額度與用途寫進授權額度合約，AI 代理人只能在授權內付款。",
    contracts: ["授權額度合約（Mandate）", "支付合約"],
    variants: { overspend: "代理人第二筆超過授權總額度，合約拒絕" },
    async run(c) {
      const user = await c.p.onboard({ id: c.id("user"), name: "周先生", kind: "CUSTOMER", deposit: 100_000, tier: "STANDARD" });
      const agent = await c.p.openWallet(c.id("agent"), "旅遊 AI 代理人", "AGENT");
      const airline = await c.p.openWallet(c.id("airline"), "航空公司", "CORPORATE", BANK.DEMO, "INSTITUTION", ["MERCHANT"]);
      let mid = "";
      await c.step(1, "使用者於銀行App設定額度與用途", async () => await c.p.tokenize(c.scenario, { account: user.account, wallet: user.wallet, amount: 60_000 }));
      await c.step(2, "授權條件寫入授權額度合約", async () => {
        const m = await c.p.mandate.grant({ scenario: c.scenario, principal: user.wallet, agent, asset: TOKEN.TWD, perTxCap: 30_000, totalCap: 40_000, purposes: ["TRAVEL"], validHours: 72 });
        mid = m.id;
        return `${m.id}：旅遊、單筆 30,000、總額 40,000、72 小時`;
      });
      await c.step(3, "使用者向AI代理人交辦需求", async () => "訂 12/20 台北—東京來回機票");
      await c.step(4, "代理人比價後向商家下單", async () => "選定航空公司 24,800");
      await c.step(5, "代理人經API提出付款請求", async () => "付款請求 24,800（TRAVEL）");
      await c.step(6, "AI檢查代理人行為是否偏離授權", async () => must(await c.p.decide.agentDrift({ mandatePurpose: ["TRAVEL"], purpose: "TRAVEL", amount: 24_800, perTxCap: 30_000 }), "AGENT_DRIFT"));
      await c.step(7, "通過後由發行平台送出交易", async () => "送出");
      await c.step(8, "支付合約接收付款指令", async () => "支付合約受理");
      await c.step(9, "向授權額度合約查驗額度與用途", async () => await c.p.mandate.pay(mid, { agent, payee: airline, amount: 24_800, purpose: "TRAVEL", memo: "機票" }));
      await c.step(10, "符合授權即付款，商家入帳", async () => {
        if (c.variant === "overspend") return await c.p.mandate.pay(mid, { agent, payee: airline, amount: 20_000, purpose: "TRAVEL", memo: "加購住宿" });
        return `航空公司入帳 24,800；授權餘額 ${fmt(40_000 - 24_800)}`;
      });
      return "代理人在授權內完成付款";
    },
  },
  // ------------------------------------------------------------------ 07
  {
    id: "07", title: "跨境支付與匯款", segment: "零售", slide: 67,
    summary: "篩查後鑄造新臺幣代幣，交收合約換為美元代幣，海外分行銷毀並入帳。",
    contracts: ["交收合約（FX PvP）", "海外分行入帳"],
    variants: { sanctioned: "收款人命中制裁名單，送出前攔阻" },
    async run(c) {
      const remitter = await c.p.onboard({ id: c.id("remitter"), name: "鄭先生", kind: "CUSTOMER", deposit: 500_000, tier: "STANDARD" });
      const payeeName = c.variant === "sanctioned" ? "NORTHWIND EMBARGOED LTD" : "Emily Cheng";
      const payee = await c.p.onboard({ id: c.id("payee"), name: payeeName, kind: "CUSTOMER", currency: "USD" });
      const branch = await c.p.openWallet(c.id("ny-branch"), "海外分行（紐約）", "BANK");
      const twd = 320_000;
      let usd = 0;
      await c.step(1, "匯款人於銀行App輸入匯款資料", async () => `新臺幣 ${fmt(twd)} 匯至美國 ${payeeName}`);
      await c.step(2, "AI比較各路徑的費用與到帳時間", async () => "代幣路徑：費用 NT$30、數秒；SWIFT：NT$600、1–2 日 → 選代幣路徑");
      await c.step(3, "送出前完成制裁與洗錢篩查", async () => must(await c.p.decide.sanctions({ name: payeeName, country: "US" }), "SANCTIONS_HIT"));
      await c.step(4, "發行平台鑄造新臺幣存款代幣", async () => await c.p.tokenize(c.scenario, { account: remitter.account, wallet: remitter.wallet, amount: twd }));
      await c.step(5, "核心帳務將存款轉入專戶科目", async () => `代幣專戶 TWD ${fmt(await c.p.tokenReserve(BANK.DEMO, "TWD"))}`);
      await c.step(6, "交收合約換為外幣存款代幣", async () => {
        const r = await c.p.convertFx(c.scenario, { wallet: remitter.wallet, twd, rate10k: 320_000 });
        usd = r.usd;
        return r.txs;
      });
      await c.step(7, "外幣存款代幣於鏈上移轉", async () => await c.p.transfer(TOKEN.USD, remitter.wallet, branch, usd, "匯款", c.scenario));
      await c.step(8, "海外分行銷毀代幣並入帳", async () => await c.p.redeem(c.scenario, { wallet: branch, asset: TOKEN.USD, amount: usd, account: payee.account }));
      await c.step(9, "海外收款人即時取得存款", async () => `收款人美元帳戶 ${fmt((await c.p.account(BANK.DEMO, payee.account)).balance)}`);
      return `匯出 NT$${fmt(twd)}，收款人入帳 US$${fmt(usd)}`;
    },
  },
  // ------------------------------------------------------------------ 08
  {
    id: "08", title: "即時存取活期帳戶", segment: "零售", slide: 68,
    summary: "活存隨時轉為存款代幣，用於支付或條件式付款；餘額回饋 AI 理財建議與異常偵測。",
    contracts: ["代幣合約", "白名單錢包"],
    variants: { burst: "短時間大量轉出，異常偵測凍結憑證" },
    async run(c) {
      const d = await c.p.onboard({ id: c.id("depositor"), name: "蔡小姐", kind: "CUSTOMER", deposit: 380_000, tier: "STANDARD" });
      const shop = await c.p.openWallet(c.id("shop"), "超市", "CORPORATE", BANK.DEMO, "INSTITUTION", ["MERCHANT"]);
      await c.step(1, "存戶於銀行App開通並申請轉換", async () => "轉換 100,000");
      await c.step(2, "核心帳務將活存轉入代幣專戶", async () => "活存 −100,000；專戶 +100,000");
      await c.step(3, "發行平台接收鑄造指示", async () => "受理");
      await c.step(4, "代幣合約鑄造等額存款代幣", async () => await c.p.tokenize(c.scenario, { account: d.account, wallet: d.wallet, amount: 100_000 }));
      await c.step(5, "代幣撥入存戶的白名單錢包", async () => `錢包餘額 ${fmt(c.p.view.balance(d.wallet, TOKEN.TWD))}`);
      const n = c.variant === "burst" ? 6 : 1;
      await c.step(6, "用於支付、投資或條件式付款", async () => { const out: LedgerTx[] = []; for (let i = 0; i < n; i++) out.push(await c.p.transfer(TOKEN.TWD, d.wallet, shop, 2_350, "日常支付", c.scenario)); return out; });
      const idle = c.p.view.balance(d.wallet, TOKEN.TWD);
      await c.step(7, "餘額與交易資料回饋AI預測", async () => `未來 30 天預估支出 18,000；閒置 ${fmt(idle - 18_000)}`);
      await c.step(8, "AI建議或自動轉入理財", async () => `建議轉 ${fmt(Math.max(0, idle - 18_000))} 至貨幣型基金（需存戶確認）`);
      await c.step(9, "動用行為即時送交異常偵測", async () => {
        const outs = c.p.view.txs({ scenario: c.scenario }).filter((t) => t.from === d.wallet).length;
        if (outs > 3) {
          await c.p.revokeCredential(d.wallet);
          c.p.audit(c.scenario, "ANOMALY", `${d.wallet} 短時間轉出 ${outs} 筆，憑證暫停`, { result: "ALERT" });
          throw new HttpError(403, "ANOMALY_FROZEN", `短時間轉出 ${outs} 筆，已暫停錢包憑證待查`);
        }
        return `轉出 ${outs} 筆，正常`;
      });
      return "活存隨時轉換為代幣並用於支付";
    },
  },
  // ------------------------------------------------------------------ 09
  {
    id: "09", title: "演算法投資", segment: "零售", slide: 69,
    summary: "AI 依目標產生配置，執行代理人在授權內提交申購；存款代幣與基金代幣同筆交換（DvP）。",
    contracts: ["授權額度合約", "交割合約（DvP）", "基金代幣"],
    variants: { unsuitable: "風險屬性不適合，配置不執行" },
    async run(c) {
      const inv = await c.p.onboard({ id: c.id("investor"), name: "許先生", kind: "CUSTOMER", deposit: 800_000, tier: "STANDARD" });
      const agent = await c.p.openWallet(c.id("exec-agent"), "執行代理人", "AGENT");
      const fm = await c.p.openWallet(c.id("fund-mgr"), "示範投信", "CORPORATE", BANK.DEMO, "INSTITUTION");
      const fund = `FUND-${c.runId}`;
      const amount = 300_000;
      const nav = 10;
      let mid = "";
      let sid = "";
      await c.step(1, "投資人於銀行App設定目標與金額", async () => "5 年、穩健成長、投入 300,000");
      await c.step(2, "AI完成風險屬性與適合度評估", async () => {
        if (c.variant === "unsuitable") throw new HttpError(403, "UNSUITABLE", "風險屬性保守型，不適合股票型基金");
        return "穩健型，適合平衡型基金";
      });
      await c.step(3, "AI依目標與市場產生配置", async () => "平衡型基金 100%");
      await c.step(4, "執行代理人於授權內產生指令", async () => {
        await c.p.tokenize(c.scenario, { account: inv.account, wallet: inv.wallet, amount });
        mid = (await c.p.mandate.grant({ scenario: c.scenario, principal: inv.wallet, agent, asset: TOKEN.TWD, perTxCap: amount, totalCap: amount, purposes: ["INVEST"], validHours: 24 })).id;
        return `申購指令 ${fmt(amount)}（授權 ${mid}）`;
      });
      await c.step(5, "代理人向交割合約提交申購", async () => {
        await c.p.registerSecurity(fund, "SECURITY", "示範投信", "示範平衡型基金");
        sid = (await c.p.swap.open({ scenario: c.scenario, deadline: new Date(c.p.now().getTime() + DAY), legs: [
          { party: inv.wallet, asset: TOKEN.TWD, amount, to: fm },
          { party: fm, asset: fund, amount: amount / nav, to: inv.wallet },
        ] })).id;
        c.p.mandate.authorize(mid, { agent, payee: `contract:${sid}`, amount, purpose: "INVEST" });
        return sid;
      });
      await c.step(6, "存款代幣自錢包進入合約", async () => await c.p.swap.deposit(sid, inv.wallet));
      await c.step(7, "投信依申購發行基金代幣", async () => await c.p.issue(fund, fm, amount / nav, `淨值 ${nav} 發行受益權單位`, c.scenario));
      await c.step(8, "基金代幣進入合約，同筆交換", async () => [await c.p.swap.deposit(sid, fm), ...await c.p.swap.settle(sid)]);
      await c.step(9, "基金代幣撥入投資人錢包", async () => `持有 ${fmt(c.p.view.balance(inv.wallet, fund))} 單位`);
      return "代理人在授權內完成基金申購，款券同步交割";
    },
  },
  // ------------------------------------------------------------------ 10
  {
    id: "10", title: "數位貨幣發行", segment: "零售", slide: 70,
    summary: "企業網銀鑄造：白名單、餘額與額度檢核，雙人覆核後以銀行金鑰簽章鑄造，鏈上事件回饋勾稽。",
    contracts: ["代幣合約", "鑄造訂單（雙人覆核＋簽章）"],
    variants: { "self-approve": "建單者自行覆核，職能分離拒絕" },
    async run(c) {
      const corp = await c.p.onboard({ id: c.id("corp"), name: "範例電子", kind: "CORPORATE", deposit: 80_000_000, tier: "INSTITUTION" });
      let oid = "";
      await c.step(1, "企業客戶於網銀下達鑄造指示", async () => "鑄造 30,000,000");
      await c.step(2, "檢核白名單、餘額與額度", async () => {
        const o = await c.p.requestMint({ corporate: "範例電子", coreAccount: corp.account, wallet: corp.wallet, amount: 30_000_000, maker: "corp-clerk" });
        oid = o.id;
        return `${o.id}：白名單、餘額、額度通過；已圈存`;
      });
      await c.step(3, "核心帳務將活存轉入專戶科目", async () => "核准後過帳（圈存中）");
      await c.step(4, "帳務完成後建立鑄造訂單", async () => oid);
      await c.step(5, "雙人覆核後以多簽金鑰簽章", async () => {
        const o = await c.p.approveMint(oid, c.variant === "self-approve" ? "corp-clerk" : "bank-checker", c.scenario);
        return `覆核 ${o.checker}（FIDO2 簽 intentHash）；T1m 發行金鑰經三道閘門簽章；意圖 ${o.intentId}`;
      });
      await c.step(6, "代幣合約執行鑄造", async () => c.p.view.txs({ scenario: c.scenario }).find((t) => t.txId === c.p.mintOrders.get(oid)!.tx));
      await c.step(7, "等額代幣撥入客戶錢包", async () => `錢包 ${fmt(c.p.view.balance(corp.wallet, TOKEN.TWD))}`);
      await c.step(8, "交易上鏈並達到最終性", async () => "模擬帳本即時最終性");
      await c.step(9, "鏈上事件回饋勾稽，異常即暫停", async () => {
        const r = await c.p.reconcile();
        if (!r.ok) throw new HttpError(409, "RECON_BREAK", "流通量≠代幣專戶，已暫停");
        return "流通量＝代幣專戶";
      });
      return "雙人覆核、簽章後鑄造並勾稽一致";
    },
  },
  // ------------------------------------------------------------------ 11
  {
    id: "11", title: "可程式化投資", segment: "批發", slide: 71,
    summary: "財務長設定流動性下限，超出部分依規則自動申購貨幣基金（DvP），部位受限額監控。",
    contracts: ["投資規則合約", "同步交割合約（DvP）"],
    variants: { "below-floor": "可投資金額不足，規則不觸發" },
    async run(c) {
      const corp = await c.p.onboard({ id: c.id("corp"), name: "範例電子", kind: "CORPORATE", deposit: 100_000_000, tier: "INSTITUTION" });
      const issuer = await c.p.openWallet(c.id("mmf"), "貨幣市場基金", "CORPORATE", BANK.DEMO, "INSTITUTION");
      const mmf = `MMF-${c.runId}`;
      const floor = 20_000_000;
      const cap = 50_000_000;
      const balance = c.variant === "below-floor" ? 25_000_000 : 60_000_000;
      let invest = 0;
      await c.step(1, "財務長於網銀設定流動性下限", async () => `下限 ${fmt(floor)}；單一基金上限 ${fmt(cap)}`);
      await c.step(2, "規則寫入投資規則合約", async () => await c.p.tokenize(c.scenario, { account: corp.account, wallet: corp.wallet, amount: balance }));
      const forecast = 8_000_000;
      await c.step(3, "ERP與帳戶資料送入AI預測", async () => `未來 7 日淨流出 ${fmt(forecast)}`);
      await c.step(4, "AI計算可投資金額與配置", async () => {
        invest = Math.max(0, c.p.view.balance(corp.wallet, TOKEN.TWD) - floor - forecast);
        invest = Math.min(invest, cap) - (Math.min(invest, cap) % 1_000);
        return `可投資 ${fmt(invest)}`;
      });
      if (invest === 0) {
        await c.step(5, "依規則觸發申購或贖回", async () => "低於下限加預估流出，不觸發");
        return "可投資金額為 0，規則未觸發";
      }
      let sid = "";
      await c.step(5, "依規則觸發申購或贖回", async () => `申購 ${fmt(invest)}`);
      await c.step(6, "合約自企業錢包提撥存款代幣", async () => {
        await c.p.registerSecurity(mmf, "SECURITY", "貨幣市場基金", "示範貨幣市場基金");
        sid = (await c.p.swap.open({ scenario: c.scenario, deadline: new Date(c.p.now().getTime() + DAY), legs: [
          { party: corp.wallet, asset: TOKEN.TWD, amount: invest, to: issuer },
          { party: issuer, asset: mmf, amount: invest, to: corp.wallet },
        ] })).id;
        return sid;
      });
      await c.step(7, "存款代幣進入同步交割合約", async () => await c.p.swap.deposit(sid, corp.wallet));
      await c.step(8, "基金發行機構發行基金代幣", async () => await c.p.issue(mmf, issuer, invest, "淨值 1 發行", c.scenario));
      await c.step(9, "基金代幣進入合約，同筆交換", async () => [await c.p.swap.deposit(sid, issuer), ...await c.p.swap.settle(sid)]);
      await c.step(10, "部位回饋限額監控，逾限告警", async () => {
        const pos = c.p.view.balance(corp.wallet, mmf);
        return pos > cap ? "逾限，告警" : `部位 ${fmt(pos)} ≤ 上限`;
      });
      return `依規則申購 ${fmt(invest)}，款券同步交割`;
    },
  },
  // ------------------------------------------------------------------ 12
  {
    id: "12", title: "代幣化債務與股權資本市場", segment: "批發", slide: 72,
    summary: "債券代幣發行：認購款與債券同步交割，名冊依鏈上持有，付息依名冊批次撥付。",
    contracts: ["發行與付息合約", "同步交割合約（DvP）"],
    variants: { "retail-investor": "非專業投資人認購，憑證資格不符拒絕" },
    async run(c) {
      const issuer = await c.p.onboard({ id: c.id("issuer"), name: "範例電子", kind: "CORPORATE", deposit: 10_000_000, tier: "INSTITUTION" });
      const uw = await c.p.openWallet(c.id("uw"), "示範銀行證券承銷", "BANK");
      const invs: Array<Awaited<ReturnType<ProgrammablePlatform["onboard"]>>> = [];
      for (const [i, n] of ["壽險甲", "投信乙", c.variant === "retail-investor" ? "自然人丙" : "銀行丙"].entries())
        invs.push(await c.p.onboard({ id: c.id(`inv${i}`), name: n, kind: "CORPORATE", deposit: 400_000_000, tier: "INSTITUTION", flags: n === "自然人丙" ? [] : ["PROFESSIONAL_INVESTOR"] }));
      const alloc = [200_000_000, 150_000_000, 150_000_000];
      const bond = `BOND-${c.runId}`;
      const face = 100_000;
      let sid = "";
      await c.step(1, "發行企業委託銀行證券承銷", async () => "3 年期無擔保公司債 500,000,000");
      await c.step(2, "AI依發行條件草擬公開說明書", async () => "公開說明書初稿（待人工審閱）");
      await c.step(3, "AI依市場與信用資料建議利率", async () => "票面利率 1.85%");
      await c.step(4, "發行條件寫入發行與付息合約", async () => {
        await c.p.registerSecurity(bond, "SECURITY", "範例電子", "範例電子 3 年期公司債（票面 100,000）");
        return await c.p.issue(bond, uw, 500_000_000 / face, "發行債券代幣（待交割）", c.scenario);
      });
      await c.step(5, "投資人於網銀提出認購", async () => {
        for (const [i, v] of invs.entries()) await c.p.requireCredential(v.wallet, alloc[i], "PROFESSIONAL_INVESTOR");
        return "認購資格查驗通過";
      });
      await c.step(6, "存款代幣認購款進入合約", async () => {
        for (const [i, v] of invs.entries()) await c.p.tokenize(c.scenario, { account: v.account, wallet: v.wallet, amount: alloc[i] });
        sid = (await c.p.swap.open({ scenario: c.scenario, deadline: new Date(c.p.now().getTime() + DAY), legs: [
          ...invs.map((v, i) => ({ party: v.wallet, asset: TOKEN.TWD, amount: alloc[i], to: uw })),
          ...invs.map((v, i) => ({ party: uw, asset: bond, amount: alloc[i] / face, to: v.wallet })),
        ] })).id;
        const out = []; for (const v of invs) out.push(await c.p.swap.deposit(sid, v.wallet)); return out;
      });
      await c.step(7, "發行債券代幣，款券同步交割", async () => { const out = []; for (const _ of invs) out.push(await c.p.swap.deposit(sid, uw)); return [...out, ...(await c.p.swap.settle(sid))]; });
      await c.step(8, "持有名冊登錄於集保結算所", async () => invs.map((v) => `${v.wallet.split("-").pop()} ${c.p.view.balance(v.wallet, bond)} 張`).join("；"));
      await c.step(9, "募得款項經承銷撥付發行企業", async () => await c.p.transfer(TOKEN.TWD, uw, issuer.wallet, 500_000_000, "募得款項撥付", c.scenario));
      await c.step(10, "付息還本依名冊撥付（循6反向）", async () => {
        const holders = invs.map((v) => ({ w: v.wallet, units: c.p.view.balance(v.wallet, bond) }));
        const coupon = (units: number) => Math.round(units * face * 0.0185);
        return await c.p.atomic(holders.map((h) => ({ asset: TOKEN.TWD, from: issuer.wallet, to: h.w, amount: coupon(h.units) })), "第 1 年付息", c.scenario);
      });
      return "債券款券同步交割，付息依鏈上名冊撥付";
    },
  },
  // ------------------------------------------------------------------ 13
  {
    id: "13", title: "交易銀行", segment: "批發", slide: 73,
    summary: "母公司設定額度，財資代理人依 AI 資金缺口預測調撥至海外子公司；超額部位歸集，超門檻轉人工。",
    contracts: ["授權額度合約", "資金池合約"],
    variants: { "over-threshold": "調撥金額超過門檻，轉母公司人工覆核" },
    async run(c) {
      const parent = await c.p.onboard({ id: c.id("parent"), name: "臺灣母公司", kind: "CORPORATE", deposit: 300_000_000, tier: "INSTITUTION" });
      const tw2 = await c.p.onboard({ id: c.id("tw-sub"), name: "臺中子公司", kind: "CORPORATE", deposit: 50_000_000, tier: "INSTITUTION" });
      const hk = await c.p.onboard({ id: c.id("hk-sub"), name: "海外子公司", kind: "CORPORATE", currency: "USD" });
      const agent = await c.p.openWallet(c.id("treasury-agent"), "財資代理人", "AGENT");
      const branch = await c.p.openWallet(c.id("hk-branch"), "海外分行", "BANK");
      const threshold = 20_000_000;
      const need = c.variant === "over-threshold" ? 25_000_000 : 6_400_000;
      let mid = "";
      await c.step(1, "母公司設定調撥權限與額度", async () => {
        await c.p.tokenize(c.scenario, { account: parent.account, wallet: parent.wallet, amount: 100_000_000 });
        mid = (await c.p.mandate.grant({ scenario: c.scenario, principal: parent.wallet, agent, asset: TOKEN.TWD, perTxCap: threshold, totalCap: 60_000_000, purposes: ["INTRAGROUP"], validHours: 168 })).id;
        return `${mid}：單筆門檻 ${fmt(threshold)}`;
      });
      await c.step(2, "應收應付與部位資料送入AI", async () => "ERP 應收應付、各地部位");
      await c.step(3, "AI預測各地未來七日資金缺口", async () => `海外子公司缺口 NT$${fmt(need)}`);
      await c.step(4, "財資代理人於額度內產生調撥指令", async () => {
        if (need > threshold) {
          c.p.audit(c.scenario, "MANUAL_REVIEW", `調撥 ${fmt(need)} 超過門檻 ${fmt(threshold)}，轉人工覆核`, { result: "INFO" });
          throw new HttpError(409, "MANUAL_REVIEW", `調撥 ${fmt(need)} 超過門檻，已轉母公司人工覆核`);
        }
        c.p.mandate.authorize(mid, { agent, payee: branch, amount: need, purpose: "INTRAGROUP" });
        return `調撥 NT$${fmt(need)}`;
      });
      let usd = 0;
      await c.step(5, "網銀API檢核後鑄造或扣減", async () => {
        const r = await c.p.convertFx(c.scenario, { wallet: parent.wallet, twd: need, rate10k: 320_000 });
        usd = r.usd;
        return r.txs;
      });
      await c.step(6, "存款代幣於鏈上移轉", async () => await c.p.transfer(TOKEN.USD, parent.wallet, branch, usd, "集團調撥", c.scenario));
      await c.step(7, "海外分行銷毀代幣並入帳", async () => await c.p.redeem(c.scenario, { wallet: branch, asset: TOKEN.USD, amount: usd, account: hk.account }));
      await c.step(8, "海外子公司數秒到帳", async () => `海外子公司 US$${fmt((await c.p.account(BANK.DEMO, hk.account)).balance)}`);
      await c.step(9, "超額部位依資金池合約歸集", async () => {
        await c.p.tokenize(c.scenario, { account: tw2.account, wallet: tw2.wallet, amount: 45_000_000 });
        const keep = 15_000_000;
        const excess = c.p.view.balance(tw2.wallet, TOKEN.TWD) - keep;
        return await c.p.transfer(TOKEN.TWD, tw2.wallet, parent.wallet, excess, `資金池歸集（保留 ${fmt(keep)}）`, c.scenario);
      });
      await c.step(10, "超過門檻者轉母公司人工覆核", async () => "本次無超門檻指令");
      return "依預測調撥海外子公司並完成歸集";
    },
  },
  // ------------------------------------------------------------------ 14
  {
    id: "14", title: "代幣化外匯", segment: "批發", slide: 74,
    summary: "代理人在價格區間內向交易室詢價，新臺幣代幣與美元代幣在同步交收合約中 PvP 交換。",
    contracts: ["同步交收合約（PvP）"],
    variants: { "out-of-band": "報價超出授權區間，代理人不下單" },
    async run(c) {
      const payer = await c.p.onboard({ id: c.id("payer"), name: "範例電子", kind: "CORPORATE", deposit: 200_000_000, tier: "INSTITUTION" });
      const desk = await c.p.onboard({ id: c.id("fx-desk"), name: "示範銀行交易室", kind: "BANK", currency: "USD", deposit: 10_000_000 });
      const payee = await c.p.onboard({ id: c.id("payee"), name: "US Supplier Inc.", kind: "CORPORATE", currency: "USD", tier: "INSTITUTION" });
      const usd = 1_000_000;
      const band: [number, number] = [31.8, 32.3];
      const quote = c.variant === "out-of-band" ? 32.6 : 32.05;
      const twd = Math.round(usd * quote);
      let sid = "";
      await c.step(1, "付款企業於網銀輸入付款需求", async () => `支付 US$${fmt(usd)} 予 US Supplier Inc.`);
      await c.step(2, "AI預測匯率區間與換匯時點", async () => `區間 ${band[0]}–${band[1]}，建議今日 10:30 前`);
      await c.step(3, "AI比較各清算路徑的成本與時效", async () => "代幣 PvP：即時、無 Herstatt 風險");
      await c.step(4, "執行代理人於價格區間內下單", async () => must(await c.p.decide.sanctions({ name: "US Supplier Inc.", country: "US" }), "SANCTIONS_HIT"));
      await c.step(5, "向交易室報價系統詢價成交", async () => {
        if (quote < band[0] || quote > band[1]) throw new HttpError(409, "QUOTE_OUT_OF_BAND", `報價 ${quote} 超出授權區間 ${band[0]}–${band[1]}`);
        return `成交 ${quote}；新臺幣 ${fmt(twd)}`;
      });
      await c.step(6, "成交條件提交同步交收合約", async () => {
        await c.p.tokenize(c.scenario, { account: payer.account, wallet: payer.wallet, amount: twd });
        await c.p.tokenize(c.scenario, { account: desk.account, wallet: desk.wallet, amount: usd });
        sid = (await c.p.swap.open({ scenario: c.scenario, deadline: new Date(c.p.now().getTime() + 3_600_000), legs: [
          { party: payer.wallet, asset: TOKEN.TWD, amount: twd, to: desk.wallet },
          { party: desk.wallet, asset: TOKEN.USD, amount: usd, to: payee.wallet },
        ] })).id;
        return sid;
      });
      await c.step(7, "新臺幣存款代幣進入合約", async () => await c.p.swap.deposit(sid, payer.wallet));
      await c.step(8, "美元存款代幣進入合約", async () => await c.p.swap.deposit(sid, desk.wallet));
      await c.step(9, "美元代幣移轉至海外分行", async () => await c.p.swap.settle(sid));
      await c.step(10, "海外收款方即時入帳", async () => await c.p.redeem(c.scenario, { wallet: payee.wallet, asset: TOKEN.USD, amount: usd, account: payee.account }));
      return `PvP 完成：NT$${fmt(twd)} ↔ US$${fmt(usd)}`;
    },
  },
  // ------------------------------------------------------------------ 15
  {
    id: "15", title: "代幣化擔保品", segment: "批發", slide: 75,
    summary: "選擇成本最低的合格擔保品移入擔保合約，依市價自動追繳、返還，違約時處分撥付對手。",
    contracts: ["擔保合約（Collateral）"],
    variants: { default: "追繳未補足，擔保品處分撥付交易對手" },
    async run(c) {
      const prov = await c.p.openWallet(c.id("provider"), "證券商甲", "CORPORATE", BANK.DEMO, "INSTITUTION");
      const cpty = await c.p.openWallet(c.id("cpty"), "交易對手乙", "CORPORATE", BANK.DEMO, "INSTITUTION");
      const bond = `GOVB-${c.runId}`;
      let cid = "";
      await c.step(1, "提供擔保方的部位送入保證金系統", async () => {
        await c.p.registerSecurity(bond, "SECURITY", "財政部", "代幣化政府公債（每單位 100）");
        return await c.p.issue(bond, prov, 1_000_000, "託管中的代幣化公債", c.scenario);
      });
      await c.step(2, "AI預測當日保證金需求", async () => "保證金需求 40,000,000");
      await c.step(3, "AI挑選成本最低的合格擔保品", async () => "代幣化公債（機會成本 0.4%）優於存款代幣（1.2%）");
      await c.step(4, "選定存款代幣或代幣化債券", async () => "選定代幣化公債，折扣 5%");
      await c.step(5, "擔保品移入擔保合約", async () => {
        const p = await c.p.collateral.post({ scenario: c.scenario, provider: prov, beneficiary: cpty, asset: bond, units: 430_000, price: 100, haircutPct: 5, requirement: 40_000_000 });
        cid = p.id;
        return `${p.id}：430,000 單位，擔保價值 ${fmt(c.p.collateral.value(p))}`;
      });
      await c.step(6, "市價資料持續送入AI價值監控", async () => "公債價格 100 → 96");
      await c.step(7, "擔保合約的部位同步送入監控", async () => "部位同步");
      let call = 0;
      await c.step(8, "價值變動觸發再平衡", async () => {
        const r = await c.p.collateral.revalue(cid, 96);
        call = r.action === "CALL" ? r.units : 0;
        return `${r.action} ${fmt(r.units)} 單位（擔保價值 ${fmt(r.value)}）`;
      });
      await c.step(9, "追繳、返還或處分撥付對手", async () => {
        if (c.variant === "default") return await c.p.collateral.liquidate(cid);
        const out: TxRef[] = [];
        if (call) out.push(await c.p.collateral.topUp(cid, call));
        const r = await c.p.collateral.revalue(cid, 101);
        if (r.action === "RETURN") out.push(await c.p.collateral.returnExcess(cid, r.units));
        return out;
      });
      await c.step(10, "交易對手取得擔保品或返還款", async () => (c.variant === "default" ? `對手取得 ${fmt(c.p.view.balance(cpty, bond))} 單位` : "價格回升 101，超額擔保已返還"));
      return c.variant === "default" ? "違約處分，擔保品撥付交易對手" : "追繳補足後，價格回升返還超額擔保";
    },
  },
  // ------------------------------------------------------------------ 16
  {
    id: "16", title: "更智慧的合約", segment: "批發", slide: 76,
    summary: "貿易貨款圈存於條件支付合約，審單、洗錢偵測、物流與報關確認齊備後自動撥付。",
    contracts: ["條件支付合約（Escrow）"],
    variants: { discrepancy: "單據不符，條件未齊備；逾期退還進口商" },
    async run(c) {
      const imp = await c.p.onboard({ id: c.id("importer"), name: "範例電子（進口商）", kind: "CORPORATE", deposit: 60_000_000, tier: "INSTITUTION" });
      const exp = await c.p.onboard({ id: c.id("exporter"), name: "越南出口商", kind: "CORPORATE", tier: "INSTITUTION" });
      const amount = 42_000_000;
      let eid = "";
      await c.step(1, "進口商於企業網銀申請貨款圈存", async () => `貨款 ${fmt(amount)}，信用狀替代`);
      await c.step(2, "發行平台鑄造存款代幣", async () => await c.p.tokenize(c.scenario, { account: imp.account, wallet: imp.wallet, amount }));
      await c.step(3, "貨款圈存於條件支付合約", async () => {
        eid = (await c.p.escrow.open({ scenario: c.scenario, asset: TOKEN.TWD, amount, payer: imp.wallet, payee: exp.wallet, deadline: new Date(c.p.now().getTime() + 45 * DAY), conditions: [
          { name: "DOCS_OK", by: "DOC-REVIEW" }, { name: "AML_OK", by: "AML" }, { name: "BL_SIGNED", by: "CARRIER" }, { name: "CUSTOMS_CLEARED", by: "CUSTOMS" },
        ] })).id;
        return eid;
      });
      await c.step(4, "出口商上傳提單、發票等單據", async () => "提單、商業發票、裝箱單、產地證明");
      const docOk = c.variant !== "discrepancy";
      await c.step(5, "AI審單通過後送洗錢偵測", async () => {
        const d = await c.p.decide.documentReview([{ kind: "提單", ok: true }, { kind: "商業發票", ok: docOk, note: "金額與合約不符" }]);
        if (!d.ok) return `審單不符：${d.reasons.join("；")}（不寫入條件）`;
        return must(await c.p.decide.sanctions({ name: "越南出口商", country: "VN" }), "SANCTIONS_HIT");
      });
      await c.step(6, "審單與偵測結果寫入合約", async () => {
        if (!docOk) return "僅寫入洗錢偵測結果";
        c.p.escrow.attest(eid, "DOCS_OK", "DOC-REVIEW");
        c.p.escrow.attest(eid, "AML_OK", "AML");
        return "DOCS_OK、AML_OK";
      });
      await c.step(7, "物流與報關節點簽章上鏈", async () => {
        c.p.escrow.attest(eid, "BL_SIGNED", "CARRIER", "B/L 已簽發");
        c.p.escrow.attest(eid, "CUSTOMS_CLEARED", "CUSTOMS", "進口報關放行");
        return "BL_SIGNED、CUSTOMS_CLEARED";
      });
      if (!docOk) {
        await c.step(8, "條件齊備，合約自動撥付貨款", async () => {
          try {
            await c.p.escrow.release(eid);
          } catch (e) {
            c.p.advance(46 * DAY);
            return [await c.p.escrow.refund(eid), `${(e as Error).message}；逾期退還進口商`];
          }
          return "";
        });
        return "單據不符未撥付，逾期退還進口商";
      }
      await c.step(8, "條件齊備，合約自動撥付貨款", async () => await c.p.escrow.release(eid));
      await c.step(9, "出口商贖回或憑以申請融資", async () => await c.p.redeem(c.scenario, { wallet: exp.wallet, asset: TOKEN.TWD, amount, account: exp.account }));
      return "四項條件齊備，貨款自動撥付出口商";
    },
  },
  // ------------------------------------------------------------------ 17
  {
    id: "17", title: "代幣化信貸與私募市場", segment: "批發", slide: 77,
    summary: "中心廠應付帳款發行可拆分付款憑證，供應鏈逐層流轉並憑以融資，鏈上質押紀錄防止重複融資。",
    contracts: ["付款憑證（Receivable）", "融資合約（Loan）"],
    variants: { "double-financing": "同一憑證二次申請融資，合約拒絕" },
    async run(c) {
      const anchor = await c.p.onboard({ id: c.id("anchor"), name: "中心廠", kind: "CORPORATE", deposit: 50_000_000, tier: "INSTITUTION" });
      const t1 = await c.p.openWallet(c.id("tier1"), "一階供應商", "CORPORATE", BANK.DEMO, "INSTITUTION");
      const t2 = await c.p.openWallet(c.id("tier2"), "二階供應商", "CORPORATE", BANK.DEMO, "INSTITUTION");
      let rid = "";
      let asset = "";
      let loanId = "";
      await c.step(1, "中心廠於企業網銀確認應付帳款", async () => "應付 10,000,000，90 天");
      await c.step(2, "於財金平台發行可拆分的付款憑證", async () => {
        const r = await c.p.issueReceivable(c.scenario, { id: c.runId, obligor: "中心廠", holderWallet: t1, face: 10_000_000, maturityDays: 90 });
        rid = r.id;
        asset = r.asset;
        return r.id;
      });
      await c.step(3, "憑證由一階拆分流轉至二階供應商", async () => await c.p.transfer(asset, t1, t2, 4_000_000, "拆分轉讓支付貨款", c.scenario));
      await c.step(4, "供應商憑所持憑證申請融資", async () => "二階供應商申請 4,000,000");
      await c.step(5, "鏈上憑證與交易紀錄送入AI", async () => `持有 ${fmt(c.p.view.balance(t2, asset))}`);
      await c.step(6, "排除重複融資後進行動態評分", async () => {
        c.p.pledgeReceivable(rid, t2, 4_000_000);
        if (c.variant === "double-financing") c.p.pledgeReceivable(rid, t2, 4_000_000);
        return "質押登錄，無重複融資";
      });
      let limit = 0;
      let rate = 0;
      await c.step(7, "授信系統核定額度與利率", async () => {
        const d = await c.p.decide.credit({ receivable: 4_000_000 });
        must(d, "CREDIT_REFUSED");
        limit = d.limit;
        rate = d.rateBps;
        return `額度 ${fmt(limit)}，年利率 ${(rate / 100).toFixed(2)}%`;
      });
      await c.step(8, "發行平台鑄造融資款的存款代幣", async () => "鑄造融資款");
      await c.step(9, "融資合約撥款予供應商", async () => {
        const r = await c.p.disburseLoan(c.scenario, { borrower: t2, principal: limit, rateBps: rate, payTo: t2 });
        loanId = r.loan.id;
        return r.tx;
      });
      await c.step(10, "到期由中心廠兌付，憑證註銷", async () => {
        c.p.advance(90 * DAY);
        const txs = [await c.p.tokenize(c.scenario, { account: anchor.account, wallet: anchor.wallet, amount: 10_000_000 })];
        txs.push(...await c.p.settleReceivable(c.scenario, rid, anchor.wallet, (h) => (h === t2 ? "bank:DEMO" : undefined)));
        txs.push(await c.p.repayLoan(c.scenario, loanId, "bank:DEMO", limit));
        return txs;
      });
      return "憑證逐層流轉並融資，到期兌付註銷、融資自動清償";
    },
  },
];

/** Runs one scenario and returns its trace. Refusals are part of the result, not errors. */
export async function runScenario(p: ProgrammablePlatform, id: string, opts: { variant?: string; by?: string } = {}): Promise<ScenarioRun> {
  const def = SCENARIOS.find((s) => s.id === id);
  if (!def) throw new HttpError(404, "UNKNOWN_SCENARIO", `沒有案例 ${id}`);
  if (opts.variant && !(opts.variant in def.variants)) throw new HttpError(400, "UNKNOWN_VARIANT", `案例 ${id} 沒有情境 ${opts.variant}`);
  const runId = p.ref(`S${id}`);
  const ctx = new Ctx(p, runId, id, opts.variant);
  const startedAt = p.now().toISOString();
  p.audit(id, "RUN_START", `${def.title}${opts.variant ? `（${def.variants[opts.variant]}）` : ""}；${runId}`, { actor: opts.by, result: "INFO" });
  let status: ScenarioRun["status"] = "COMPLETED";
  let outcome: string;
  let error: ScenarioRun["error"];
  try {
    outcome = await def.run(ctx);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    status = "REFUSED";
    error = { code: err.code, message: err.message };
    outcome = `第 ${ctx.steps.at(-1)?.n ?? 0} 步拒絕：${err.message}`;
    const last = ctx.steps.at(-1);
    if (last) last.detail = err.message;
  }
  p.audit(id, status === "COMPLETED" ? "RUN_DONE" : "RUN_REFUSED", `${runId}：${outcome}`, { actor: opts.by, result: status === "COMPLETED" ? "SUCCESS" : "REFUSED" });
  return { runId, scenario: id, title: def.title, variant: opts.variant, status, outcome, steps: ctx.steps, startedAt, finishedAt: p.now().toISOString(), reconciliation: await p.reconcile(), error };
}

export function scenarioCatalog() {
  return SCENARIOS.map(({ run: _run, ...rest }) => rest);
}
