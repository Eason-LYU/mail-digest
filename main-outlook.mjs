// Outlook COM 版主流程：读收件箱(Outlook) → 生成日报 → 存档 → 用 Outlook 发到 Gmail
//
// 与 main.mjs 的区别：数据源和发送都走经典版 Outlook 的 COM 接口，
// 不依赖 Microsoft Graph，因此不需要学校的应用授权。
//
// 用法:
//   node main-outlook.mjs                      # 正式运行（默认最近 24 小时，发到 DIGEST_TO）
//   node main-outlook.mjs --dry-run            # 真读邮件，只存本地不发信
//   node main-outlook.mjs --check              # 只检查 Outlook 配置与账号状态
//   node main-outlook.mjs --hours 48 --to a@b.com
//   node main-outlook.mjs --fixture fixtures/sample-messages.json --dry-run   # 离线验证渲染
// 退出码: 0 成功 | 2 Outlook 未配置好 | 3 其他失败
import fs from "node:fs";
import path from "node:path";
import { DIGEST_TO, LOG_DIR, MAIN_MAILBOX, OUT_DIR, STATE_DIR, TRANSLATE_PROVIDER, TRANSLATE_TARGET, COMMAND_FROM, COMMAND_MARKERS } from "./lib/config.mjs";
import { runBridge } from "./lib/bridge.mjs";
import { asMailList } from "./lib/json.mjs";
import { archiveBaseName, buildDigest, shouldSend } from "./lib/digest.mjs";
import { addTranslations, extractTodos, labelCompact } from "./lib/enrich.mjs";
import { loadLedger, saveLedger, mergeItems, openItems } from "./lib/todos.mjs";
import { restMessages, buildCompactItems } from "./lib/threads.mjs";
import { notifyFailure, clearFailureNotice } from "./lib/notify.mjs";
import { rankMessages } from "./lib/rank.mjs";
import { computeSince, nextWindowStart, shouldRetryEmptyRead, shouldRecheckAfterSync, shouldHoldWindow, staleVerdict, shouldCatchUp, shouldSkipScheduledDuplicate } from "./lib/window.mjs";
import { processCommandMails, loadProcessed, saveProcessed, isInboxMail, splitByFolder, pickCommandMails, parseDigestTodoIndex } from "./lib/commands.mjs";
import { readJsonState, writeJsonState } from "./lib/statefile.mjs";
import { loadReported, saveReported, filterUnreported, markReported } from "./lib/reported.mjs";
import { classify, effectiveRank } from "./lib/classify.mjs";
import { loadPendingState, savePending, addPending, prunePending, listPending, toRenderable, expireOverdue } from "./lib/pending.mjs";
import { readInbox, recordRun } from "./lib/runs.mjs";
import { acquireLock } from "./lib/lock.mjs";

const DUMP_FILE = path.join(STATE_DIR, "inbox-dump.json");
const INBOX_META = path.join(STATE_DIR, "inbox-meta.json");
const PROBLEM_FILE = path.join(LOG_DIR, "OUTLOOK_PROBLEM.txt");

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };

const FIXTURE = val("--fixture", null);
const DUMP_SOURCE = val("--dump-source", null);
const CHECK_ONLY = has("--check");
const DRY_RUN = has("--dry-run") || has("--no-send") || !!FIXTURE;
// 干跑**绝不写状态**（台账/已处理记录/上次运行时间），否则离线试跑会污染真实数据。
// 测试需要落盘时显式加 --allow-write。
const WRITE_STATE = !DRY_RUN || has("--allow-write");
// 登录补跑模式：由 MailDigest-Catchup 任务在登录后带 --catch-up 调起。
// 只补"最近一个 20:00 之后还没成功发过"的那种，其余情况静默退出 —— 见 lib\window.mjs 的 shouldCatchUp。
const CATCH_UP = has("--catch-up");
// 计划任务模式：由 run-hidden.vbs 带 --scheduled 调起（20:00 的日常任务）。
// 2026-12-09 重复发信事故：20:00 机器没开机 → 登录后补跑任务先发了一封（21:56），
// 紧接着 Daily 任务的 StartWhenAvailable 又把"错过的一次"补跑一遍（21:58），于是同一天两封。
// 带了这个标记的任务触发运行，只要今天已经成功发过就不再发（手动运行不带，仍可随意重跑）。
const SCHEDULED = has("--scheduled");
// --hours 显式给出时优先使用它（便于补跑/演示）；否则用"上次运行到现在"，
// 这也是每天 20:00 的行为：只报上次之后的新邮件。
const HOURS_EXPLICIT = argv.includes("--hours");
const MAX = Number(val("--max", "300"));
const TO = val("--to", DIGEST_TO);
const HOURS = Number(val("--hours", "24"));
const MAX_DAYS = 7;
// 失败提醒弹窗显示秒数（默认 60 秒后自动消失；可用环境变量 MAIL_NOTIFY_SECONDS 调整）
const NOTIFY_SECONDS = Number(process.env.MAIL_NOTIFY_SECONDS || 60);
// 没有截止日的待办保留多少天（默认 15 天，过期自动归档）
const UNDATED_DAYS = Number(val("--undated-days", process.env.MAIL_UNDATED_DAYS || "15"));
// 「待你处理」清单的兜底清理：收到超过这么多天还没被回复销掉的，自动移出
const PENDING_DAYS = Number(val("--pending-days", process.env.MAIL_PENDING_DAYS || "30"));
// 哪些分档的邮件要进「待你处理」清单（默认只保留"需要你行动"的；想连"值得一看"也保留就设 action,watch）
const PENDING_BUCKETS = (val("--pending-buckets", process.env.MAIL_PENDING_BUCKETS || "action") || "action").split(",").map((s) => s.trim()).filter(Boolean);

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });

const logFile = path.join(LOG_DIR, "run.log");
const LOG_MAX_BYTES = 5 * 1024 * 1024;
// Keep one previous file instead of growing forever: rename at >5 MiB, then append.
function rotateLog(file) {
  try {
    if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, file + ".1");
  } catch { /* first run: nothing to rotate */ }
}
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { rotateLog(logFile); fs.appendFileSync(logFile, line + "\n", "utf8"); } catch { /* 忽略 */ }
}

const stateFile = path.join(STATE_DIR, "last-run.json");
// 这个文件记着"上次读到哪封邮件"（窗口起点）。它要是被写坏，程序会当成第一次运行、
// 把窗口拉宽重读一遍——所以同样用"备份 + 原子写"，别让它有半截状态。
const readState = () => readJsonState(stateFile, {}).value || {};
const writeState = (o) => writeJsonState(stateFile, o, { keep: 5 });
// 2026-11-18 重复发信事故：20:00 那次其实**已经发出去了**，但桥接的事后校验把
// "读不到发件箱"误判成"邮件还压在里面"，于是报失败、状态没推进；2 分钟后补跑任务
// 判断"错过 20:00"，又发了一封同样的日报。
// 这个文件只记"什么时候跑过"（不管成败），补跑据此不再重复补发。
const attemptFile = path.join(STATE_DIR, "last-attempt.json");
const readAttemptMs = () => {
  try {
    const at = readJsonState(attemptFile, {}).value?.at;
    return at ? Date.parse(at) : NaN;
  } catch { return NaN; }
};
const markAttempt = (d) => writeJsonState(attemptFile, { at: d.toISOString() }, { keep: 5 });
const CATCH_UP_DEDUPE_MS = 15 * 60 * 1000;

// 发送意图：发信**之前**先落盘，发成功之后才删掉。
// 这样「发出去了但还没记账就被杀」的情况下次能看见残留，而不是当成没发过再发一封。
// 看见残留 = 结果不明，默认停发等人工确认（--force-send 才继续）。
const SEND_INTENT_FILE = path.join(STATE_DIR, "send-pending.json");

// ---------- 日报编号快照（2026-11-21 用户提出）----------
// 回信里的「删去待办1、2、3」指的是**那封日报里的位次**。以前只能靠解析回信引文来还原，
// 而引文常被邮件客户端截断——那天要删 1/2/3/4/6/11/12，结果 1、11、12 因为引文里没有就全丢了。
// 日报是我们自己发的，"那天第 N 条是谁"本地一定知道：发日报时存一份快照，回信就查它。
const digestIndexDir = path.join(STATE_DIR, "digest-index");
const digestIndexFile = (dateStr) => path.join(digestIndexDir, `${dateStr}.json`);

function saveDigestIndex(dateStr, shown) {
  try {
    fs.mkdirSync(digestIndexDir, { recursive: true });
    const payload = {
      date: dateStr,
      at: new Date().toISOString(),
      items: (shown || []).map((t, i) => ({ n: i + 1, id: t.key, title: t.title })),
    };
    fs.writeFileSync(digestIndexFile(dateStr), JSON.stringify(payload, null, 2), "utf8");
  } catch (e) {
    log(`编号快照写入失败（不影响日报）：${e.message}`);
  }
}

const readDigestIndex = (dateStr) => {
  try {
    const v = JSON.parse(fs.readFileSync(digestIndexFile(dateStr), "utf8"));
    return Array.isArray(v?.items) && v.items.length ? v : null;
  } catch { return null; }
};

/** 老日报没有 JSON 快照时，从已存档的 markdown 里回填一份（只补编号与标题，id 之后按标题回填）。 */
function ensureDigestIndexes(ledger) {
  let files = [];
  try { files = fs.readdirSync(OUT_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}-digest\.md$/.test(f)); } catch { return; }
  const byTitle = new Map();
  for (const it of ledger?.items || []) if (it?.title) byTitle.set(String(it.title).trim(), it.key);
  for (const f of files) {
    const dateStr = f.slice(0, 10);
    if (readDigestIndex(dateStr)) continue;
    let md = "";
    try { md = fs.readFileSync(path.join(OUT_DIR, f), "utf8"); } catch { continue; }
    const items = parseDigestTodoIndex(md).map((x) => ({ ...x, id: byTitle.get(String(x.title).trim()) || null }))
      .filter((x) => x.id);
    if (!items.length) continue;
    try {
      fs.mkdirSync(digestIndexDir, { recursive: true });
      fs.writeFileSync(digestIndexFile(dateStr), JSON.stringify({ date: dateStr, at: null, backfilled: true, items }, null, 2), "utf8");
    } catch { /* 回填失败就跳过，按老规则走 */ }
  }
}

/** 这封回信指的是哪一天的日报？先看引文/主题里的日期，认不出就用"最近一份不晚于收信时间"的快照。 */
function pickDigestIndex(mail) {
  const text = `${mail?.subject || ""} ${mail?.bodyPreview || ""}`;
  const m = text.match(/邮件日报\s*[·・:：]?\s*(\d{4})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{1,2})/);
  if (m) {
    const ds = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
    const hit = readDigestIndex(ds);
    if (hit) return hit;
  }
  let best = null;
  try {
    const cutoff = Date.parse(mail?.receivedDateTime || mail?.received || "") || Date.now();
    for (const f of fs.readdirSync(digestIndexDir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
      const t = Date.parse(`${f.slice(0, 10)}T23:59:59+08:00`);
      if (!(t <= cutoff)) continue;
      if (!best || t > best.t) best = { f, t };
    }
  } catch { return null; }
  return best ? readDigestIndex(best.f.slice(0, 10)) : null;
}

const hkDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit",
}).format(d);

function clearProblem() { try { fs.unlinkSync(PROBLEM_FILE); } catch { /* 没有就算了 */ } }
function markProblem(reason) {
  fs.writeFileSync(PROBLEM_FILE,
    `Outlook 通道出问题。\n时间: ${new Date().toISOString()}\n原因: ${reason}\n` +
    `处理: 打开经典版 Outlook 确认能正常收发邮件，然后运行  node main-outlook.mjs --check\n`, "utf8");
}

/** 调 PowerShell 桥接（见 lib/bridge.mjs）。用 stdio:inherit + 文件交换数据，避免沙箱禁止的管道捕获。 */

async function main() {
  const now = new Date();

  // ---------- 跨进程锁（2026-11-29）----------
  // 定时 / 登录补跑 / 手动双击 可能同时进来，都在「读 .state → 改 → 写回」，
  // 没有锁时后写的那次会整块覆盖前一次（也会出现同一天两封日报）。
  // 实际读取也共用导出文件。仅纯只读 fixture 免锁。
  let releaseLock = () => {};
  if (WRITE_STATE || !FIXTURE) {
    const got = acquireLock(STATE_DIR, { log });
    if (!got) {
      log("另一个实例正在跑，本次直接退出（不重复处理、不发信）。");
      return;
    }
    let outcome = "skipped", count = null;
    const finish = (code) => {
      try { if (!DRY_RUN) recordRun(STATE_DIR, now, code ? "exit-"+code : outcome, count, log); }
      finally { got(); }
    };
    process.once("exit", finish);
    releaseLock = (result,n) => {
      process.off("exit", finish);
      outcome=result; count=n; finish(0);
    };
    log(`已持锁（pid ${process.pid}）。`);
  }

  // ---------- 发送意图残留（2026-11-29）----------
  // 上次发信前写了意图、却没能删掉 = 可能已经发出去了但没记账。
  // 默认不自动重发：宁可今天不发，也不要同一天发两封。人工确认后用 --force-send 再跑。
  if (fs.existsSync(SEND_INTENT_FILE)) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(SEND_INTENT_FILE, "utf8")); } catch { /* 坏文件也按"结果不明"处理 */ }
    const ageMs = rec?.at ? now.getTime() - Date.parse(rec.at) : Infinity;
    if (DRY_RUN) {
      log(`（空跑）发现发送意图残留（${rec?.date || "?"}｜${rec?.subject || "?"}）—— 正式运行时会停下来等人工确认。`);
    } else if (!Number.isFinite(ageMs) || ageMs < 24 * 3600 * 1000) {
      if (!has("--force-send")) {
        log(`⚠️ 发现未清除的发送意图（${rec?.date || "?"}｜${rec?.subject || "?"}）—— 上次可能已经发出去了。`);
        log("   本次不自动重发。请先去 Outlook 的「已发送邮件」确认；确认没发出去，再运行：");
        log("   node main-outlook.mjs --force-send");
        markProblem("上次发送结果不明，已暂停自动发送，等待人工确认");
        // 必须用非零退出码：任务计划把 0 当成「跑完了」，否则停发这件事在系统层面
        // 看起来和成功发了一封毫无区别（2026-11-30 Astra 审计指出）。
        process.exit(5);
      }
      log("⚠️ 发现发送意图残留，但带了 --force-send：继续发送。");
    } else {
      try { fs.renameSync(SEND_INTENT_FILE, SEND_INTENT_FILE + ".old"); } catch { /* 挪不动就算了 */ }
      log("发送意图残留已超过 24 小时，归档为 .old 后继续。");
    }
  }

  // ---------- 登录补跑的门禁（2026-10-27）----------
  // 以前登录触发器无条件跑一遍，于是「19:22 登录发一封、20:00 再发一封」——
  // 用户第二天看到同一天两封日报。现在只在真的错过 20:00 时才补，其余直接退出。
  if (CATCH_UP && !DRY_RUN) {
    const lastRunAt = readState().lastRunAt || null;
    // 先看"刚刚是不是已经跑过"：失败重试会立刻再来一次，而失败往往是校验误判
    // （2026-11-18 日报其实已发出，却因误判被补跑又发了一封）。
    const lastAttempt = readAttemptMs();
    if (Number.isFinite(lastAttempt) && now.getTime() - lastAttempt < CATCH_UP_DEDUPE_MS) {
      const mins = Math.max(1, Math.round((now.getTime() - lastAttempt) / 60000));
      log(`登录补跑：${mins} 分钟前刚跑过一次（不论成败），本次跳过、不重复补发。`);
      return;
    }
    if (!shouldCatchUp({ lastRunAt, now })) {
      log(`登录补跑：最近一次成功运行（${lastRunAt || "无记录"}）已覆盖最近一个 20:00，本次跳过、不发信。`);
      return;
    }
    log(`登录补跑：最近一次成功运行（${lastRunAt || "无记录"}）早于最近一个 20:00，开始补做当天那份。`);
  }
  // 正常开跑：先记下"这次跑过"，补跑任务据此防重（不论本次最终成功与否）
  if (!DRY_RUN) markAttempt(now);

  // ---------- 同一天不因"补跑"再发一封（2026-12-09）----------
  // 20:00 机器没开机时，两套机制都会去补这一天：
  //   ① 登录补跑任务（--catch-up）在登录后 5 分钟发一封；
  //   ② Daily 任务开着 StartWhenAvailable，Windows 一有空就把错过的 20:00 再补跑一次。
  // 12-08 与 12-09 都是这样各发了两封（21:56 + 21:58）。判定逻辑在 lib/window.mjs。
  {
    const sentAt = readState().lastRunAt || null;
    if (shouldSkipScheduledDuplicate({ lastRunAt: sentAt, now, scheduled: SCHEDULED, force: has("--no-dedupe") || has("--force-send") })) {
      log(`今天已经发过日报（${sentAt}），本次是计划任务的补跑触发，跳过发送（要强制再发请加 --no-dedupe）。`);
      return;
    }
  }

  let messages = [];
  // 本次读到的**全部**邮件：收件箱 + 附加文件夹（「重要 / 垃圾邮件」…，由桥接层 -ExtraFolders 一并导出）。
  // 指令邮件识别要用它；日报正文只用收件箱那部分（见下面 takeMails）。
  let allMails = [];
  let since;
  let source;
  let newestSeenMailAt = null;      // 本次真正读到的最新邮件时间（窗口推进依据）
  // ⚠️ 这两个必须在**函数作用域**声明：读邮件那段在 try 里，而拼日报在 try 外。
  // 2026-09-23 事故：写成了 try 内的 let，拼日报时 ReferenceError，
  // 运行到"已归并完成"就崩了、邮件根本没发出去。
  let staleNotice = null;           // 报警（有正面证据）
  let staleInfo = null;             // 事实提示（只是安静）
  let windowLabel = null;           // 日报里显示的窗口起点（标准化后的 20:00，见 lib/window.mjs）

  // 把"读到的邮件"拆成两份 —— 三种数据源（真实 dump / --dump-source / fixture）走同一条规则：
  //   messages（收件箱）→ 分档、统计、日报正文、「待你处理」清单
  //   allMails（全部）  → **只**用来识别指令邮件
  // 为什么必须拆开（真实事故）：用户从手机回信下指令，PolyU(Exchange) 的规则会把这类**外部来信**
  // 分到「重要」文件夹里 —— 只读收件箱时程序"扫到 0 封"，指令邮件永远执行不了；
  // 但反过来把「重要/垃圾邮件」混进日报正文，日报又会被垃圾邮件刷屏。
  // 兼容旧 dump：没有 folder 字段的邮件按收件箱处理（旧版桥接层只导收件箱）。
  const takeMails = (list) => {
    allMails = Array.isArray(list) ? list : [];
    const { inbox, extra } = splitByFolder(allMails);
    messages = inbox;
    const tail = extra.length ? `，附加文件夹 ${extra.length} 封（只用于识别指令邮件，不进日报正文）` : "";
    log(`取到 ${allMails.length} 封邮件（收件箱 ${inbox.length} 封${tail}）`);
    return messages;
  };

  if (CHECK_ONLY) {
    log("仅检查 Outlook 通道…");
    // 把配置的主邮箱一并带上：这样 -Check 打出的 TARGET 行就是"真正会用的读/发账户"，
    // 而不是永远显示 (default)（MAIN_MAILBOX 为空时等于没传，行为与以前一致）。
    if (MAIN_MAILBOX) log(`配置的主邮箱: ${MAIN_MAILBOX}（MAIL_MAIN）`);
    const st = runBridge(["-Check"], { account: MAIN_MAILBOX, from: MAIN_MAILBOX });
    if (st === 0) { log("Outlook 通道检查通过。"); clearProblem(); return; }
    markProblem(`--check 退出码 ${st}`);
    log(`Outlook 通道检查失败（退出码 ${st}），已写 ${PROBLEM_FILE}`);
    process.exit(2);
  }

  if (FIXTURE) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(FIXTURE), "utf8"));
    const all = asMailList(raw);
    since = new Date(now.getTime() - HOURS * 3600 * 1000);
    source = "fixture";
    log(`[fixture 模式] 载入样例邮件 ${all.length} 封，不访问 Outlook、不发信。`);
    takeMails(all);
  } else if (DUMP_SOURCE) {
    // 离线模式：用之前缓存下来的邮件 dump 重新生成日报，不碰 Outlook（便于调规则/看效果）
    const raw = JSON.parse(fs.readFileSync(path.resolve(DUMP_SOURCE), "utf8"));
    const all = asMailList(raw);
    const st = readState();
    const w = computeSince({
      windowStart: st.windowStart, lastSeenMailAt: st.lastSeenMailAt, lastRunAt: st.lastRunAt,
      hours: HOURS, floorDays: MAX_DAYS, explicitHours: HOURS_EXPLICIT, now,
    });
    since = w.since;
    windowLabel = w.labelStart;
    source = "dump";
    log(`[离线模式] 从缓存 dump 读取 ${all.length} 封邮件：${path.resolve(DUMP_SOURCE)}`);
    log(`统计窗口起点 ${since.toISOString()} —— ${w.why}` + (w.standard && since.getTime() !== w.standard.getTime() ? `（标准窗口起点是 ${w.standard.toISOString()}）` : ""));
    takeMails(all);
  } else {
    const st = readState();
    const w = computeSince({
      windowStart: st.windowStart, lastSeenMailAt: st.lastSeenMailAt, lastRunAt: st.lastRunAt,
      hours: HOURS, floorDays: MAX_DAYS, explicitHours: HOURS_EXPLICIT, now,
    });
    since = w.since;
    windowLabel = w.labelStart;
    log(`统计窗口起点 ${since.toISOString()} —— ${w.why}` + (w.standard && since.getTime() !== w.standard.getTime() ? `（标准窗口起点是 ${w.standard.toISOString()}）` : ""));
    const hours = Math.min(MAX_DAYS * 24, Math.max(1, (now - since) / 3600000));
    source = "outlook";
    log(`通过 Outlook COM 读取收件箱：最近 ${hours.toFixed(1)} 小时（起点 ${since.toISOString()}）`);
    // 主邮箱（MAIL_MAIN）非空才传 -Account：读的是那个账户自己的存储；
    // 为空则不传，桥接照旧读 Outlook 默认存储的收件箱。
    if (MAIN_MAILBOX) log(`读取邮箱: ${MAIN_MAILBOX}`);

    // -ExtraFolders 不传：桥接层的默认值就是「重要,垃圾邮件」——这两处正是规则分流外部来信的地方，
    // 而用户从手机回的指令邮件就是外部来信（详见 outlook-bridge.ps1 里 -ExtraFolders 的注释）。
    const st2 = await readInbox(runBridge, ["-Dump", DUMP_FILE, "-Hours", String(hours), "-Max", String(MAX)],
      { account: MAIN_MAILBOX }, log);
    if (st2 !== 0) {
      const msg = `Outlook 读取失败（桥接退出码 ${st2}）`;
      markProblem(msg);
      log(`${msg}，已写 ${PROBLEM_FILE}`);
      if (!DRY_RUN) {
        notifyFailure({
          reason: msg,
          hint: "打开经典版 Outlook，确认能正常收发邮件；然后双击 检查Outlook通道.cmd 看具体报错",
          context: { "详细日志": "logs\\task.log" },
          seconds: NOTIFY_SECONDS,
          log,
        });
      }
      process.exit(2);
    }
    // 读 dump：桥接层给的是"收件箱 + 附加文件夹"的全部邮件，交给 takeMails 拆开
    //（messages = 收件箱，用于日报；allMails = 全部，用于识别指令邮件）。
    const readDump = () => {
      const d = JSON.parse(fs.readFileSync(DUMP_FILE, "utf8"));
      return asMailList(d);
    };
    takeMails(readDump());

    // 收件箱看起来"陈旧"（见到的最新邮件没超过已覆盖点，或落后现在太久）：
    // 说明 Outlook 本地缓存还没同步完 —— 2026-09-23 13:25 就是这样：缓存停在
    // 前一天 20:53，当天一整天的邮件都还没进来，日报却报"0 封新邮件"。
    // 不再干等 60 秒碰运气：**主动触发一次发送/接收并等它同步完**，然后重扫。
    const readInboxMeta = () => { try { return JSON.parse(fs.readFileSync(path.join(STATE_DIR, "inbox-meta.json"), "utf8")); } catch { return {}; } };
    const meta0 = readInboxMeta();
    let syncOk = true;
    // 没同步成的**具体原因**（取自桥接层退出码）：null / sync-timeout / not-connected / sync-failed。
    // 有了它，日报里的报警能说清是"超时"还是"压根没连上 Exchange"，而不是笼统一句"收信没成功"。
    let syncWhy = null;
    // 强制收信花了多久（毫秒）：空转的同步几秒就报"完成"，这是 2026-09-28 那次误报的唯一线索。
    let syncElapsedMs = null;
    // count 只看**收件箱**：这一整套"缓存有没有同步完"的判断本来就是说收件箱的
    //（里面的 newestSeen 也由桥接层按收件箱算），附加文件夹不能替收件箱背书。
    const staleArgs = (m) => ({
      count: messages.length, newestSeenMailAt: m?.newestSeen, since,
      coveragePoint: readState().windowStart, now: new Date().toISOString(),
      maxLagHours: Number(process.env.MAIL_STALE_HOURS || 6),
      // 本地缓存比服务器少几封（桥接层拿 PR_CONTENT_COUNT 比出来的）→ 缓存有洞，必须收信重读
      contentGap: Number(m?.contentGap || 0),
    });
    if (shouldRetryEmptyRead(staleArgs(meta0))) {
      log(`⚠️ 收件箱看起来没同步完（最新邮件：${meta0?.newestSeen || "无"}`
        + `${Number(meta0?.contentGap || 0) > 0 ? `；本地缓存比服务器少 ${meta0.contentGap} 封` : ""}）—— 强制收信后再读一次`);
      // MAIL_SYNC=0：不用强制收信（怕它顺手把 Outbox 里排队的信发出去），退回"干等 60 秒再读"
      // --dry-run（空跑）绝不碰发件箱，也不白等 60 秒，直接重读一次缓存。
      if (DRY_RUN) {
        log("（空跑模式：不触发发送/接收，直接重读一次缓存）");
        syncOk = false;                               // 没真同步过，别据此下结论
        syncWhy = "dry-run";                          // 说清楚是"没同步"而不是"同步失败"，别吓人
      } else if (String(process.env.MAIL_SYNC ?? "1") !== "0") {
        const t0 = Date.now();
        const syncCode = runBridge(["-Sync"]);
        syncElapsedMs = Date.now() - t0;
        syncOk = syncCode === 0;
        // 桥接层退出码：4 = 同步 120 秒没结束；5 = 到 Exchange 根本没连上（冷启动空转，见 README）
        syncWhy = syncCode === 0 ? null : syncCode === 4 ? "sync-timeout" : syncCode === 5 ? "not-connected" : "sync-failed";
        if (syncWhy) log(`强制收信没成功（桥接退出码 ${syncCode}）→ ${syncWhy}，耗时 ${syncElapsedMs} 毫秒`);
      } else {
        log("（MAIL_SYNC=0：只等待 60 秒后重读，不触发发送/接收）");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
        syncOk = false;
      }
      // 必须带上 account：第一次 dump 和二次重读都传了，漏传这次会退回 Outlook 默认存储，
      // 「缓存有没有同步完」的整套判断就落在了另一个邮箱的数据上。
      // 退出码必须查：桥接失败时 DUMP_FILE 还是**上一轮留下的旧文件**，
      // 照读等于把旧数据当成本轮结果发出去（2026-11-30 Astra 审计）。
      const dumpSt = await readInbox(runBridge, ["-Dump", DUMP_FILE, "-Hours", String(hours), "-Max", String(MAX)], { account: MAIN_MAILBOX }, log);
      if (dumpSt !== 0) throw new Error(`重读 Outlook 导出失败（桥接退出码 ${dumpSt}），本次不发送，也不推进窗口`);
      takeMails(readDump());
      let meta1 = readInboxMeta();
      log(`重读完成：这次取到 ${allMails.length} 封邮件（收件箱 ${messages.length} 封；最新：${meta1?.newestSeen || "无"}）`);
      // 同步后还是"没看到更新的邮件"→ 交给 staleVerdict 判断该报警还是只陈述事实。
      // 关键：**安静的收件箱和缓存坏掉在数据上长得一模一样**，所以只有拿到正面证据
      //（同步失败／收件箱倒退／比窗口起点还旧）才在日报里报警，否则只写一条事实提示。
      if (shouldRetryEmptyRead(staleArgs(meta1))) {
        // 最后一次机会：同步"秒回"且缓存一动不动 = 典型的空转（Outlook 刚被拉起来、
        // 还没连上 Exchange，同步对象空跑一圈就报完成 —— 2026-09-28 实测 3 秒）。
        // 数据上它和"今天真的没邮件"一模一样，**唯一的区分手段就是再等一会儿重读一次**。
        // 二次重读是否真的发生过 —— 发生过就必须**重新判一次**（见下面的守卫）
        let rechecked = false;
        if (shouldRecheckAfterSync({ before: meta0, after: meta1, syncWhy, elapsedMs: syncElapsedMs })) {
          const waitSec = Number(process.env.MAIL_SYNC_RECHECK_SECONDS || 20);
          log(`ℹ️ 强制收信只用了 ${Math.round((syncElapsedMs || 0) / 1000)} 秒、缓存却毫无变化，像是空转 —— 等 ${waitSec} 秒后重读一次`);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, waitSec) * 1000);
          const dump2 = await readInbox(runBridge, ["-Dump", DUMP_FILE, "-Hours", String(hours), "-Max", String(MAX)], { account: MAIN_MAILBOX }, log);
          if (dump2 !== 0) throw new Error(`二次重读导出失败（桥接退出码 ${dump2}），本次不发送，也不推进窗口`);
          takeMails(readDump());
          meta1 = readInboxMeta();
          rechecked = true;
          log(`二次重读完成：这次取到 ${allMails.length} 封邮件（收件箱 ${messages.length} 封；最新：${meta1?.newestSeen || "无"}）`);
        }
        // ⚠️ 二次重读可能已经把缓存读活了 —— 那"收件箱没同步完"这个前提就不成立了。
        // 必须**重新判一次**，否则会拿"刚读到的新邮件时间"去写"这次收信后没有更新的邮件"，
        // 日报顶上就出现和正文对着干的怪话：正文列着一堆新邮件，提示却说"没有更新的邮件"。
        // （2026-09-29 12:00 读到 14 封、2026-10-02 10:50 读到 8 封，两次都这么误报过。）
        if (rechecked && !shouldRetryEmptyRead(staleArgs(meta1))) {
          log(`ℹ️ 二次重读已取到更新的邮件（最新：${meta1?.newestSeen || "无"}）—— 收件箱这次确实读到了新邮件，不再提示「没同步完」`);
        } else {
          const v = staleVerdict({
            newestSeenMailAt: meta1?.newestSeen, prevSeenMailAt: readState().lastSeenMailAt,
            since, syncOk, syncWhy, now: new Date().toISOString(),
            contentGap: Number(meta1?.contentGap || 0),
          });
          const when = v.newest ? `${String(v.newest).slice(0, 16).replace("T", " ")} UTC（约 ${v.lagHours} 小时前）` : "未知";
          if (v.level === "warn") {
            const why = v.why === "sync-failed" ? "强制收信没成功"
              : v.why === "sync-timeout" ? "强制收信在 120 秒内没结束"
              : v.why === "not-connected" ? "Outlook 当时还没连上 Exchange（本地缓存可能停在几小时前）"
              : v.why === "dry-run" ? "空跑模式没有强制收信（不是故障，仅供预览）"
              : v.why === "went-backwards" ? "收件箱里的邮件比上次看到的还旧"
              : v.why === "outlook-no-time" ? "Outlook 没给出最新邮件时间"
              : v.why === "cache-incomplete" ? `Outlook 本地缓存比服务器少 ${v.contentGap} 封（正在重新同步，最新那封很新鲜也挡不住这种中段空洞）`
              : "收件箱最新邮件早于要覆盖的起点";
            staleNotice = `${why}，可能还有邮件没读进来（收件箱里最新一封：${when}）。这份日报可能不完整 —— 确认 Outlook 联网后可以重跑一次。`;
            log(`⚠️ ${staleNotice}`);
          } else {
            staleInfo = `这次收信后没有更新的邮件；收件箱里最新一封是 ${when}。`;
            log(`ℹ️ ${staleInfo}`);
          }
        }
      }
    }

    // 读桥接层写的元数据：newestSeen 是"本次真正读到的最新邮件时间"，
    // 决定下一次的窗口起点——读到才算推进，读不到就保持不变（避免缓存没同步完而漏邮件）。
    // 它**只按收件箱算**（桥接层有注释）：垃圾邮件往往比收件箱更新，混进来会把
    // "收件箱其实还没同步完"误判成"确实没有新邮件"，日报就会悄悄缺一段。
    try {
      const meta = JSON.parse(fs.readFileSync(INBOX_META, "utf8"));
      newestSeenMailAt = meta?.newestSeen || null;
      log(`收件箱扫描：本次看了 ${meta?.scanned} 封 / 共 ${meta?.total} 封`
        + (meta?.contentCount != null ? `（服务器说 ${meta.contentCount} 封${Number(meta?.contentGap) > 0 ? `，本地少了 ${meta.contentGap} 封` : "，一致"}）` : "")
        + `；见到的最新邮件：${newestSeenMailAt || "(无)"}`
        + (meta?.extraCount ? `；附加文件夹另取 ${meta.extraCount} 封` : ""));
      if (!newestSeenMailAt) {
        log("注意：本次没读到任何窗口内的邮件。窗口起点将保持不变，下次会重新覆盖这段区间（不会漏邮件）。");
      }
    } catch (e) {
      log(`读取收件箱元数据失败（不影响日报）：${e.message}`);
    }
    // 兜底：元数据缺失但确实读到了邮件 → 用**收件箱**里最新那封作为推进依据，
    // 避免"窗口永不推进 → 每次重复报同一批邮件"。（只用收件箱：窗口推进必须和
    // "缓存有没有同步完"的判定同源，附加文件夹里的邮件不能替收件箱背书。）
    if (!newestSeenMailAt && messages.length) {
      newestSeenMailAt = messages.reduce(
        (acc, m) => (!acc || new Date(m.receivedDateTime) > new Date(acc) ? m.receivedDateTime : acc), null);
      log(`元数据缺失，改用本次读到的最新邮件时间：${newestSeenMailAt}`);
    }
    // 兜底 2（2026-09-29 事故）：**一封都没取到，但缓存里明明有窗口内的邮件** ——
    // 这只可能是导出/解析出了岔子（当时是桥接层把"只有 1 封"写成了裸 JSON 对象，Node 读成空）。
    // 此时 meta.newestSeen 恰恰是那封**没被读到**的邮件，照它推进覆盖点等于把它永久跳过，
    // 所以这里把 newestSeenMailAt 置空：窗口起点保持不变，下次重新覆盖这段区间。
    // takenCount 必须只算**收件箱**（messages）：这个保护防的是"收件箱里有窗口内邮件却没导出来"。
    // 若用 allMails，附加文件夹里恰好有一封指令邮件时 takenCount>0 → 不冻结 →
    // 收件箱里没读到的邮件被覆盖点永久跳过。
    if (shouldHoldWindow({ takenCount: messages.length, newestSeenMailAt, since })) {
      log(`⚠️ 缓存里有窗口内的邮件（最新 ${newestSeenMailAt}）但本次一封都没取到 —— 保留窗口起点不推进，下次重新覆盖`);
      newestSeenMailAt = null;
    }

    // 「待你处理的重要邮件」不靠"已读"判断（用户根本不用标已读），
    // 而是靠一份跨天清单：判为 action 的邮件进清单，只有**回信说"收到/已读/搞定了"**才销掉。
  // 注意：这份"邮件清单"和下面的"待办台账"是两份东西——回执只销邮件，不动任务。
    // （这一段的实际逻辑在下面分档之后执行；这里不再取未读 dump。）
  }

  // 分出"待办指令邮件"：这类邮件是**给你的指令**，不参与正常分档/翻译/日报正文，
  // 只用来更新台账（白名单发件人 + 主题含标记词，两道闸 —— 一点都没放宽）。
  //
  // ⚠️ 必须在 **allMails（收件箱 + 附加文件夹）** 里找，不能用 messages（只有收件箱）：
  // 用户从手机回的指令邮件是外部来信，会被 PolyU 的规则分进「重要」文件夹，
  // 在收件箱里根本不存在 —— 用 messages 就又会"扫到 0 封"（这正是这次要修的事故）。
  // 兜底：万一某个数据源没走 takeMails（不该发生），退回 messages，别让指令识别整段失效。
  const commandPool = allMails.length ? allMails : messages;
  let commandMails = [];
  if (commandPool.length) {
    commandMails = pickCommandMails(commandPool, { from: COMMAND_FROM, markers: COMMAND_MARKERS });
    if (commandMails.length) {
      // 指令邮件一律不进日报正文（保持原行为）：附加文件夹里的本来就已被分出去，
      // 收件箱里的那几封在这里剔掉。
      const ids = new Set(commandMails.map((m) => m.id));
      messages = messages.filter((m) => !ids.has(m.id));
      const fromExtra = commandMails.filter((m) => !isInboxMail(m)).length;
      log(`识别到 ${commandMails.length} 封待办指令邮件（不进入日报正文，只用于更新台账）`
        + (fromExtra ? `，其中 ${fromExtra} 封来自附加文件夹（收件箱外，规则分到「重要/垃圾邮件」那种）` : ""));
    }
  }

  log(`日报收件人: ${TO}${DRY_RUN ? "（dry-run，不会真的发送）" : ""}`);

  // 标准化窗口带来的重叠（今天手动跑过 / 上次跑得晚）→ 靠"已报告名单"过滤，不重复刷屏。
  // 显式 --hours（例如"发送测试日报.cmd"）是手动想看某一段，不做去重；--no-dedupe 可强制关闭。
  const reported = loadReported(now);
  // 去重只在"准点那次"生效（用户 2026-09-21 要求：手动跑要看到当天全部邮件，黄标灰标都在）。
  // 判定：本次运行时刻与配置的每日运行时刻相差 ≤15 分钟 → 认为是准点那次。
  const DAILY_HOUR = Number(process.env.MAIL_DAILY_HOUR || 20);
  const hkParts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", minute: "2-digit", hour12: false }).format(now).split(":");
  const hkMinutes = Number(hkParts[0]) * 60 + Number(hkParts[1]);
  const gap = Math.min(Math.abs(hkMinutes - DAILY_HOUR * 60), 1440 - Math.abs(hkMinutes - DAILY_HOUR * 60));
  const NEAR_SCHEDULED = gap <= 15;
  // 补跑那次就是"迟到的那份准点日报"，去重规则跟准点一致，否则会把白天报过的整批重列一遍。
  const DEDUPE = (NEAR_SCHEDULED || CATCH_UP) && !HOURS_EXPLICIT && !has("--no-dedupe") && !FIXTURE;
  // 要不要把这次**报过的邮件记进"已报告名单"**：只要不是空跑/样例、也不是显式限窗的临时运行，就记。
  // 为什么记录不能只认准点那次：非准点的那次（开机触发 / 手动）也真的把邮件发给你了，
  // 不记的话，到了 20:00 准点那次又会完整重报一遍 —— 2026-10-14 真实发生：18:45 与 20:00
  // 两封日报列的是同一批 20 封。**过滤**仍然只在准点那次做（用户要求：手动跑要看到当天全部邮件）。
  const RECORD = !FIXTURE && !HOURS_EXPLICIT;
  if (!NEAR_SCHEDULED) log("手动运行（不在准点时间）：不去重，会把当天的邮件完整列出来");
  // ⚠️ 这里**先别过滤**：分档必须看"窗口里的全部邮件"。
  // 因为用户可能回信说"把那封黄标改成红标"，而那封往往是上一次已经报过的——
  // 先从窗口里剔掉的话，模型就对不上号了（2026-09-21 真实踩到）。
  // 报告用的"已报过就跳过"挪到分档之后（见下）。
  const windowMails = messages.slice();

  // 台账 + 「待你处理」清单都要读出来：**哪怕今天没有新邮件**，也要把未完成/未处理的带出来
  let todoSection = null;
  const previousRun = readState().lastRunAt || null;
  const ledger = loadLedger();
  // 台账读不出来（文件被删/被写坏/被杀在半路）必须**大声报**，绝不能当成"新用户从零开始"——
  // 那样下一次保存就把空台账覆盖上去了，真数据就此消失（2026-09-21 真实踩过一次）。
  if (ledger._loadError) {
    log(`⚠️ 待办台账读取异常：${ledger._loadError}`);
    log("⚠️ 本次不会覆盖台账文件；原文已留在 .state\\backups\\，可用「恢复台账.cmd」还原。");
  }
  // 「待你处理」清单也要检查读取错误：读坏了就报警并**跳过保存**，
  // 免得拿一份空清单覆盖掉真实数据（台账那边踩过这个坑）。
  const pendingState = loadPendingState();
  let pendingList = pendingState.items;
  let dismissedList = pendingState.dismissed || {};      // 已忽略的邮件（销过的红标不再回来）
  const PENDING_LOAD_ERROR = pendingState.error;
  if (PENDING_LOAD_ERROR) log(`⚠️ 「待你处理」清单读取异常：${PENDING_LOAD_ERROR}`);
  let ledAdded = 0;
  let ledUpdated = 0;

  // 翻译（默认 auto：有 DeepSeek key 就用它；--no-translate 可关掉）
  const PROVIDER = val("--translate", TRANSLATE_PROVIDER);
  const TRANSLATE = !has("--no-translate") && PROVIDER !== "none";
  // 分档方式：llm（默认，把重要性判断交给模型）| rules（只用本地规则）
  const RANKING = (val("--ranking", "llm") || "llm").toLowerCase();

  // 待办指令邮件的处理被挪到**分档 + 带出「待你处理」清单之后**（见下面），原因有两个：
  //   1) 用户可能回信说"把这封黄标改成红标"，那需要先知道今天哪些邮件是黄标；
  //   2) 顺序反过来的话，用户当天回"收到"销掉清单后，本次运行又会把今天的红标邮件重新加回去。
  if (TRANSLATE && messages.length) {
    // 1) 先分档（把"哪封重要"交给 LLM；失败/未命中会自动退回本地规则）
    if (RANKING === "llm") {
      try {
        await rankMessages(messages, { provider: PROVIDER, target: TRANSLATE_TARGET, log });
      } catch (e) {
        log(`分档环节出错，全部退回本地规则：${e.message}`);
      }
    } else {
      log("分档：按你的设置使用本地规则（--ranking rules）。");
    }
  }

  // 分档之后再过滤"已经报过的"：报告不重复，但"今天值得一看"的清单仍然是完整的
  let dedupeSkipped = 0;
  if (DEDUPE && messages.length) {
    const { kept, skipped } = filterUnreported(messages, reported);
    if (skipped) log(`已报告过的邮件跳过 ${skipped} 封（标准窗口与上次重叠，不重复报）`);
    dedupeSkipped = skipped;
    messages = kept;
  }

  // 把今天判为「需要你行动」的邮件记入「待你处理」清单；再把清单里的邮件带出来。
  // 注意：这段**不能**放在 `messages.length` 里面 —— 今天没有新邮件的日子，
  // 「待你处理」的邮件恰恰最需要出现（这正是"重要邮件一直保留"的核心）。
  if (!has("--no-carry-over")) {
      const actionMails = messages.filter((m) => !m.carryOver && PENDING_BUCKETS.includes(effectiveRank(m).bucket) && !dismissedList[m.id]);
      if (WRITE_STATE) {
        const added = addPending(pendingList, actionMails, now);
        pendingList = prunePending(pendingList, now, PENDING_DAYS);
        // 截止日已过的提醒自动撤下（用户 2026-11-02：「到期了也挂着」——
        // 图书馆 10/26 到期那封当时还在天天提醒）。撤下的会进已忽略名单，不会明天再冒出来。
        const exp = expireOverdue(pendingList, dismissedList, now);
        if (exp.gone.length) {
          pendingList = exp.items;
          log(`「待你处理」：${exp.gone.length} 封的截止日已过，自动撤下（${exp.gone.map((i) => String(i.subject || "").slice(0, 24)).join("；")}）`);
        }
        if (PENDING_LOAD_ERROR) log("「待你处理」清单读取异常，本次跳过保存（避免覆盖真数据）。");
        else savePending(pendingList, dismissedList);
        if (added) log(`「待你处理」清单：新增 ${added} 封，现在共 ${pendingList.length} 封`);
      }
      const inWindow = new Set(messages.map((m) => m.id));
      const carried = listPending(pendingList, now)
        .filter((i) => !inWindow.has(i.id))
        .map((i) => toRenderable(i));
      if (carried.length) {
        messages = [...messages, ...carried];
        log(`带出 ${carried.length} 封「待你处理」的邮件（回信写「收到/已读/搞定了」就会销掉；台账里的任务不受影响）`);
      } else {
        log("「待你处理」清单是空的。");
      }
    }

  // 处理待办指令邮件（幂等：已处理过的 id 跳过，重跑不会重复执行）
  let commandSection = null;
  // 本轮处理成功的指令邮件 id：**等台账落盘之后**才写进 processed（见下面的提交点）
  let pendingProcessedList = [];
  if (commandMails.length && !has("--no-command-mails")) {
    const processed = loadProcessed();
    const fresh = commandMails.filter((m) => m.id && !processed.includes(m.id));
    if (!fresh.length) {
      log(`待办指令：${commandMails.length} 封此前已处理过，跳过（幂等保护）`);
    } else {
      // 今天日报里"值得一看"那一档：用户可以回信把其中某封升级成红标
      // 用 windowMails（窗口里的全部邮件）而不是 messages（已过滤）：
      // 用户想升级的那封很可能就是上一次报过的
      const todaysWatch = windowMails.filter((m) => !m.carryOver && effectiveRank(m).bucket === "watch");
      // 与日报里完全一致的编号（按截止日升序、无期限的排后面）——用户会按这个号下指令
      // 编号就是**当天的位次**（1..n）。用户回复的是最近那封日报，
      // 所以真正要对上的是"他回复的那封里的编号" —— 靠解析回信里引用的原文来对齐（见 parseQuotedNumbers）。
      const numbered = openItems(ledger, now, { limit: 200 }).shown.map((t, i) => ({ 序号: i + 1, id: t.key, title: t.title, due: t.due || null }));
      // 老日报补齐编号快照（从 digests/*.md 回填），回信按编号就查得到"那天第 N 条是谁"
      if (WRITE_STATE) ensureDigestIndexes(ledger);
      try {
        const res = await processCommandMails(fresh, {
          ledger, pending: pendingList, watch: todaysWatch, numbered,
          digestIndexOf: (m) => pickDigestIndex(m),
        }, {
          provider: PROVIDER, target: TRANSLATE_TARGET, log, now,
        });
        pendingList = res.pending ?? pendingList;
        dismissedList = res.dismissed ?? dismissedList;
        if (WRITE_STATE) {
          // 只有**真的处理成功**的指令邮件才算已处理；解析失败/没操作的留着下次重试，
          // 否则一次模型抽风或 429 就把用户那条指令永久吞掉（2026-11-29 审计发现）。
          const badIds = new Set(res.failedIds || []);
          const okIds = fresh.filter((m) => !badIds.has(m.id)).map((m) => m.id);
          // 但「签收」必须等台账落盘之后再做（2026-11-30 Astra 审计）：先写 processed
          // 再写 pending/ledger，若后者失败，用户这条指令就永远查不回来了。
          // 这里只暂存，真正的 saveProcessed 挪到 saveLedger 成功之后。
          pendingProcessedList = [...processed, ...okIds];
          if (badIds.size) log(`待办指令：${badIds.size} 封没解析出操作，未记为已处理（下次运行会重试）`);
          if (!PENDING_LOAD_ERROR) savePending(pendingList, dismissedList);
        }
        else log("dry-run：不记录「已处理的指令邮件」，也不写台账/清单。");
        commandSection = { mails: fresh.length, applied: res.applied, failed: res.failed };
        if (todaysWatch.length) log(`待办指令：今天有 ${todaysWatch.length} 封「值得一看」可被升级为红标（回信说"这封改成红标"即可）`);
      } catch (e) {
        log(`待办指令处理出错（不影响日报）：${e.message}`);
      }
    }
  }

  if (TRANSLATE && messages.length) {
    // 2) 翻译（按分档结果挑 action / watch 两档）
    try {
      await addTranslations(messages, { provider: PROVIDER, target: TRANSLATE_TARGET, log });
    } catch (e) {
      log(`翻译环节出错，已跳过（不影响日报）：${e.message}`);
    }
    // 3) 待办提取：一次调用同时产出「👉 要做什么」和台账事项（需要 DeepSeek 这类 LLM）
    if (!has("--no-action-summary")) {
      try {
        const res = await extractTodos(messages.filter((m) => !m.carryOver), {
          provider: PROVIDER,
          target: TRANSLATE_TARGET,
          log,
          buckets: (val("--todo-buckets", "action") || "action").split(",").map((s) => s.trim()).filter(Boolean),
          now,
        });
        const m = mergeItems(ledger, res.items, now);
        ledAdded = m.added;
        ledUpdated = m.updated;
      } catch (e) {
        log(`待办提取环节出错，已跳过（不影响日报）：${e.message}`);
      }
    }
  } else if (!TRANSLATE) {
    log("翻译：已关闭。");
  } else {
    log("今天没有新邮件：跳过翻译与待办提取，但仍会带出未完成的待办。");
  }

  // 不管今天有没有新邮件，都算一次要展示的待办列表
  {
    const { shown, total, hidden } = openItems(ledger, now, { undatedMaxAgeDays: UNDATED_DAYS });
    if (WRITE_STATE && !ledger._loadError) saveLedger(ledger);
    else if (ledger._loadError) log("台账文件读取异常，本次跳过保存（避免用一份不完整的台账覆盖真数据）。");
    else log("dry-run：不写入台账（上面的台账变化只是预览，真实台账未被改动）。");
    // 台账真的落盘之后，才把本轮处理成功的指令邮件「签收」掉。
    // 顺序反了的话（先签收、后落盘），一旦落盘失败，用户那条指令就再也不会被处理了。
    if (WRITE_STATE && pendingProcessedList.length) {
      if (ledger._loadError) {
        log("⚠️ 台账异常，本次不签收指令邮件 —— 下次运行会重新处理它们。");
      } else {
        saveProcessed(pendingProcessedList);
        pendingProcessedList = [];
      }
    }
    todoSection = { shown, total, hidden, added: ledAdded, updated: ledUpdated };
    // 发出去的日报里"第 N 条是谁"必须留底，回信按编号下指令时就查这份快照
    if (WRITE_STATE) saveDigestIndex(hkDate(), shown);
    log(`待办台账：新增 ${ledAdded}，更新 ${ledUpdated}，未完成合计 ${total} 条（本次列出 ${shown.length}${hidden ? `，另有 ${hidden} 条` : ""}）`);
  }

  // 其余邮件：线程归并（纯确定性）+ 一次批量生成中文标签（需要 LLM）
  let compactSection = null;
  if (messages.length) {
    try {
      const parts = restMessages(messages, 12);
      if (parts.rest.length) {
        compactSection = buildCompactItems(parts.rest, { limit: 40 });
        if (TRANSLATE && !has("--no-compact-labels")) {
          await labelCompact(compactSection, { provider: PROVIDER, target: TRANSLATE_TARGET, log });
        }
        log(`其余邮件：${parts.rest.length} 封 → 归并成 ${compactSection.totalItems} 条（其中成组 ${compactSection.groupItems} 组）`);
      }
    } catch (e) {
      log(`清单归并环节出错，已跳过（不影响日报）：${e.message}`);
    }
  }

  // 空跑（--dry-run）另存一个名字，绝不覆盖当天那份**真**存档 —— 见 lib\digest.mjs 的注释。
  const archiveBase = archiveBaseName(hkDate(), { dryRun: DRY_RUN });
  const digest = buildDigest(messages, {
    since: (windowLabel || since).toISOString(), until: now.toISOString(), archiveName: `${archiveBase}.md`,
    todos: todoSection,
    compact: compactSection,
    previousRun,
    commands: commandSection,
    staleNotice,
    staleInfo,
    dedupeSkipped,
  });
  const mdPath = path.join(OUT_DIR, `${archiveBase}.md`);
  const htmlPath = path.join(OUT_DIR, `${archiveBase}.html`);
  fs.writeFileSync(mdPath, digest.markdown, "utf8");
  fs.writeFileSync(htmlPath, digest.html, "utf8");
  log(`本地存档: ${mdPath}`);
  log(`本地存档: ${htmlPath}`);
  log(`主题: ${digest.subject}`);
  log(`统计: ${JSON.stringify(digest.stats)}`);

  // 默认**每天都发**：哪怕没有新邮件、台账也空了，也发一封极短的说明。
  // 为什么改成默认发：2026-09-21 两次运行因为"台账空 + 无新邮件"静默跳过，
  // 用户什么都没收到、完全不知道出了事。宁可多一封说明，也不要静默。
  // 想恢复"安静"行为：--no-send-empty
  const SEND_EMPTY = !has("--no-send-empty");
  const pendingTodos = todoSection?.total || 0;
  // 这一轮是否真的发出了信：发送意图要等报账与窗口都落盘后才删，
  // 所以用一个标志把「已发」这件事带过发送分支（2026-11-30 Astra 审计）。
  let sentThisRun = false;
  if (DRY_RUN) {
    log(FIXTURE ? "dry-run：跳过发送。" : "dry-run：已跳过发送，仅本地存档。");
  } else if (!shouldSend({ totalMails: digest.stats.total, pendingTodos, force: SEND_EMPTY })) {
    // 只有"没有新邮件 且 台账也没有未完成事项"才不发——否则纯粹是噪音
    log("没有新邮件、台账里也没有未完成事项，跳过发送（默认会发，这里是被 --no-send-empty 关掉了）。");
  } else {
    if (digest.stats.total === 0 && pendingTodos) {
      log(`今天没有新邮件，但台账里还有 ${pendingTodos} 项未完成 —— 照常发送待办提醒。`);
    }
    // 主邮箱非空才传 -From：用那个账户发；为空则不传，交给 Outlook 默认发件账户。
    if (MAIN_MAILBOX) log(`发件账户: ${MAIN_MAILBOX}`);
    // 发送意图先落盘（发成功才删）：崩溃在"发出去了但还没记账"之间时，
    // 下次运行能看见这条残留、停下来等人工确认，而不是当成没发过再发一封。
    try {
      fs.writeFileSync(SEND_INTENT_FILE, JSON.stringify({
        at: new Date().toISOString(),
        date: hkDate(),
        to: TO,
        subject: digest.subject,
        archive: path.basename(htmlPath),
        mailCount: messages.length,
        pid: process.pid,
      }, null, 2), "utf8");
    } catch (e) {
      // 意图写不下去就别发：发了之后若崩在记账前，下次没法判断「到底发没发」，
      // 那正是这条防护要防的事（2026-11-30 Astra 审计指出）。
      log(`X 写发送意图失败，本次不发送：${e.message}`);
      markProblem("无法写入发送意图，已跳过发送（避免结果不明导致重复发信）");
      process.exit(4);
    }
    const st = runBridge(["-Send", "-To", TO, "-Subject", digest.subject, "-HtmlFile", htmlPath],
      { from: MAIN_MAILBOX });
    if (st !== 0) {
      // 退出码 6 = Outlook 没连上 Exchange：邮件根本没送出去（2026-11-13 真实事故：
      // 20:00 那次"发送成功"其实卡在发件箱，用户当晚什么都没收到）。
      if (st === 6) fs.unlinkSync(SEND_INTENT_FILE); // guaranteed pre-submit refusal
      const why = st === 7 ? "提交后无法确认已离开发件箱，保留发送意图，禁止自动重发" : st === 6
        ? "Outlook 没连上 Exchange，日报没送出去（邮件被拦在发送前，不会卡在发件箱）"
        : `通过 Outlook 发送日报失败（桥接退出码 ${st}）`;
      log(`发送失败：${why}`);
      markProblem(why);
      notifyFailure({
        reason: why,
        hint: st === 6
          ? "打开经典版 Outlook，等左下角显示「已连接」后重跑：node main-outlook.mjs"
          : "先核对已发送邮件及发件箱，结果不明时请勿重发",
        context: { "本地存档": htmlPath, "详细日志": "logs\\task.log" },
        seconds: NOTIFY_SECONDS,
        log,
      });
      process.exit(3);
    }
    log(`已通过 Outlook 发送日报到 ${TO} | 主题: ${digest.subject}`);
    // 不在这里删意图：要等 markReported 与窗口状态都落盘之后再删。
    // 否则崩在这两者之前，下次既看不到意图、也看不到报账 → 直接重发一遍。
    sentThisRun = true;
    // 报过的邮件**每次正式发送成功之后**才记（不能只记准点那次，见上面 RECORD 的注释）：
    //   · 非准点那次报过的邮件若不入账，20:00 准点那次就会把它们完整重列一遍（2026-10-14 实测）；
    //   · 必须**发成功之后**才记：发送失败时窗口起点不推进、下次要重报，
    //     这时若已经把邮件标成"报过"，重报就会被过滤掉 —— 那批邮件等于被你永久错过。
    if (RECORD) { markReported(reported, messages, now); saveReported(reported, now); }
  }

  if (DRY_RUN) {
    log("dry-run：不更新运行状态（避免正式运行时漏掉这段邮件）。");
  } else {
    const prev = readState();
    const nextStart = nextWindowStart({ since, newestSeenMailAt });
    log(`下次窗口起点 ${nextStart} —— ${newestSeenMailAt ? "按本次读到的最新邮件推进" : "本次未读到邮件，保持原起点（避免漏邮件）"}`);
    writeState({
      lastRunAt: now.toISOString(),
      windowStart: nextStart,
      lastSeenMailAt: newestSeenMailAt || prev.lastSeenMailAt || null,
      lastStats: digest.stats,
      source,
      archived: [path.basename(mdPath), path.basename(htmlPath)],
    });
    clearProblem();
    clearFailureNotice({ log });          // 成功了就清掉桌面上的旧失败提醒
    // 窗口与报账都已落盘，这时才允许删发送意图；到这里崩的概率窗口最小。
    if (sentThisRun) {
      try { fs.unlinkSync(SEND_INTENT_FILE); } catch { /* 已经没有 */ }
      log("发送意图已清除（信已发出、账已记上）。");
    }
  }
  releaseLock(sentThisRun ? "sent" : "skipped",digest.stats.total);
  log("完成。");
}

main().catch((err) => {
  const msg = String(err?.message || err);
  log(`失败: ${msg}`);
  markProblem(msg);
  if (!DRY_RUN) {
    notifyFailure({
      reason: msg,
      hint: "把 logs\\task.log 或 logs\\run.log 发给助手排查",
      context: { "详细日志": "logs\\task.log" },
      seconds: NOTIFY_SECONDS,
      log,
    });
  }
  process.exit(3);
});
