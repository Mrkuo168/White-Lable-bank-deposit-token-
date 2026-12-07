// Walks the demo flow in headless Chromium and saves screenshots.
// Usage: npm start (in another shell), then: node scripts/screenshots.mjs [baseUrl] [outDir] [width]
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";

const base = process.argv[2] || "http://localhost:8080";
const out = process.argv[3] || "docs/screenshots";
const width = Number(process.argv[4] || 768);
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const errors = [];
async function newPage() {
  const ctx = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 2, locale: "zh-TW" });
  const page = await ctx.newPage();
  // 422 = a refused pre-check, which the walkthrough triggers on purpose.
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("status of 422")) errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  return page;
}
const shot = (page, name, fullPage = true) => page.screenshot({ path: `${out}/${name}.png`, fullPage });

async function login(page, empId, { shots = false, prefix = "" } = {}) {
  await page.goto(base);
  await page.waitForSelector("#f-login");
  if (shots) await shot(page, `${prefix}01-login`);
  await page.fill("#emp", empId);
  // The demo directory accepts any first factor; use a throwaway value.
  await page.fill("#secret", randomUUID());
  await page.click("#f-login button[type=submit]");
  await page.waitForSelector("#f-otp");
  await page.waitForFunction(() => /\d{6}/.test(document.querySelector("#demo-otp")?.textContent || ""));
  await page.click("[data-act=fill-otp]");
  if (shots) await shot(page, `${prefix}02-otp`);
  await page.click("#f-otp button[type=submit]");
  await page.waitForSelector("h2:has-text('PAM 權限同步')");
  if (shots) await shot(page, `${prefix}03-pam`);
}

// rejections
for (const [emp, name] of [["1000401", "04-denied-no-group"], ["1000501", "05-denied-disabled"], ["1000601", "06-denied-sod"]]) {
  const p = await newPage();
  await login(p, emp);
  await shot(p, name);
  await p.context().close();
}

// maker
const maker = await newPage();
await login(maker, "1000101", { shots: true });
await maker.waitForSelector(".tabs");
await maker.waitForSelector("#f-req");
await maker.fill("#amount", "80000000");
await maker.fill("#memo", "東區分行跨夜備付");
await maker.waitForSelector(".checks li");
await maker.waitForTimeout(400);
await shot(maker, "07-maker-mint");
await maker.click("#f-req button[type=submit]");
await maker.waitForTimeout(600);
// anomaly: the same request again (duplicate reference) is refused and alerted
await maker.fill("#amount", "80000000");
await maker.fill("#memo", "東區分行跨夜備付");
await maker.waitForSelector(".checks li");
await maker.waitForTimeout(600);
await shot(maker, "08b-maker-refused-duplicate");
// The UI keeps the button disabled; a scripted client sending it anyway is refused and alerted.
await maker.evaluate(() => fetch("/api/requests", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" }, body: JSON.stringify({ type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 80000000, memo: "東區分行跨夜備付" }) }));
// refused: allocate to a non-whitelisted branch
await maker.click("[data-act=ftype][data-v=ALLOCATE]");
await maker.selectOption("#to", "BR-SOUTH");
await maker.fill("#amount", "10000000");
await maker.waitForTimeout(600);
await shot(maker, "08-maker-refused-whitelist");
await maker.click("[data-act=tab][data-v=overview]");
await maker.waitForSelector(".kpi");
await maker.waitForTimeout(300);
await shot(maker, "09-overview");
await maker.click("[data-act=tab][data-v=wallets]");
await maker.waitForSelector(".wallet");
await shot(maker, "10-wallets");

// checker
const checker = await newPage();
await login(checker, "1000102");
await checker.waitForSelector("#f-approve");
await shot(checker, "11-checker-inbox");
await checker.click("[data-act=demo-step]");
await checker.waitForFunction(() => /\d{6}/.test(document.querySelector("#step-otp")?.value || ""));
await checker.click("#f-approve button[type=submit]");
await checker.waitForSelector(".drawer");
await checker.waitForTimeout(300);
await shot(checker, "12-approved-settled", false);

// auditor
const auditor = await newPage();
await login(auditor, "1000201");
await auditor.waitForSelector("table");
await auditor.click("[data-act=verify]");
await auditor.waitForSelector(".alert.ok");
await shot(auditor, "13-audit-trail", false);
await auditor.click("[data-act=tab][data-v=security]");
await auditor.waitForSelector("#sec-net");
await auditor.waitForTimeout(300);
await shot(auditor, "16-security-dashboard");
await shot(auditor, "16a-security-top", false);

// admin JIT
const admin = await newPage();
await login(admin, "1000301");
await shot(admin, "14-admin-jit");
await admin.fill("#jit-reason", "變更單 CHG-0001 檢視 Appliance 設定");
await admin.click("#f-jit button[type=submit]");
await admin.waitForSelector("h3:has-text('執行鏈 Adapter')");
await shot(admin, "15-admin-system");
await admin.click("[data-act=tab][data-v=security]");
await admin.waitForSelector("#f-kill");
await admin.fill("#kill-reason", "演練：疑似簽章金鑰外洩，先停止受理");
await admin.click("#f-kill button[type=submit]");
await admin.waitForSelector(".kill.on");
await admin.waitForTimeout(300);
await shot(admin, "17-security-kill-switch", false);
await admin.fill("#kill-reason", "演練結束，對帳一致");
await admin.click("#f-kill button[type=submit]");
await admin.waitForSelector(".kill:not(.on)");

await browser.close();
if (errors.length) {
  console.error("Browser errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(`Screenshots written to ${out}`);
