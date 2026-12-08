// Demo Bank TWD-TD console (vanilla JS, no build step).
// Security: all dynamic values go through esc(); no inline handlers (CSP script-src 'self').

const $ = (sel, root = document) => root.querySelector(sel);
const root = document.getElementById("app");

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = (s) => new Raw(s);
/** Tagged template that escapes every interpolation unless wrapped in raw(). */
function h(strings, ...vals) {
  let out = strings[0];
  vals.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.s : esc(x))).join("");
    else out += v instanceof Raw ? v.s : esc(v);
    out += strings[i + 1];
  });
  return raw(out);
}

const twd = (n) => "NT$" + Number(n || 0).toLocaleString("en-US");
const twdShort = (n) => {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1e8) return "NT$" + (v / 1e8).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " 億";
  if (Math.abs(v) >= 1e4) return "NT$" + (v / 1e4).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " 萬";
  return twd(v);
};
const tpe = (iso) => (iso ? new Date(iso).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }) : "");
const short = (s, n = 10) => (s && s.length > n * 2 ? s.slice(0, n) + "…" + s.slice(-6) : s || "");

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    credentials: "same-origin",
    headers: opts.body ? { "Content-Type": "application/json", "X-Requested-With": "fetch" } : { "X-Requested-With": "fetch" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    if (res.status === 401 && S.session && !path.startsWith("/api/auth")) {
      S.session = null;
      S.login = { step: "id", method: "ad", notice: "已閒置逾時或工作階段結束，請重新登入" };
      render();
    }
    throw err;
  }
  return data;
}

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2800);
}

// --------------------------------------------------------------------------
// state
const S = {
  config: null,
  session: null,
  login: { step: "id", method: "ad" },
  tab: "overview",
  scn: { sel: "01", run: null, data: null },
  overview: null,
  requests: [],
  form: { type: "MINT", chain: "CANTON", fromWallet: "", toWallet: "HQ", amount: "", memo: "" },
  checks: null,
  selected: null,
  audit: { filter: {}, entries: [], total: 0, verify: null, limit: 50 },
  system: null,
  security: null,
  drawer: null,
  busy: false,
};

const TYPE_LABEL = { MINT: "鑄造", ALLOCATE: "總行→分行調撥", TRANSFER: "錢包間轉帳", REDEEM: "贖回" };
const STATUS = {
  PENDING_APPROVAL: ["待覆核", "warn"], REJECTED: ["已退回", "bad"], CANCELLED: ["已撤回", "mut"], FUNDED: ["已圈存／簽章", ""],
  SUBMITTED: ["已送鏈", ""], SETTLED: ["已結算", "ok"], FAILED: ["失敗", "bad"],
};
const RESULT = { SUCCESS: ["成功", "ok"], REFUSED: ["拒絕", "bad"], REJECTED: ["退回", "warn"], FAILED: ["失敗", "bad"], ALERT: ["告警", "bad"], INFO: ["紀錄", "mut"] };
const ACTION = {
  SYSTEM_START: "系統啟動", LOGIN_FIRST_FACTOR: "登入：第一因子", LOGIN_OTP: "登入：OTP", LOGIN_PAM: "登入：PAM 權限",
  SESSION_START: "登入成功", SESSION_END: "登出／逾時", REQUEST_MINT: "申請鑄造", REQUEST_ALLOCATE: "申請調撥",
  REQUEST_TRANSFER: "申請轉帳", REQUEST_REDEEM: "申請贖回", REQUEST_CANCEL: "撤回申請", APPROVE: "覆核核准", REJECT: "覆核退回",
  CSI_SIGNED: "CSI 簽章", CHAIN_SUBMIT: "送鏈", SETTLED: "結算完成", SETTLEMENT: "結算", INVARIANT_CHECK: "全域不變量",
  ANOMALY_DETECTED: "異常偵測", KILL_SWITCH_ON: "緊急暫停", KILL_SWITCH_OFF: "恢復受理",
  AUDIT_VIEW: "檢視稽核軌跡", AUDIT_VERIFY: "驗證雜湊鏈", AUDIT_EXPORT: "匯出 CSV", ACCESS_DENIED: "越權嘗試", SYSTEM_VIEW: "檢視系統設定",
  CONFIG_LIMITS: "參數異動", BATCH_RUN: "批次作業", HOUSEKEEPING: "歷史資料移轉", ARCHIVE_VERIFY: "封存驗證", API_QUERY: "API 查詢", API_AUTH: "API 認證",
};

/** "field: before → after" for every changed field of an audit entry (R-19). */
function changeList(e) {
  if (e.before === undefined && e.after === undefined) return "";
  if (e.before === null) return h`<ul class="chg"><li><span class="muted">新增</span> → <b>${e.after?.status ?? ""}</b></li></ul>`;
  const flat = (o, p = "", out = {}) => {
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) flat(v, p ? `${p}.${k}` : k, out);
    else if (p) out[p] = o;
    return out;
  };
  const b = flat(e.before ?? {}), a = flat(e.after ?? {});
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k]));
  const fmt = (v) => (v === undefined || v === null ? "—" : String(v));
  return h`<ul class="chg">${keys.slice(0, 6).map((k) => h`<li><span class="mono">${k}</span> ${fmt(b[k])} → <b>${fmt(a[k])}</b></li>`)}</ul>`;
}
const ROLE_TAG = { maker: ["經辦", ""], checker: ["覆核主管", "ok"], audit: ["內稽內控", "vio"], admin: ["特權 JIT", "warn"] };
const chainTag = (c) => h`<span class="tag ${c === "BESU" ? "besu" : "canton"}">${c === "BESU" ? "Besu" : "Canton"}</span>`;
const statusTag = (s) => h`<span class="tag ${STATUS[s]?.[1] ?? ""}">${STATUS[s]?.[0] ?? s}</span>`;

// --------------------------------------------------------------------------
// login
const FLOW = [
  ["身分驗證", "員工代號 + AD 網域密碼，或行員憑證 IC 卡"],
  ["第二因子", "行動 OTP／憑證 PIN，綁定登記裝置"],
  ["PAM 取得權限", "在職狀態、單位、TWD-TD 群組、職能分離檢查"],
  ["角色對應與 Session", "對應系統角色；閒置 15 分登出；全程寫入稽核軌跡"],
];
const STEP_INDEX = { id: 0, otp: 1, pam: 2 };

function demoTag(e) {
  const p = S.config.groupPrefix + "-";
  const g = (e.groups || []).filter((x) => x.startsWith(p)).map((x) => x.slice(p.length));
  if (e.status !== "ACTIVE") return ["PAM 停用", "bad"];
  if (g.length > 1) return ["職能分離衝突", "bad"];
  if (!g.length) return ["未授權本系統", "mut"];
  return { "TREASURY-MAKER": ["經辦", ""], "TREASURY-CHECKER": ["覆核主管", "ok"], "AUDIT-READONLY": ["內稽內控", "vio"], "SYSADMIN-PRIV": ["特權 JIT", "warn"] }[g[0]] || ["其他", "mut"];
}

function viewLogin() {
  const L = S.login;
  const idx = STEP_INDEX[L.step];
  let panel;
  if (L.step === "id") {
    panel = h`
      <h2>行員登入</h2>
      ${L.notice ? h`<div class="alert warn">${L.notice}</div>` : ""}
      ${L.error ? h`<div class="alert bad">${L.error}</div>` : ""}
      <div class="seg" role="tablist" aria-label="登入方式">
        <button type="button" class="${L.method === "ad" ? "on" : ""}" data-act="method" data-v="ad">員工代號＋AD 密碼</button>
        <button type="button" class="${L.method === "card" ? "on" : ""}" data-act="method" data-v="card">行員憑證 IC 卡</button>
      </div>
      <form id="f-login" class="stack" autocomplete="off">
        <div></div>
        <div class="fld"><label for="emp">員工代號</label>
          <input id="emp" class="num" inputmode="numeric" maxlength="7" pattern="\\d{7}" placeholder="7 位數員工代號" value="${L.emp || ""}" required></div>
        ${L.method === "ad"
          ? h`<div class="fld"><label for="secret">AD 網域密碼</label><input id="secret" type="password" placeholder="請輸入密碼" required></div>`
          : h`<div class="alert info">請插入行員憑證 IC 卡，系統將讀取憑證並要求輸入 PIN。</div>
              <div class="fld"><label for="secret">憑證 PIN</label><input id="secret" type="password" inputmode="numeric" placeholder="憑證 PIN 碼" required></div>`}
        <button class="btn p block" type="submit">下一步：第二因子驗證</button>
      </form>
      ${S.config.demoMode && S.config.demoStaff.length ? h`
        <div class="card demo">
          <h3>示範員工（點選帶入；密碼／PIN 可任意輸入）</h3>
          <div class="tbl-wrap"><table>
            ${S.config.demoStaff.map((e) => { const [t, c] = demoTag(e); return h`
              <tr class="click" data-act="fill" data-v="${e.empId}" tabindex="0">
                <td class="num">${e.empId}</td><td class="nowrap">${e.name}</td><td>${e.unit}</td>
                <td class="right"><span class="tag ${c}">${t}</span></td></tr>`; })}
          </table></div>
        </div>` : ""}`;
  } else if (L.step === "otp") {
    panel = h`
      <h2>第二因子驗證</h2>
      ${L.error ? h`<div class="alert bad">${L.error}</div>` : ""}
      <p class="muted">${L.method === "ad" ? "行動 OTP 已推播至您登記的行動裝置，請於 30 秒內輸入 6 位數驗證碼。" : "請以 IC 卡簽署挑戰碼，輸入產生的 6 位數驗證碼。"}</p>
      <form id="f-otp" class="stack" autocomplete="off">
        <div class="fld"><label for="otp">驗證碼</label>
          <input id="otp" class="otp-input num" inputmode="numeric" maxlength="6" pattern="\\d{6}" autocomplete="one-time-code" required></div>
        ${S.config.demoMode ? h`<div class="alert info row"><span>示範模式：模擬推播的 OTP 為 <b class="num" id="demo-otp">${L.demoOtp || "……"}</b></span><span class="spacer"></span>
          <button type="button" class="btn s sm" data-act="fill-otp">帶入</button></div>` : ""}
        <div class="row"><button type="button" class="btn s" data-act="restart">返回</button><span class="spacer"></span>
          <button class="btn p" type="submit">驗證並向 PAM 取得權限</button></div>
      </form>`;
  } else {
    const { pam, decision } = L;
    const prefix = S.config.groupPrefix + "-";
    panel = h`
      <h2>PAM 權限同步</h2>
      ${decision.ok
        ? h`<div class="alert ok"><b>PAM 授權通過</b>對應角色：${S.config.roles[decision.role]}</div>`
        : h`<div class="alert bad"><b>拒絕登入</b>${decision.message}</div>`}
      ${pam ? h`<dl class="kv card">
        <dt>員工代號</dt><dd class="num">${pam.empId}</dd>
        <dt>姓名</dt><dd>${pam.name}</dd>
        <dt>單位／職稱</dt><dd>${pam.unit}　${pam.title}</dd>
        <dt>在職狀態</dt><dd><span class="tag ${pam.status === "ACTIVE" ? "ok" : "bad"}">${pam.statusLabel}</span></dd>
        <dt>PAM 群組</dt><dd><div class="groups">${pam.groups.length ? pam.groups.map((g) => h`<span class="tag ${g.startsWith(prefix) ? (decision.ok ? "ok" : "bad") : "mut"} mono">${g}</span>`) : h`<span class="muted">（無）</span>`}</div></dd>
        ${decision.ok ? h`<dt>可執行權限</dt><dd><div class="groups">${decision.entitlements.map((e) => h`<span class="tag mono">${e}</span>`)}</div></dd>` : ""}
      </dl>` : ""}
      <div class="stack">
      ${decision.ok && decision.jitRequired ? h`
        <div class="alert warn"><b>特權角色需 JIT 臨時授權</b>時效最長 2 小時，全程錄影；不可鑄造、移轉或核准。</div>
        <form id="f-jit">
          <div class="fld"><label for="jit-reason">特權使用事由</label><textarea id="jit-reason" maxlength="200" required placeholder="例：變更單 CHG-0000 Appliance 設定檢視"></textarea></div>
          <div class="fld"><label for="jit-min">時效</label><select id="jit-min"><option value="30">30 分鐘</option><option value="60" selected>60 分鐘</option><option value="120">120 分鐘</option></select></div>
          <div class="row"><button type="button" class="btn s" data-act="restart">返回登入</button><span class="spacer"></span><button class="btn p" type="submit">申請 JIT 並進入</button></div>
        </form>` : decision.ok ? "" : h`<button class="btn s" data-act="restart">返回登入</button>`}
      </div>`;
  }
  return h`
  <div class="login">
    <aside class="side">
      <div class="brand"><img src="/logo.svg" alt=""><div><div class="n1">示範銀行</div><div class="n2">DEMO BANK</div></div></div>
      <div><h1>新臺幣存款代幣（TWD-TD）<br>行內作業系統</h1><p>行員登入 × PAM 權限管理 × Besu + Canton 多鏈</p></div>
      <ol class="flow">${FLOW.map(([t, d], i) => h`<li class="${i === idx || (i === 3 && idx === 2 && L.decision?.ok) ? "on" : ""}"><span class="no">${i + 1}</span><div><b>${t}</b><span>${d}</span></div></li>`)}</ol>
      <div class="proto">示範原型：虛構銀行與人員，資料不連線任何真實系統。</div>
    </aside>
    <main class="main"><div class="panel">
      <div class="stepper" aria-hidden="true">${[0, 1, 2, 3].map((i) => h`<div class="${i <= idx ? "on" : ""}"></div>`)}</div>
      <div class="card">${panel}</div>
    </div></main>
  </div>`;
}

async function doLogin(e) {
  e.preventDefault();
  const L = S.login;
  L.emp = $("#emp").value.trim();
  L.error = L.notice = null;
  try {
    const r = await api("/api/auth/login", { method: "POST", body: { method: L.method, empId: L.emp, secret: $("#secret").value } });
    L.ticket = r.ticket;
    L.step = "otp";
    L.demoOtp = null;
    render();
    if (S.config.demoMode) {
      const o = await api("/api/demo/otp", { method: "POST", body: { ticket: L.ticket } });
      L.demoOtp = o.code;
      const el = $("#demo-otp");
      if (el) el.textContent = o.code;
    }
    $("#otp")?.focus();
  } catch (err) {
    L.error = err.message;
    render();
  }
}

async function doOtp(e) {
  e.preventDefault();
  const L = S.login;
  L.error = null;
  try {
    const r = await api("/api/auth/otp", { method: "POST", body: { ticket: L.ticket, code: $("#otp").value.trim() } });
    L.pam = r.pam;
    L.decision = r.decision;
    L.ticket = r.ticket;
    L.step = "pam";
    if (r.session) {
      render();
      setTimeout(() => enter(r.session), 900);
      return;
    }
    render();
  } catch (err) {
    L.error = err.message;
    if (err.data?.error === "TICKET_EXPIRED" || /重新登入/.test(err.message)) L.step = "id";
    render();
  }
}

async function doJit(e) {
  e.preventDefault();
  try {
    const r = await api("/api/auth/jit", { method: "POST", body: { ticket: S.login.ticket, reason: $("#jit-reason").value, minutes: Number($("#jit-min").value) } });
    enter(r.session);
  } catch (err) {
    toast(err.message);
  }
}

function enter(session) {
  S.session = session;
  S.tab = defaultTab();
  S.login = { step: "id", method: "ad" };
  render();
  load();
}

function defaultTab() {
  const e = S.session.entitlements;
  if (e.includes("SYSTEM_VIEW")) return "system";
  if (e.includes("APPROVE")) return "approvals";
  if (e.includes("REQUEST_MINT")) return "ops";
  if (e.includes("AUDIT_READ")) return "audit";
  return "overview";
}

// --------------------------------------------------------------------------
// shell
function tabs() {
  const e = S.session.entitlements;
  const t = [];
  if (e.includes("CUSTODY_VIEW")) t.push(["overview", "總覽"], ["wallets", "託管錢包"]);
  if (e.includes("REQUEST_MINT")) t.push(["ops", "申請作業"]);
  if (e.includes("APPROVE")) t.push(["approvals", "待覆核"]);
  if (e.includes("AUDIT_READ")) t.push(["audit", "稽核軌跡"]);
  if (e.includes("SECURITY_VIEW")) t.push(["security", "資安監控"]);
  if (e.includes("SCENARIO_VIEW")) t.push(["scenarios", "應用案例"]);
  if (e.includes("SYSTEM_VIEW")) t.push(["system", "系統設定"]);
  return t;
}

function sessionLeft() {
  const s = S.session;
  if (s.expiresAt) return "JIT 剩 " + Math.max(0, Math.round((s.expiresAt - Date.now()) / 60000)) + " 分";
  return "閒置 " + Math.round(s.idleTimeoutMs / 60000) + " 分登出";
}

function viewShell() {
  const s = S.session;
  const [rt, rc] = ROLE_TAG[s.role];
  const ov = S.overview;
  const pending = ov?.pendingCount ?? 0;
  let body = "";
  switch (S.tab) {
    case "overview": body = viewOverview(); break;
    case "wallets": body = viewWallets(); break;
    case "ops": body = viewOps(); break;
    case "approvals": body = viewApprovals(); break;
    case "audit": body = viewAudit(); break;
    case "system": body = viewSystem(); break;
    case "security": body = viewSecurity(); break;
    case "scenarios": body = viewScenarios(); break;
  }
  return h`
  <header class="top">
    <div class="bar">
      <img src="/logo.svg" alt="示範銀行" width="34" height="34">
      <div class="sys">TWD-TD 行內作業平台<small>示範銀行 Demo Bank · 存款代幣化</small></div>
      <span class="spacer"></span>
      ${ov ? h`<span class="tag ${ov.reconciliation.ok ? "ok" : "bad"}" title="Besu + Canton 流通量 = 存款負債">${ov.reconciliation.ok ? "✓ 對帳一致" : "✗ 對帳不符"}</span>` : ""}
      <div class="user"><div class="who"><b>${s.name}</b><small class="muted">${s.unit} · ${sessionLeft()}</small></div>
        <span class="tag ${rc}">${rt}</span>
        <button class="btn s sm" data-act="logout">登出</button></div>
    </div>
    <nav class="tabs" aria-label="功能">${tabs().map(([k, l]) => h`<button class="${S.tab === k ? "on" : ""}" data-act="tab" data-v="${k}">${l}${k === "approvals" && pending ? h`<span class="badge">${pending}</span>` : ""}</button>`)}</nav>
  </header>
  ${ov?.intakePaused ? h`<div class="banner bad">⚠ 已暫停受理：${ov.pauseReason}</div>` : ""}
  ${s.expiresAt ? h`<div class="banner warn">JIT 特權工作階段（全程錄影）：${s.jitReason}；${sessionLeft()}</div>` : ""}
  <main class="page">${body}</main>
  ${S.drawer ? viewDrawer() : ""}`;
}

// --------------------------------------------------------------------------
// overview & wallets
function viewOverview() {
  const ov = S.overview;
  if (!ov) return h`<p class="muted">載入中…</p>`;
  const r = ov.reconciliation;
  return h`
  <div class="grid g4">
    <div class="card kpi"><div class="lbl">代幣化存款負債（核心系統）</div><div class="val num">${twdShort(r.liability)}</div><div class="sub">準備帳戶可圈存 ${twdShort(ov.core.reserve)}</div></div>
    <div class="card kpi"><div class="lbl">${chainTag("BESU")} 流通量</div><div class="val num">${twdShort(r.supply.BESU)}</div><div class="sub">${ov.chains.find((c) => c.chain === "BESU")?.network}</div></div>
    <div class="card kpi"><div class="lbl">${chainTag("CANTON")} 流通量</div><div class="val num">${twdShort(r.supply.CANTON)}</div><div class="sub">${ov.chains.find((c) => c.chain === "CANTON")?.network}</div></div>
    <div class="card kpi ${r.ok ? "ok" : "bad"}"><div class="lbl">全域不變量</div><div class="val">${r.ok ? "✓ 一致" : "✗ 不符"}</div><div class="sub">Besu + Canton = 存款負債${r.ok ? "" : `（差額 ${twd(r.diff)}）`}</div></div>
  </div>
  <div class="card"><div class="row"><h3>執行鏈狀態</h3><span class="spacer"></span><span class="muted small">Chain Router 依 CSI 的 chain 欄位分流</span></div>
    <div class="tbl-wrap"><table class="resp"><thead><tr><th>鏈</th><th>模式</th><th>網路</th><th>高度</th><th>狀態</th></tr></thead><tbody>
    ${ov.chains.map((c) => h`<tr><td data-l="鏈">${chainTag(c.chain)}</td><td data-l="模式">${c.mode === "sim" ? "模擬" : "實鏈"}</td><td data-l="網路">${c.network}</td><td data-l="高度" class="num">${c.height}</td><td data-l="狀態"><span class="tag ${c.healthy ? "ok" : "bad"}">${c.healthy ? "正常" : "異常"}</span></td></tr>`)}
    </tbody></table></div></div>
  <div class="card"><div class="row"><h3>近期作業</h3><span class="spacer"></span><span class="muted small">待覆核 ${ov.pendingCount} 筆</span></div>${requestTable(ov.recent)}</div>`;
}

function requestTable(list, opts = {}) {
  if (!list.length) return h`<p class="muted">目前沒有資料。</p>`;
  return h`<div class="tbl-wrap"><table class="resp"><thead><tr><th>編號</th><th>作業</th><th>鏈</th><th>路徑</th><th class="right">金額</th><th>狀態</th><th>經辦／覆核</th>${opts.cancel ? h`<th></th>` : ""}</tr></thead><tbody>
  ${list.map((r) => h`<tr class="click" data-act="open" data-v="${r.id}" tabindex="0">
    <td data-l="編號" class="num nowrap">${r.id}</td><td data-l="作業">${TYPE_LABEL[r.type]}</td><td data-l="鏈">${chainTag(r.chain)}</td>
    <td data-l="路徑">${routeText(r)}</td><td data-l="金額" class="num right nowrap">${twd(r.amount)}</td><td data-l="狀態">${statusTag(r.status)}</td>
    <td data-l="經辦／覆核" class="small">${r.makerName}${r.checkerName ? " ／ " + r.checkerName : ""}</td>
    ${opts.cancel ? h`<td>${r.status === "PENDING_APPROVAL" && r.makerEmp === S.session.empId ? h`<button class="btn s sm" data-act="cancel" data-v="${r.id}">撤回</button>` : ""}</td>` : ""}
  </tr>`)}</tbody></table></div>`;
}

const walletName = (id) => S.overview?.wallets.find((w) => w.id === id)?.name || id || "";
const routeText = (r) => (r.fromWallet && r.toWallet ? `${walletName(r.fromWallet)} → ${walletName(r.toWallet)}` : walletName(r.toWallet || r.fromWallet));

function viewWallets() {
  const ov = S.overview;
  if (!ov) return h`<p class="muted">載入中…</p>`;
  return h`<div class="alert info">託管錢包同時在兩條鏈持有同一張存款代幣（雙重發行）；跨鏈不互轉，總量由全域不變量控管。</div>
  <div class="wallets">${ov.wallets.map((w) => h`
    <div class="card wallet ${w.whitelisted ? "" : "off"}">
      <h3>${w.name}<span class="tag ${w.kind === "HQ" ? "" : "mut"}">${w.kind === "HQ" ? "總行" : "分行"}</span></h3>
      <div class="bal"><span>${chainTag("BESU")}</span><b class="num">${twd(w.balances.BESU)}</b></div>
      <div class="bal"><span>${chainTag("CANTON")}</span><b class="num">${twd(w.balances.CANTON)}</b></div>
      <div class="bal"><span class="muted">合計</span><b class="num">${twd(w.balances.BESU + w.balances.CANTON)}</b></div>
      <div class="row small mt">
        <span class="tag ${w.whitelisted ? "ok" : "warn"}">${w.whitelisted ? "白名單" : "未列白名單"}</span>
        ${w.pendingOut ? h`<span class="tag warn">待覆核轉出 ${twdShort(w.pendingOut)}</span>` : ""}
        ${w.note ? h`<span class="muted">${w.note}</span>` : ""}
      </div>
      <details class="small mt"><summary class="muted">鏈上識別</summary>
        <div>Besu：<code>${w.besuAddress}</code></div><div>Canton：<code>${w.cantonParty}</code></div></details>
    </div>`)}</div>`;
}

// --------------------------------------------------------------------------
// maker
const FORM_RULES = {
  MINT: { from: false, to: (w) => w.kind === "HQ", hint: "鑄造入總行託管錢包；核心系統同步圈存存款。" },
  ALLOCATE: { from: (w) => w.kind === "HQ", to: (w) => w.kind === "BRANCH", hint: "總行託管錢包撥補分行（清算時段外亦可即時結算）。" },
  TRANSFER: { from: (w) => w.kind === "BRANCH", to: () => true, hint: "分行間或分行回存總行；收款方須在白名單。" },
  REDEEM: { from: () => true, to: false, hint: "銷毀代幣並由核心系統入帳，存款負債同步減少。" },
};

function viewOps() {
  const ov = S.overview;
  if (!ov) return h`<p class="muted">載入中…</p>`;
  const f = S.form;
  const rule = FORM_RULES[f.type];
  const opt = (pred, sel) => ov.wallets.filter(pred).map((w) => h`<option value="${w.id}" ${w.id === sel ? "selected" : ""}>${w.name}${w.whitelisted ? "" : "（未列白名單）"}</option>`);
  const checks = S.checks;
  const allOk = checks && checks.every((c) => c.ok);
  const mine = S.requests.filter((r) => r.makerEmp === S.session.empId);
  return h`
  <div class="ops">
    <div class="card">
      <h2>提出申請</h2>
      <form id="f-req" autocomplete="off">
        <div class="fld"><label>作業類型</label><div class="seg">${Object.entries(TYPE_LABEL).map(([k, l]) => h`<button type="button" class="${f.type === k ? "on" : ""}" data-act="ftype" data-v="${k}">${l}</button>`)}</div></div>
        <div class="fld"><label>執行鏈（CSI chain 欄位）</label><div class="seg">${["CANTON", "BESU"].map((c) => h`<button type="button" class="${f.chain === c ? "on" : ""}" data-act="fchain" data-v="${c}">${c === "BESU" ? "Besu（EVM）" : "Canton（Daml）"}</button>`)}</div></div>
        <div class="grid g2">
          ${rule.from ? h`<div class="fld"><label for="from">轉出錢包</label><select id="from" data-f="fromWallet"><option value="">請選擇</option>${opt(rule.from, f.fromWallet)}</select></div>` : ""}
          ${rule.to ? h`<div class="fld"><label for="to">收款錢包</label><select id="to" data-f="toWallet"><option value="">請選擇</option>${opt(rule.to, f.toWallet)}</select></div>` : ""}
        </div>
        <div class="fld"><label for="amount">金額（新臺幣元，單筆上限 ${twd(ov.limits.perRequest[f.type])}）</label>
          <input id="amount" data-f="amount" class="num" inputmode="numeric" placeholder="例：50000000" value="${f.amount}"></div>
        <div class="fld"><label for="memo">用途說明</label><input id="memo" data-f="memo" maxlength="200" placeholder="例：東區分行跨夜備付" value="${f.memo}"></div>
        <p class="muted small">${rule.hint}</p>
        <button class="btn p block" type="submit" ${allOk && !S.busy ? "" : "disabled"}>送出申請（待覆核主管核准）</button>
      </form>
    </div>
    <div class="card">
      <h3>即時預檢</h3>
      ${checks ? h`<ul class="checks">${checks.map((c) => h`<li class="${c.ok ? "ok" : "bad"}"><span class="ic">${c.ok ? "✓" : "✗"}</span><div>${c.label}${c.detail ? h`<small>${c.detail}</small>` : ""}</div></li>`)}</ul>`
        : h`<p class="muted">填寫金額後即顯示額度、餘額、白名單與職能分離檢核結果。</p>`}
    </div>
  </div>
  <div class="card"><h3>我的申請</h3>${requestTable(mine, { cancel: true })}</div>`;
}

let precheckTimer;
function schedulePrecheck() {
  clearTimeout(precheckTimer);
  precheckTimer = setTimeout(async () => {
    const f = S.form;
    if (!f.amount) { S.checks = null; render(); return; }
    try {
      const r = await api("/api/requests/precheck", { method: "POST", body: formBody() });
      S.checks = r.checks;
    } catch (err) {
      S.checks = [{ id: "err", label: err.message, ok: false }];
    }
    renderKeepFocus();
  }, 250);
}

function formBody() {
  const f = S.form;
  const rule = FORM_RULES[f.type];
  return {
    type: f.type, chain: f.chain, amount: Number(String(f.amount).replace(/[,\s]/g, "")), memo: f.memo,
    fromWallet: rule.from ? f.fromWallet || undefined : undefined,
    toWallet: rule.to ? f.toWallet || undefined : undefined,
  };
}

async function submitRequest(e) {
  e.preventDefault();
  S.busy = true;
  try {
    const r = await api("/api/requests", { method: "POST", body: formBody() });
    toast(`已送出 ${r.request.id}，待覆核主管核准`);
    S.form = { ...S.form, amount: "", memo: "" };
    S.checks = null;
  } catch (err) {
    if (err.data?.details?.checks) S.checks = err.data.details.checks;
    toast(err.message);
  }
  S.busy = false;
  await load();
}

// --------------------------------------------------------------------------
// checker
function viewApprovals() {
  const pending = S.requests.filter((r) => r.status === "PENDING_APPROVAL");
  const done = S.requests.filter((r) => r.checkerEmp === S.session.empId).slice(0, 10);
  const sel = pending.find((r) => r.id === S.selected) || pending[0];
  if (sel) S.selected = sel.id;
  return h`
  <div class="ops">
    <div class="card"><h2>待覆核（${pending.length}）</h2>
      ${pending.length ? h`<div class="queue">${pending.map((r) => h`
        <button class="qitem ${sel && r.id === sel.id ? "on" : ""}" data-act="select" data-v="${r.id}">
          <div class="row"><b>${TYPE_LABEL[r.type]}</b>${chainTag(r.chain)}<span class="spacer"></span><span class="muted small num">${r.id}</span></div>
          <div class="amt num">${twd(r.amount)}</div>
          <div class="small muted">${routeText(r)} · 經辦 ${r.makerName} · ${tpe(r.createdAt)}</div>
        </button>`)}</div>` : h`<p class="muted">目前沒有待覆核申請。</p>`}
    </div>
    <div class="card">
      ${sel ? h`
        <h3>覆核 ${sel.id}</h3>
        <dl class="kv"><dt>作業</dt><dd>${TYPE_LABEL[sel.type]} ${chainTag(sel.chain)}</dd><dt>路徑</dt><dd>${routeText(sel)}</dd>
          <dt>金額</dt><dd class="num"><b>${twd(sel.amount)}</b></dd><dt>用途</dt><dd>${sel.memo || "—"}</dd><dt>經辦</dt><dd>${sel.makerName}（${sel.makerEmp}）</dd></dl>
        <h3 class="mt">申請時預檢</h3>
        <ul class="checks">${sel.checks.map((c) => h`<li class="${c.ok ? "ok" : "bad"}"><span class="ic">${c.ok ? "✓" : "✗"}</span><div>${c.label}${c.detail ? h`<small>${c.detail}</small>` : ""}</div></li>`)}</ul>
        ${sel.makerEmp === S.session.empId ? h`<div class="alert warn mt">職能分離：不可核准本人申請。</div>` : h`
        <form id="f-approve" class="mt" autocomplete="off">
          <div class="fld"><label for="step-otp">第二因子（核准前再次驗證 OTP）</label>
            <input id="step-otp" class="otp-input num" inputmode="numeric" maxlength="6" autocomplete="one-time-code"></div>
          ${S.config.demoMode ? h`<p class="small muted">示範模式：<button type="button" class="btn s sm" data-act="demo-step">取得示範 OTP</button></p>` : ""}
          <div class="row"><button type="button" class="btn bad" data-act="reject" data-v="${sel.id}">退回</button><span class="spacer"></span>
            <button class="btn ok" type="submit" ${S.busy ? "disabled" : ""}>核准並送鏈結算</button></div>
        </form>`}` : h`<p class="muted">選擇左側申請以覆核。</p>`}
    </div>
  </div>
  <div class="card"><h3>我近期的覆核紀錄</h3>${requestTable(done)}</div>`;
}

async function approve(e) {
  e.preventDefault();
  const otp = $("#step-otp").value.trim();
  S.busy = true;
  render();
  try {
    const r = await api(`/api/requests/${encodeURIComponent(S.selected)}/approve`, { method: "POST", body: { otp } });
    const req = r.request;
    toast(req.status === "SETTLED" ? `${req.id} 已核准並完成鏈上結算` : `${req.id}：${STATUS[req.status]?.[0]}${req.error ? "（" + req.error + "）" : ""}`);
    S.drawer = req.id;
  } catch (err) {
    toast(err.message);
  }
  S.busy = false;
  await load();
}

async function reject(id) {
  const reason = window.prompt("請輸入退回原因");
  if (reason === null) return;
  try {
    await api(`/api/requests/${encodeURIComponent(id)}/reject`, { method: "POST", body: { reason } });
    toast(`${id} 已退回`);
  } catch (err) {
    toast(err.message);
  }
  await load();
}

// --------------------------------------------------------------------------
// audit
function viewAudit() {
  const A = S.audit;
  const f = A.filter;
  return h`
  <div class="card">
    <div class="row"><h2>稽核軌跡</h2><span class="spacer"></span>
      <button class="btn s" data-act="verify">驗證雜湊鏈</button>
      <button class="btn p" data-act="export">匯出 CSV</button></div>
    <p class="muted small">每筆紀錄含人員、角色、日期時間、金額、結果、帳本交易編號，以及資料異動的變更前／變更後內容，以 SHA-256 前後串接；登入、檢視、被拒、匯出皆留證。</p>
    ${A.verify ? h`<div class="alert ${A.verify.ok ? "ok" : "bad"}">${A.verify.ok ? `雜湊鏈完整：已驗證 ${A.verify.checked} 筆，最新雜湊 ${short(A.verify.head, 12)}` : `雜湊鏈於第 ${A.verify.brokenAt} 筆斷裂，可能遭竄改`}</div>` : ""}
    <form id="f-audit" class="filters">
      <div class="fld"><label for="a-action">動作</label><select id="a-action"><option value="">全部</option>${Object.entries(ACTION).map(([k, l]) => h`<option value="${k}" ${f.action === k ? "selected" : ""}>${l}</option>`)}</select></div>
      <div class="fld"><label for="a-result">結果</label><select id="a-result"><option value="">全部</option>${Object.entries(RESULT).map(([k, [l]]) => h`<option value="${k}" ${f.result === k ? "selected" : ""}>${l}</option>`)}</select></div>
      <div class="fld"><label for="a-actor">員工代號</label><input id="a-actor" class="num" maxlength="10" value="${f.actor || ""}"></div>
      <div class="fld"><label for="a-q">關鍵字</label><input id="a-q" maxlength="100" value="${f.q || ""}" placeholder="編號、交易編號…"></div>
      <div class="fld"><button class="btn s block" type="submit">篩選</button></div>
    </form>
  </div>
  <div class="card">
    <div class="row"><h3>紀錄（顯示最新 ${Math.min(A.limit, A.entries.length)} / 共 ${A.total} 筆）</h3></div>
    <div class="tbl-wrap"><table class="resp"><thead><tr><th>#</th><th>時間</th><th>人員</th><th>動作</th><th>結果</th><th>對象／金額</th><th>說明</th><th>變更前 → 變更後</th><th>帳本交易</th><th>雜湊</th></tr></thead><tbody>
    ${A.entries.slice(0, A.limit).map((e) => h`<tr>
      <td data-l="#" class="num">${e.seq}</td><td data-l="時間" class="nowrap small">${tpe(e.ts)}</td>
      <td data-l="人員" class="small">${e.actorName || ""}<div class="muted num">${e.actor}</div></td>
      <td data-l="動作">${ACTION[e.action] || e.action}</td><td data-l="結果"><span class="tag ${RESULT[e.result]?.[1]}">${RESULT[e.result]?.[0] || e.result}</span></td>
      <td data-l="對象／金額" class="small">${e.target || ""}${e.amount ? h`<div class="num">${twd(e.amount)}</div>` : ""}${e.chain ? chainTag(e.chain) : ""}</td>
      <td data-l="說明" class="small">${e.detail || ""}</td>
      <td data-l="變更前 → 變更後" class="small">${changeList(e)}</td>
      <td data-l="帳本交易"><code>${short(e.chainRef, 8)}</code></td><td data-l="雜湊"><code title="${e.hash}">${short(e.hash, 6)}</code></td></tr>`)}
    </tbody></table></div>
    ${A.entries.length > A.limit ? h`<button class="btn s block mt" data-act="more">顯示更多</button>` : ""}
  </div>`;
}

function auditQuery() {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(S.audit.filter)) if (v) p.set(k, v);
  return p.toString();
}

async function loadAudit() {
  const r = await api("/api/audit?" + auditQuery());
  S.audit.entries = r.entries;
  S.audit.total = r.total;
}

// --------------------------------------------------------------------------
// system (JIT admin)
function viewSystem() {
  const s = S.system;
  if (!s) return h`<p class="muted">載入中…</p>`;
  return h`
  <div class="alert warn"><b>特權模式</b>此角色僅能檢視設定與系統狀態，不可鑄造、移轉或核准；所有操作寫入稽核軌跡。</div>
  <div class="grid g2">
    <div class="card"><h3>執行鏈 Adapter</h3><dl class="kv">${s.chains.map((c) => h`<dt>${c.chain}</dt><dd>${c.mode === "sim" ? "模擬" : "實鏈"} · ${c.network} · 高度 <span class="num">${c.height}</span></dd>`)}</dl></div>
    <div class="card"><h3>身分與權限</h3><dl class="kv"><dt>PAM Provider</dt><dd>${s.pam.provider}</dd><dt>群組前綴</dt><dd class="mono">${s.pam.groupPrefix}</dd>
      <dt>閒置登出</dt><dd>${s.session.idleTimeoutMin} 分鐘</dd><dt>JIT 上限</dt><dd>${s.session.maxJitMin} 分鐘</dd></dl></div>
    <div class="card"><h3>簽章金鑰</h3><dl class="kv"><dt>類型</dt><dd>${s.signer.kind}</dd><dt>地址</dt><dd><code>${s.signer.address}</code></dd></dl>
      ${s.signer.kind === "local-dev-key" ? h`<div class="alert warn small mt">開發用記憶體金鑰；正式環境須改接 HSM／Cloud KMS（secp256k1）。</div>` : ""}</div>
    <div class="card"><h3>稽核與額度</h3><dl class="kv"><dt>稽核筆數</dt><dd class="num">${s.audit.entries}</dd><dt>最新雜湊</dt><dd><code>${short(s.audit.head, 12)}</code></dd>
      ${Object.entries(s.limits.perRequest).map(([k, v]) => h`<dt>${TYPE_LABEL[k]}上限</dt><dd class="num">${twd(v)}</dd>`)}<dt>每鏈流通上限</dt><dd class="num">${twd(s.limits.supplyCapPerChain)}</dd></dl></div>
  </div>
  ${S.batch ? viewBatch() : ""}
  <div class="card"><h3>託管錢包設定</h3><div class="tbl-wrap"><table class="resp"><thead><tr><th>ID</th><th>名稱</th><th>白名單</th><th>Besu 地址</th><th>Canton Party</th></tr></thead><tbody>
    ${s.wallets.map((w) => h`<tr><td data-l="ID" class="mono">${w.id}</td><td data-l="名稱">${w.name}</td><td data-l="白名單">${w.whitelisted ? "是" : "否"}</td><td data-l="Besu"><code>${short(w.besuAddress, 8)}</code></td><td data-l="Canton"><code>${short(w.cantonParty, 12)}</code></td></tr>`)}
  </tbody></table></div></div>`;
}

const RUN = { SUCCESS: ["成功", "ok"], FAILED: ["失敗", "bad"], RUNNING: ["執行中", "warn"], SKIPPED: ["略過", "mut"] };
function viewBatch() {
  const b = S.batch;
  const canRun = S.session.entitlements.includes("BATCH_RUN");
  return h`<div class="card"><div class="row"><h3>批次作業</h3><span class="spacer"></span><span class="small muted">排程：${b.scheduler === "internal" ? "系統內建" : "外部排程系統"}・${b.timeZone}</span></div>
    <div class="tbl-wrap"><table class="resp"><thead><tr><th>作業</th><th>排程</th><th>最近執行</th><th>結果</th>${canRun ? h`<th></th>` : ""}</tr></thead><tbody>
    ${b.jobs.map((j) => h`<tr><td data-l="作業">${j.label}<div class="muted mono small">${j.name}</div></td><td data-l="排程" class="num">每日 ${j.at}</td>
      <td data-l="最近執行" class="small">${j.lastRun ? h`${tpe(j.lastRun.endedAt || j.lastRun.startedAt)}<div class="muted">${j.lastRun.businessDate}・${j.lastRun.trigger}・第 ${j.lastRun.attempts} 次</div>` : h`<span class="muted">尚未執行</span>`}</td>
      <td data-l="結果" class="small">${j.lastRun ? h`<span class="tag ${RUN[j.lastRun.status][1]}">${RUN[j.lastRun.status][0]}</span> ${j.lastRun.summary || j.lastRun.error || ""}` : ""}</td>
      ${canRun ? h`<td><button class="btn s" data-act="batch-run" data-v="${j.name}">立即執行</button></td>` : ""}</tr>`)}
    </tbody></table></div></div>`;
}

// --------------------------------------------------------------------------
// security operations dashboard (audit: read-only; admin JIT: + kill switch)
const SEV = { P1: ["P1 緊急", "bad"], P2: ["P2 高", "bad"], P3: ["P3 中", "warn"], P4: ["P4 低", "mut"] };
const LEVEL = { 正常: "ok", 注意: "warn", 警戒: "bad", 危急: "bad" };
const srcTag = (live) => (live ? h`<span class="tag ok" title="本系統即時資料">即時</span>` : h`<span class="tag mut" title="示範用模擬資料；正式環境由 Prometheus／SIEM 提供">模擬</span>`);
const hhmm = (iso) => new Date(iso).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, hour: "2-digit", minute: "2-digit" });
const n0 = (v) => Number(v || 0).toLocaleString("en-US");

/** Single-series area sparkline; optional dashed baseline (second series, legend shown by caller). */
function spark(series, { h: H = 64, baseline, cls = "s1" } = {}) {
  const W = 300;
  const vals = series.v;
  const all = baseline ? vals.concat(baseline.v) : vals;
  const max = Math.max(1, ...all);
  const x = (i) => (i / (vals.length - 1)) * W;
  const y = (v) => H - 4 - (v / max) * (H - 10);
  const line = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const area = line(vals) + `L${W},${H}L0,${H}Z`;
  const last = vals.length - 1;
  return h`<svg class="chart ${cls}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="近 2 小時趨勢，最新 ${vals[last]}">
    <line class="grid" x1="0" x2="${W}" y1="${H - 4}" y2="${H - 4}"></line>
    <path class="ar" d="${area}"></path>
    ${baseline ? h`<path class="bl" d="${line(baseline.v)}"></path>` : ""}
    <path class="ln" d="${line(vals)}"></path>
    <circle class="pt" cx="${x(last)}" cy="${y(vals[last])}" r="4"></circle>
    ${vals.map((v, i) => h`<rect class="hit" x="${x(i) - W / vals.length / 2}" y="0" width="${W / vals.length}" height="${H}"><title>${hhmm(series.t[i])}　${n0(v)}${baseline ? `（基準 ${n0(baseline.v[i])}）` : ""}</title></rect>`)}
  </svg>
  <div class="axis small muted"><span>${hhmm(series.t[0])}</span><span>${hhmm(series.t[last])}</span></div>`;
}

/** Horizontal meter (value vs max), SVG so it works under the strict CSP. */
function meter(value, max, cls = "") {
  const pct = Math.max(0, Math.min(1, max ? value / max : 0));
  return h`<svg class="meter ${cls}" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label="${Math.round(pct * 100)}%"><rect class="tr" x="0" y="0" width="100" height="8" rx="4"></rect><rect class="fl" x="0" y="0" width="${(pct * 100).toFixed(1)}" height="8" rx="4"></rect></svg>`;
}

function secHead(id, title, live, extra = "") {
  return h`<div class="row sec-h" id="${id}"><h3>${title}</h3>${srcTag(live)}<span class="spacer"></span>${extra}</div>`;
}

function viewSecurity() {
  const d = S.security;
  if (!d) return h`<p class="muted">載入中…</p>`;
  const isAdmin = S.session.entitlements.includes("KILL_SWITCH");
  const k = d.killSwitch;
  const net = d.network, sys = d.system, idn = d.identity, keys = d.keys, led = d.ledger, slo = d.slo;
  const loginFail = idn.firstFactorFail + idn.otpFail;
  const falcoBad = sys.falco.filter((f) => f.priority === "Critical" || f.priority === "Error").length;
  const vulnC = sys.trivy.images.reduce((a, i) => a + i.critical, 0), vulnH = sys.trivy.images.reduce((a, i) => a + i.high, 0);
  const certMin = Math.min(...sys.certs.map((c) => c.daysLeft));
  const budgetLeft = Math.max(0, slo.budgetSec - slo.usedSec);
  const openInc = d.incidents.filter((i) => i.status !== "已結案" && i.status !== "已恢復");
  const vel = led.velocity;

  return h`
  <div class="sec-top grid">
    <div class="card posture ${LEVEL[d.posture.level]}">
      <div class="lbl">整體資安態勢 ${srcTag(true)}</div>
      <div class="row"><div class="score num">${d.posture.score}</div><div><span class="tag ${LEVEL[d.posture.level]}">${d.posture.level === "正常" ? "✓" : "⚠"} ${d.posture.level}</span>
        <div class="small muted mt-xs">更新 ${tpe(d.generatedAt)}・每 15 秒自動更新</div></div></div>
      ${d.posture.reasons.length ? h`<ul class="reasons small">${d.posture.reasons.map((r) => h`<li>${r}</li>`)}</ul>` : h`<p class="small muted">無扣分項目</p>`}
    </div>
    <div class="card kill ${k.paused ? "on" : ""}">
      <div class="lbl">緊急暫停（Kill switch 第 1 級）${srcTag(true)}</div>
      <div class="val">${k.paused ? (k.manual ? "⛔ 已人工暫停" : "⛔ 系統自動暫停") : "● 正常受理"}</div>
      <div class="small muted">${k.paused ? h`${k.reason}<br>${k.by ?? ""}・${k.at ? tpe(k.at) : ""}` : "暫停後新申請與覆核一律拒絕，不再簽章、不再送鏈。"}</div>
      <div class="small muted mt-xs">第 2 級暫停 Relayer、第 3 級 Daml 凍結，依事件應變手冊由維運執行。</div>
      ${isAdmin ? h`<form id="f-kill" class="row mt" autocomplete="off">
          <input id="kill-reason" maxlength="200" placeholder="${k.paused ? "恢復原因（須對帳一致）" : "暫停原因，例如：疑似金鑰外洩"}" required>
          <button class="btn ${k.paused ? "ok" : "bad"} sm" type="submit" data-mode="${k.paused ? "resume" : "pause"}">${k.paused ? "恢復受理" : "啟動緊急暫停"}</button>
        </form>` : h`<div class="small muted mt">僅 JIT 系統管理員可操作；恢復前系統會重新對帳。</div>`}
    </div>
  </div>

  <div class="grid g4 mt">
    <div class="card kpi"><div class="lbl">未結資安事件</div><div class="val num">${openInc.length}</div><div class="sub">P1／P2：${openInc.filter((i) => i.sev === "P1" || i.sev === "P2").length} 件</div></div>
    <div class="card kpi"><div class="lbl">WAF 攔截（2 小時）</div><div class="val num">${n0(net.waf.blocked2h)}</div><div class="sub">24 小時 ${n0(net.waf.blocked24h)}</div></div>
    <div class="card kpi ${loginFail >= 10 ? "bad" : ""}"><div class="lbl">登入失敗（24 小時）</div><div class="val num">${loginFail}</div><div class="sub">職能分離違規 ${idn.sod}・越權 ${idn.accessDenied}</div></div>
    <div class="card kpi ${slo.usedSec > slo.budgetSec ? "bad" : "ok"}"><div class="lbl">錯誤預算剩餘（99.999%）</div><div class="val num">${budgetLeft.toFixed(1)} 秒</div><div class="sub">30 天預算 ${slo.budgetSec} 秒・已用 ${slo.usedSec} 秒</div></div>
  </div>

  <nav class="chips mt" aria-label="區段">
    ${[["sec-inc", "事件處理"], ["sec-net", "網路與邊界"], ["sec-sys", "工作負載"], ["sec-id", "身分與存取"], ["sec-key", "金鑰與簽章"], ["sec-led", "交易與帳本"], ["sec-slo", "SLO"]].map(([id, l]) => h`<a class="chip" href="#${id}">${l}</a>`)}
  </nav>

  <div class="card">
    ${secHead("sec-inc", "事件處理", true, h`<span class="small muted">稽核告警為即時；INC-SIM 為模擬 SOC 工單</span>`)}
    <ul class="evlist">${d.incidents.map((i) => h`<li><div class="row"><span class="tag ${SEV[i.sev][1]}">${SEV[i.sev][0]}</span><b>${i.title}</b><span class="spacer"></span><span class="tag ${i.status === "已結案" || i.status === "已恢復" ? "ok" : "warn"}">${i.status}</span></div>
      <div class="small muted"><span class="mono">${i.id}</span>・${i.source} ${srcTag(i.live)}・${tpe(i.opened)}${i.note ? `・${i.note}` : ""}</div></li>`)}</ul>
  </div>

  <div class="card">
    ${secHead("sec-net", "網路與邊界：WAF・DDoS・Ingress・東西向", false)}
    <div class="grid g2">
      <div><div class="lbl2">WAF 攔截次數（每 5 分鐘）</div>${spark(net.waf.series, { cls: "s-warn" })}
        <table class="mini mt"><tbody>${net.waf.topRules.map((r) => h`<tr><td class="mono">${r.id}</td><td>${r.name}</td><td class="right num">${n0(r.hits)}</td></tr>`)}</tbody></table></div>
      <div><div class="lbl2">Ingress 請求量（每 5 分鐘）<span class="legend"><i class="sw s1"></i>實際 <i class="sw bl"></i>基準</span></div>${spark(net.ingress.series, { baseline: net.ingress.baseline })}
        <dl class="kv mt"><dt>流量異常區段</dt><dd>${net.ingress.anomalies} 個（> 基準 1.8 倍）</dd><dt>DDoS</dt><dd><span class="tag ok">${net.waf.ddos.status}</span> 24h 緩解 ${net.waf.ddos.mitigated24h} 次・峰值 ${net.waf.ddos.peakGbps} Gbps</dd>
        <dt>地理封鎖／限流</dt><dd>${n0(net.ingress.geoBlocked)}／${n0(net.ingress.rateLimited)}</dd><dt>TLS 交握失敗</dt><dd>${n0(net.ingress.tlsHandshakeFail)}</dd></dl></div>
    </div>
    <div class="grid g2 mt">
      <div><div class="lbl2">東西向 NetworkPolicy 拒絕（2 小時 ${n0(net.eastWest.denies2h)} 次）</div>
        <ul class="evlist">${net.eastWest.topDenies.map((x) => h`<li><div class="row"><span class="mono small">${x.from} → ${x.to}</span><span class="spacer"></span><span class="tag ${x.count ? "warn" : "mut"}">${x.count} 次</span></div><div class="small muted">${x.port}・${x.note}</div></li>`)}</ul></div>
      <div><div class="lbl2">網路分區防火牆（24 小時）</div>
        <table class="mini"><thead><tr><th>分區</th><th class="right">允許</th><th class="right">拒絕</th></tr></thead><tbody>
        ${net.zones.map((z) => h`<tr><td><b>${z.zone}</b> ${z.name}</td><td class="right num">${n0(z.allow)}</td><td class="right num ${z.deny > 100 ? "t-warn" : ""}">${n0(z.deny)}</td></tr>`)}
        </tbody></table></div>
    </div>
  </div>

  <div class="card">
    ${secHead("sec-sys", "工作負載：節點・Pod・Falco・弱點・憑證", false)}
    <div class="tbl-wrap"><table class="mini"><thead><tr><th>站點</th><th>RKE2 節點</th><th class="right">Pod 執行／Pending／CrashLoop</th><th>CPU</th><th>記憶體</th></tr></thead><tbody>
    ${sys.sites.map((x) => h`<tr><td><b>${x.site}</b></td><td><span class="tag ${x.nodes.ready === x.nodes.total ? "ok" : "bad"}">${x.nodes.ready}/${x.nodes.total} Ready</span></td>
      <td class="right num">${x.pods.running}／${x.pods.pending}／<span class="${x.pods.crashLoop ? "t-warn" : ""}">${x.pods.crashLoop}</span></td>
      <td class="nowrap">${meter(x.cpu, 100)}<span class="small num">${x.cpu}%</span></td><td class="nowrap">${meter(x.mem, 100)}<span class="small num">${x.mem}%</span></td></tr>`)}
    </tbody></table></div>
    <div class="grid g2 mt">
      <div><div class="lbl2">Falco 執行期告警</div><ul class="evlist">
        ${sys.falco.map((f) => h`<li><span class="tag ${f.priority === "Critical" ? "bad" : f.priority === "Warning" ? "warn" : "mut"}">${f.priority}</span> <b>${f.rule}</b><div class="small muted">${tpe(f.ts)}・${f.pod}・${f.node}</div></li>`)}
      </ul></div>
      <div><div class="lbl2">映像檔弱點（Trivy）：Critical ${vulnC}・High ${vulnH}</div>
        <div class="tbl-wrap"><table class="mini"><thead><tr><th>映像檔</th><th class="right">Crit.</th><th class="right">High</th><th class="right">Med.</th></tr></thead><tbody>
        ${sys.trivy.images.map((i) => h`<tr><td class="mono small">${i.image}</td><td class="right num ${i.critical ? "t-bad" : ""}">${i.critical}</td><td class="right num ${i.high ? "t-warn" : ""}">${i.high}</td><td class="right num">${i.medium}</td></tr>`)}
        </tbody></table></div>
        <div class="lbl2 mt">憑證到期（最近 ${certMin} 天）</div>
        <table class="mini"><tbody>${sys.certs.map((c) => h`<tr><td>${c.name}</td><td class="right"><span class="tag ${c.daysLeft <= 14 ? "bad" : c.daysLeft <= 45 ? "warn" : "ok"}">${c.daysLeft} 天</span></td></tr>`)}</tbody></table></div>
    </div>
  </div>

  <div class="card">
    ${secHead("sec-id", "身分與存取：登入・PAM・JIT・職能分離（24 小時）", true)}
    <div class="grid g4">
      <div class="mstat"><div class="lbl">AD／IC 卡失敗</div><div class="num big">${idn.firstFactorFail}</div></div>
      <div class="mstat"><div class="lbl">OTP 失敗</div><div class="num big">${idn.otpFail}</div></div>
      <div class="mstat"><div class="lbl">PAM 拒絕（無群組／停用／查無）</div><div class="num big">${idn.pam.NO_GROUP}／${idn.pam.PAM_DISABLED}／${idn.pam.PAM_NOT_FOUND}</div></div>
      <div class="mstat ${idn.sod ? "bad" : ""}"><div class="lbl">職能分離違規</div><div class="num big">${idn.sod}</div></div>
    </div>
    <div class="grid g2 mt">
      <div><div class="lbl2">線上工作階段</div><dl class="kv">
        ${["maker", "checker", "audit", "admin"].map((r) => h`<dt>${ROLE_TAG[r][0]}</dt><dd class="num">${idn.sessions[r] ?? 0}</dd>`)}
        <dt>JIT 明細</dt><dd>${idn.jitActive.length ? idn.jitActive.map((j) => h`<div>${j.name}（${j.empId}）・${j.reason ?? ""}・剩 ${Math.max(0, Math.round((j.expiresAt - Date.now()) / 60000))} 分</div>`) : "無"}</dd>
        <dt>今日 JIT 次數</dt><dd class="num">${idn.jitStarted}</dd><dt>成功登入</dt><dd class="num">${idn.loginsOk}</dd></dl></div>
      <div><div class="lbl2">最近拒絕事件</div>${idn.recent.length ? h`<ul class="evlist">${idn.recent.map((e) => h`<li><span class="tag bad">${ACTION[e.action] || e.action}</span> <span class="mono">${e.actor}</span><div class="small muted">${tpe(e.ts)}・${e.detail || ""}${e.ip ? `・${e.ip}` : ""}</div></li>`)}</ul>` : h`<p class="muted small">無</p>`}</div>
    </div>
  </div>

  <div class="card">
    ${secHead("sec-key", "金鑰與簽章：HSM（PKCS#11）", false, h`<span class="small muted">本服務簽章金鑰：${keys.signer.kind}</span>`)}
    <div class="grid g2">
      <div><div class="lbl2">簽章次數（每 5 分鐘）</div>${spark(keys.series, { cls: "s2" })}
        <dl class="kv mt"><dt>管理金鑰使用（30 天）</dt><dd><span class="tag ${keys.adminKey.uses30d ? "bad" : "ok"}">${keys.adminKey.uses30d} 次</span></dd>
        <dt>最近一次</dt><dd>${tpe(keys.adminKey.lastUse)}・${keys.adminKey.lastTicket}</dd><dt>政策</dt><dd>${keys.adminKey.policy}</dd></dl></div>
      <div class="tbl-wrap"><table class="mini"><thead><tr><th>HSM</th><th>狀態</th><th class="right">簽章/分</th><th class="right">失敗 24h</th><th class="right">p99</th></tr></thead><tbody>
        ${keys.hsm.map((x) => h`<tr><td><b class="mono">${x.id}</b><div class="small muted">${x.site}・${x.role}</div></td><td><span class="tag ok">${x.status}</span></td><td class="right num">${x.signPerMin}</td><td class="right num ${x.errors24h ? "t-warn" : ""}">${x.errors24h}</td><td class="right num nowrap">${x.p99ms} ms</td></tr>`)}
      </tbody></table></div>
    </div>
  </div>

  <div class="card">
    ${secHead("sec-led", "交易行為・帳本與資料：不變量、鑄造／銷毀異常、稽核雜湊鏈", true)}
    <div class="grid g4">
      <div class="mstat ${led.reconciliation.ok ? "ok" : "bad"}"><div class="lbl">流通量 ＝ 存款負債</div><div class="big">${led.reconciliation.ok ? "✓ 一致" : "✗ 不符"}</div><div class="small muted">${twdShort(led.reconciliation.totalSupply)}${led.reconciliation.ok ? "" : `・差額 ${twd(led.reconciliation.diff)}`}</div></div>
      <div class="mstat ${led.auditChain.ok ? "ok" : "bad"}"><div class="lbl">稽核雜湊鏈</div><div class="big">${led.auditChain.ok ? "✓ 完整" : `✗ 第 ${led.auditChain.brokenAt} 筆斷裂`}</div><div class="small muted">${led.auditChain.checked} 筆・<code>${short(led.auditChain.head, 6)}</code></div></div>
      <div class="mstat"><div class="lbl">${vel.windowMinutes} 分鐘鑄造量／上限</div>${meter(vel.mint, vel.max, vel.mint > vel.max * 0.8 ? "warn" : "")}<div class="small num">${twdShort(vel.mint)}／${twdShort(vel.max)}</div></div>
      <div class="mstat"><div class="lbl">${vel.windowMinutes} 分鐘銷毀量／上限</div>${meter(vel.burn, vel.max, vel.burn > vel.max * 0.8 ? "warn" : "")}<div class="small num">${twdShort(vel.burn)}／${twdShort(vel.max)}</div></div>
    </div>
    <div class="grid g2 mt">
      <div><div class="lbl2">異常偵測規則</div><ul class="rules small">
        <li>速率：${vel.windowMinutes} 分鐘內鑄造或銷毀總額 ≤ ${twdShort(vel.max)}（申請與覆核時各檢查一次）</li>
        <li>重複參考：${led.anomalyRules.duplicateWindowMinutes} 分鐘內相同路徑、金額、用途即拒絕</li>
        <li>連續申請：同一經辦 ${led.anomalyRules.makerBurstWindowMinutes} 分鐘內 ≤ ${led.anomalyRules.makerBurstMax} 筆</li>
        <li>不變量不符：自動暫停受理並告警（P1）</li></ul>
        <div class="lbl2 mt">最近異常</div>${led.anomalies.length ? h`<ul class="evlist">${led.anomalies.map((a) => h`<li><span class="tag bad">${ACTION[a.action] || a.action}</span> ${a.chain ? chainTag(a.chain) : ""} <span class="mono">${a.actor}</span><div class="small muted">${tpe(a.ts)}・${a.detail || ""}</div></li>`)}</ul>` : h`<p class="muted small">24 小時內無異常</p>`}</div>
      <div><div class="lbl2">帳本 Adapter ${srcTag(true)}</div>
        <table class="mini"><tbody>${led.chains.map((c) => h`<tr><td>${chainTag(c.chain)} <span class="small">${c.network}</span></td><td class="num nowrap">高度 ${c.height}</td><td class="right"><span class="tag ${c.healthy ? "ok" : "bad"}">${c.healthy ? "正常" : "異常"}</span></td></tr>`)}</tbody></table>
        <div class="lbl2 mt">Canton 節點（雙站）${srcTag(false)}</div>
        <table class="mini"><tbody>${led.cantonNodes.map((c) => h`<tr><td>${c.node}<div class="small muted">${c.site}</div></td><td class="num nowrap">延遲 ${c.lagMs} ms</td><td class="right"><span class="tag ${c.status === "正常" ? "ok" : "mut"}">${c.status}</span></td></tr>`)}</tbody></table></div>
    </div>
  </div>

  <div class="card">
    ${secHead("sec-slo", `SLO：可用性 ${slo.target}%（${slo.windowDays} 天）`, false)}
    <div class="grid g4">
      <div class="mstat"><div class="lbl">${slo.windowDays} 天可用性</div><div class="num big">${slo.availability.toFixed(5)}%</div></div>
      <div class="mstat"><div class="lbl">錯誤預算 ${slo.budgetSec} 秒</div>${meter(slo.usedSec, slo.budgetSec, slo.usedSec > slo.budgetSec * 0.75 ? "warn" : "")}<div class="small num">已用 ${slo.usedSec} 秒・剩 ${budgetLeft.toFixed(1)} 秒</div></div>
      <div class="mstat ${slo.burn1h > 14.4 ? "bad" : ""}"><div class="lbl">燃燒率 1h／6h</div><div class="num big">${slo.burn1h}×／${slo.burn6h}×</div><div class="small muted">告警門檻 14.4×（1h）、6×（6h）</div></div>
      <div class="mstat"><div class="lbl">結算延遲 p99</div><div class="num big">${(slo.settlementP99ms / 1000).toFixed(1)} 秒</div><div class="small muted">目標 ≤ ${slo.settlementTargetMs / 1000} 秒</div></div>
    </div>
    <p class="small muted mt">99.999% 代表每 30 天停機不得超過約 26 秒；需雙站 Active/Standby、無單點故障與自動切換，計畫性維護亦須零停機（滾動更新）。</p>
  </div>

  <p class="small muted">「模擬」區塊為示範資料；正式環境由 Prometheus、Loki、Falco、Trivy Operator、HSM／Signer 指標與 Wazuh（或行內 SIEM）提供，Grafana 儀表板與告警規則見 deploy/security。</p>`;
}

async function killSwitch(e) {
  e.preventDefault();
  const btn = e.submitter || e.target.querySelector("button");
  const action = btn.dataset.mode;
  const reason = $("#kill-reason").value.trim();
  try {
    await api("/api/security/kill-switch", { method: "POST", body: { action, reason } });
    toast(action === "pause" ? "已啟動緊急暫停" : "已恢復受理");
  } catch (err) {
    toast(err.message);
  }
  load();
}

// --------------------------------------------------------------------------
// request drawer
function viewDrawer() {
  const r = S.requests.find((x) => x.id === S.drawer) || S.overview?.recent.find((x) => x.id === S.drawer);
  if (!r) return "";
  return h`<div class="overlay" data-act="close-drawer"><aside class="drawer" role="dialog" aria-label="申請明細">
    <div class="row"><h2>${r.id}</h2><span class="spacer"></span><button class="btn s sm" data-act="close-drawer">關閉</button></div>
    <p>${TYPE_LABEL[r.type]} ${chainTag(r.chain)} ${statusTag(r.status)}</p>
    <dl class="kv card"><dt>路徑</dt><dd>${routeText(r)}</dd><dt>金額</dt><dd class="num">${twd(r.amount)}</dd><dt>用途</dt><dd>${r.memo || "—"}</dd>
      <dt>經辦</dt><dd>${r.makerName}（${r.makerEmp}）</dd><dt>覆核</dt><dd>${r.checkerName ? `${r.checkerName}（${r.checkerEmp}）` : "—"}</dd>
      ${r.rejectReason ? h`<dt>退回原因</dt><dd>${r.rejectReason}</dd>` : ""}
      ${r.instructionId ? h`<dt>instructionId</dt><dd><code>${r.instructionId}</code></dd><dt>簽章金鑰</dt><dd><code>${r.signer}</code></dd>` : ""}
      ${r.chainRef ? h`<dt>${r.chain === "BESU" ? "Tx hash" : "updateId"}</dt><dd><code>${r.chainRef}</code></dd>` : ""}
      ${r.error ? h`<dt>錯誤</dt><dd>${r.error}</dd>` : ""}</dl>
    <h3 class="mt">狀態歷程</h3>
    <ul class="timeline">${r.history.map((x) => h`<li><b>${STATUS[x.status]?.[0] || x.status}</b> <span class="muted small">${tpe(x.ts)}</span><div class="small">${x.note || ""}</div></li>`)}</ul>
  </aside></div>`;
}

// --------------------------------------------------------------------------
// client application scenarios (programmable deposit tokens, simulated ledger)
function viewScenarios() {
  const d = S.scn.data;
  if (!d) return h`<p class="muted">載入中…</p>`;
  const sel = d.scenarios.find((x) => x.id === S.scn.sel) || d.scenarios[0];
  const canRun = S.session.entitlements.includes("SCENARIO_RUN");
  const run = S.scn.run && S.scn.run.scenario === sel.id ? S.scn.run : null;
  const group = (seg) => d.scenarios.filter((x) => x.segment === seg);
  return h`
  <div class="grid2">
    <div class="card"><h3>17 個應用案例</h3>
      <p class="small muted">帳本：${d.ledger === "sim" ? `模擬 Adapter（LedgerPort，${d.ledgerId}）` : d.ledger}；合規規則包：${d.risk}；每筆移轉＝意圖 → 合規 → prepare → 金鑰三道閘門 → submit</p>
      ${["零售", "批發"].map((seg) => h`<h4 class="mt">${seg}</h4><table class="mini"><tbody>${group(seg).map((x) => h`<tr class="click ${x.id === sel.id ? "on" : ""}" data-act="scn-sel" data-v="${x.id}" tabindex="0"><td class="mono">${x.id}</td><td>${x.title}</td></tr>`)}</tbody></table>`)}
    </div>
    <div class="card"><h3>${sel.id}　${sel.title}</h3>
      <p>${sel.summary}</p>
      <p class="small muted">合約：${sel.contracts.join("、")}；對應 PoC 第 ${sel.slide} 頁</p>
      ${canRun ? h`<div class="row mt"><button class="btn p" data-act="scn-run" data-v="">執行主流程</button>${Object.entries(sel.variants).map(([k, l]) => h`<button class="btn s" data-act="scn-run" data-v="${k}" title="${l}">例外：${k}</button>`)}</div>` : h`<p class="small muted">唯讀角色可檢視，不可執行。</p>`}
      ${run ? h`
        <div class="mt"><span class="tag ${run.status === "COMPLETED" ? "ok" : "warn"}">${run.status === "COMPLETED" ? "完成" : "拒絕"}</span> <b>${run.outcome}</b> <span class="small muted mono">${run.runId}</span></div>
        <div class="tbl-wrap mt"><table class="resp"><thead><tr><th>#</th><th>步驟</th><th>結果</th><th>說明</th><th>帳本交易</th></tr></thead><tbody>
        ${run.steps.map((st) => h`<tr><td class="num">${st.n}</td><td>${st.label}</td><td><span class="tag ${st.ok ? "ok" : "bad"}">${st.ok ? "✓" : "✗"}</span></td><td class="small">${st.detail || ""}</td><td class="mono small">${st.txs.map((x) => short(x, 6)).join(" ")}</td></tr>`)}
        </tbody></table></div>
        <h4 class="mt">對帳（存款代幣流通量 = 代幣專戶）</h4>
        <table class="mini"><thead><tr><th>資產</th><th class="right">流通量</th><th class="right">代幣專戶</th><th></th></tr></thead><tbody>${run.reconciliation.rows.map((r) => h`<tr><td class="mono">${r.asset}</td><td class="right num">${r.supply.toLocaleString("en-US")}</td><td class="right num">${r.tokenReserve.toLocaleString("en-US")}</td><td><span class="tag ${r.diff === 0 ? "ok" : "bad"}">${r.diff === 0 ? "一致" : "差異 " + r.diff}</span></td></tr>`)}</tbody></table>` : ""}
    </div>
  </div>
  <div class="card mt"><h3>最近執行</h3><div class="tbl-wrap"><table class="resp"><thead><tr><th>執行編號</th><th>案例</th><th>情境</th><th>結果</th><th>說明</th><th>時間</th></tr></thead><tbody>
    ${d.runs.map((r) => h`<tr><td class="mono">${r.runId}</td><td>${r.scenario} ${r.title}</td><td>${r.variant || "主流程"}</td><td><span class="tag ${r.status === "COMPLETED" ? "ok" : "warn"}">${r.status === "COMPLETED" ? "完成" : "拒絕"}</span></td><td class="small">${r.outcome}</td><td class="nowrap">${tpe(r.finishedAt)}</td></tr>`)}
  </tbody></table></div></div>`;
}

// --------------------------------------------------------------------------
// data & render
async function load() {
  if (!S.session) return;
  const e = S.session.entitlements;
  try {
    const jobs = [];
    if (e.includes("CUSTODY_VIEW")) jobs.push(api("/api/overview").then((o) => (S.overview = o)));
    if (e.some((x) => x.startsWith("REQUEST_") || x === "APPROVE")) jobs.push(api("/api/requests").then((r) => (S.requests = r.requests)));
    if (S.tab === "audit") jobs.push(loadAudit());
    if (S.tab === "system") jobs.push(api("/api/system").then((s) => (S.system = s)), api("/api/batch").then((b) => (S.batch = b)).catch(() => (S.batch = null)));
    if (S.tab === "security") jobs.push(api("/api/security/overview").then((s) => (S.security = s)));
    if (S.tab === "scenarios") jobs.push(api("/api/scenarios").then((r) => (S.scn.data = r)));
    await Promise.all(jobs);
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
  render();
}

function render() {
  root.innerHTML = S.session ? viewShell().s : viewLogin().s;
}

function renderKeepFocus() {
  const id = document.activeElement?.id;
  const pos = document.activeElement?.selectionStart;
  render();
  if (id) {
    const el = document.getElementById(id);
    if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch { /* select */ } }
  }
}

// --------------------------------------------------------------------------
// events (delegated; CSP forbids inline handlers)
root.addEventListener("click", async (ev) => {
  const t = ev.target.closest("[data-act]");
  if (!t) return;
  const v = t.dataset.v;
  switch (t.dataset.act) {
    case "method": S.login.method = v; render(); break;
    case "fill": S.login.emp = v; render(); $("#secret")?.focus(); break;
    case "fill-otp": if (S.login.demoOtp) $("#otp").value = S.login.demoOtp; break;
    case "restart": S.login = { step: "id", method: S.login.method }; render(); break;
    case "logout": await api("/api/auth/logout", { method: "POST", body: {} }).catch(() => {}); S.session = null; S.overview = null; render(); break;
    case "tab": S.tab = v; S.drawer = null; render(); load(); break;
    case "scn-sel": S.scn.sel = v; S.scn.run = null; render(); break;
    case "scn-run": {
      t.disabled = true;
      const r = await api(`/api/scenarios/${encodeURIComponent(S.scn.sel)}/run`, { method: "POST", body: v ? { variant: v } : {} }).catch((e) => toast(e.message));
      if (r) S.scn.run = r.run;
      load(); break;
    }
    case "ftype": {
      S.form.type = v;
      S.form.fromWallet = v === "ALLOCATE" ? "HQ" : "";
      S.form.toWallet = v === "MINT" ? "HQ" : "";
      S.checks = null; render(); schedulePrecheck(); break;
    }
    case "fchain": S.form.chain = v; render(); schedulePrecheck(); break;
    case "select": S.selected = v; render(); break;
    case "demo-step": {
      const r = await api("/api/demo/step-up-otp", { method: "POST", body: {} });
      $("#step-otp").value = r.code; break;
    }
    case "reject": reject(v); break;
    case "cancel": ev.stopPropagation(); await api(`/api/requests/${encodeURIComponent(v)}/cancel`, { method: "POST", body: {} }).catch((e) => toast(e.message)); load(); break;
    case "open": S.drawer = v; render(); break;
    case "close-drawer": if (ev.target === t || t.tagName === "BUTTON") { S.drawer = null; render(); } break;
    case "more": S.audit.limit += 50; render(); break;
    case "batch-run": {
      const r = await api(`/api/batch/${encodeURIComponent(v)}/run`, { method: "POST", body: { force: true } }).catch((e) => toast(e.message));
      if (r) toast(`${v}：${RUN[r.run.status][0]}　${r.run.summary || r.run.error || ""}`);
      load(); break;
    }
    case "verify": S.audit.verify = await api("/api/audit/verify"); await loadAudit(); render(); break;
    case "export": window.location.href = "/api/audit/export.csv?" + auditQuery(); setTimeout(() => loadAudit().then(render), 800); break;
  }
});

root.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && ev.target.matches("tr[data-act]")) ev.target.click();
  if (ev.key === "Escape" && S.drawer) { S.drawer = null; render(); }
});

root.addEventListener("submit", (ev) => {
  switch (ev.target.id) {
    case "f-login": return doLogin(ev);
    case "f-otp": return doOtp(ev);
    case "f-jit": return doJit(ev);
    case "f-req": return submitRequest(ev);
    case "f-approve": return approve(ev);
    case "f-kill": return killSwitch(ev);
    case "f-audit": {
      ev.preventDefault();
      S.audit.filter = { action: $("#a-action").value, result: $("#a-result").value, actor: $("#a-actor").value.trim(), q: $("#a-q").value.trim() };
      loadAudit().then(render);
    }
  }
});

root.addEventListener("input", (ev) => {
  const k = ev.target.dataset?.f;
  if (!k) return;
  S.form[k] = ev.target.value;
  if (k !== "memo") schedulePrecheck();
});

// auto refresh for live dashboards
setInterval(() => { if (S.session && !S.busy && !document.activeElement?.matches("input,textarea,select")) load(); }, 15000);

(async function init() {
  S.config = await api("/api/config");
  const me = await api("/api/me");
  if (me.session) {
    S.session = me.session;
    S.tab = defaultTab();
    load();
  }
  render();
})();
