// 统计窗口的推进逻辑（纯函数，可测试）
//
// 两件事必须同时成立：
//
// 1) **窗口要标准化**：每天的报告覆盖「前一天 20:00 → 本次运行」。
//    日程任务是每天 20:00 跑，所以正常就是「前一天 20:00 → 今天 20:00」这 24 小时；
//    如果这次跑晚了（比如 20:30 才跑），窗口**一直延伸到最新那封邮件**，不会只到 20:00 就截断。
//
// 2) **一封邮件都不许漏**：桥接层读的是 Outlook 本地缓存（OST）。如果运行那一刻缓存还没同步完
//    （刚开机、Outlook 正在首次同步），就会"读到 0 封"。这种情况下**绝不能**把覆盖点推进到"现在"，
//    否则那批其实已到达、只是还没同步的邮件就永久跳过了。
//
// 所以维护一个"覆盖点"（watermark）：它只会随**真正读到的最新邮件**前进，
// 读到 0 封时原地不动。窗口起点 = 标准起点 与 覆盖点 之间的**安全取值**（见 computeSince 注释）。

/** 香港时间当天（或某天）的 anchorHour 点：+08:00 无夏令时，直接按固定偏移算 */
function anchorOf(now, anchorHour = 20) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const hh = String(anchorHour).padStart(2, "0");
  return new Date(Date.parse(`${day}T${hh}:00:00+08:00`));
}

/**
 * 标准窗口起点 = （香港时间"今天"的 20:00）− 24 小时。
 * 例：本次运行在 9/21 20:00 或 9/21 20:30 → 起点都是 9/20 20:00；
 *     本次运行在 9/21 09:00（提前手动跑）→ 起点仍是 9/20 20:00。
 */
export function standardWindowStart(now = new Date(), { anchorHour = 20 } = {}) {
  return new Date(anchorOf(now, anchorHour).getTime() - 24 * 3600 * 1000);
}

/**
 * 计划任务（`--scheduled`）这一次该不该跳过发送。
 *
 * 2026-12-09 真实事故：20:00 机器没开机 →
 *   ① 登录补跑任务在登录后 5 分钟发了一封（21:56）；
 *   ② Daily 任务开着 StartWhenAvailable，Windows 一有空就把"错过的 20:00"再补跑一次（21:58）。
 * 两套机制都在补同一天，于是同一天两封。规则：计划任务触发的运行，只要**今天已经成功发过**就不发。
 * 手动运行不带 --scheduled，仍然随时可以重跑。
 *
 * @param {string|null} lastRunAt 上次成功发送时间（.state/last-run.json）
 */
export function shouldSkipScheduledDuplicate({ lastRunAt = null, now = new Date(), scheduled = false, force = false } = {}) {
  if (!scheduled || force) return false;
  if (!lastRunAt) return false;                       // 从没发过 → 该发
  const t = Date.parse(lastRunAt);
  if (Number.isNaN(t)) return false;                  // 状态读不出来 → 不拦
  const fmt = (d) => new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
  return fmt(new Date(t)) === fmt(now);               // 同一天（香港时间）
}

/**
 * 登录补跑（`--catch-up`）到底该不该真跑。
 *
 * 只在「最近一个 20:00 之后还没成功发过」时才补，否则静默退出。
 * 2026-10-23 真实事故：任务的登录触发器无条件补跑 —— 19:22 登录立刻发一封（13 封那批），
 * 20:00 定时器再发一封（新增 10 封），同一天两封，Gmail 里看着像重复发送。
 *
 * @param {string|null} lastRunAt 上一次成功运行的时间（.state/last-run.json）
 */
export function shouldCatchUp({ lastRunAt = null, now = new Date(), anchorHour = 20 } = {}) {
  const todayAnchor = anchorOf(now, anchorHour).getTime();
  // 最近一个"该发日报的时刻"：今天 20:00 还没到，就是昨天 20:00
  const boundary = now.getTime() >= todayAnchor ? todayAnchor : todayAnchor - DAY;
  if (!lastRunAt) return true;          // 从没跑过（或状态被清）：补一次
  const t = Date.parse(lastRunAt);
  if (Number.isNaN(t)) return true;     // 状态读不出来：宁可补一次，也别静默漏掉一天
  return t < boundary;
}

const DAY = 24 * 3600 * 1000;

/**
 * 决定本次要读的起点。
 *
 * @param {object} p
 * @param {string|null} p.windowStart    上次记录的"覆盖点"（读到的最新邮件 +1 秒；0 封时不推进）
 * @param {string|null} p.lastSeenMailAt 上次真正读到的最新邮件时间（兜底用）
 * @param {string|null} p.lastRunAt      上次运行时间（兜底用）
 * @param {number} p.hours               默认回溯小时数（没有历史/超过上限时用）
 * @param {number} p.floorDays           最多回溯天数（防止一次补出一个月）
 * @param {boolean} p.explicitHours      命令行是否显式给了 --hours（给了就以它为准）
 * @param {number} p.anchorHour          锚点小时（默认 20 = 晚上 8 点）
 * @param {Date} p.now
 */
export function computeSince({
  windowStart, lastSeenMailAt, lastRunAt, hours = 24, floorDays = 7,
  explicitHours = false, anchorHour = 20, now = new Date(),
} = {}) {
  const floor = new Date(now.getTime() - floorDays * DAY);
  const byHours = new Date(now.getTime() - hours * 3600 * 1000);

  if (explicitHours) { const s = standardWindowStart(now, { anchorHour }); return { since: byHours, labelStart: byHours, why: "--hours 显式指定", standard: s }; }

  const standard = standardWindowStart(now, { anchorHour });   // 前一天 20:00

  // 覆盖点：优先用 windowStart（已经实现"0 封不推进"），其次是"上次见到的最新邮件 +1 秒"，最后是上次运行时间
  let mark = null;
  for (const [iso, plus1s] of [[windowStart, false], [lastSeenMailAt, true], [lastRunAt, false]]) {
    if (!iso) continue;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) continue;
    mark = plus1s ? new Date(d.getTime() + 1000) : d;
    break;
  }

  if (!mark) return { since: standard, labelStart: standard, why: "无历史记录，用标准窗口（前一天 20:00 起）", standard };

  if (mark < floor) {
    // 记录太旧：从"回溯上限"补起，既不会漏掉这一段，也不会一次补出一个月
    return { since: floor, labelStart: floor, why: `历史记录超过 ${floorDays} 天上限，从上限补起`, standard };
  }

  // 起点取"标准窗口起点"和"已覆盖点"里**更早**的那个：
  //   - 覆盖点在标准起点之后（今天手动跑过）→ 用标准起点（要的就是标准那一天）
  //   - 覆盖点在标准起点之前（那天没读到邮件/关机）→ 用覆盖点（宁可多带一段，也绝不漏）
  // 由此产生的少量重叠，由 lib/reported.mjs 的"已报告名单"过滤掉，不会重复刷屏。
  const since = mark < standard ? mark : standard;

  // 显示用的窗口起点：差得不多（2 小时内）就按标准 20:00 显示，读起来才是稳定的"那一天"；
  // 差得多说明真的补了一段（关机/长期没邮件），这时如实显示真实起点，免得报告里的邮件
  // 落在标题窗口之外，看着莫名其妙。
  const labelStart = standard.getTime() - since.getTime() <= 2 * 3600 * 1000 ? standard : since;

  // 补一段时的理由必须**说实话**：上次运行确实跑过（只是那之后没有更新的邮件）≠「整天没跑」。
  // 2026-10-02 实测：10/01 20:00 正常跑过，只是覆盖点停在 10/01 09:59（之后收件箱没有更新），
  // 旧文案却断言"中间有整天没跑过" —— 看日志的人会以为任务漏跑了。
  const prevRunMs = Date.parse(lastRunAt || "");
  const ranAfterStandard = !Number.isNaN(prevRunMs) && prevRunMs >= standard.getTime();

  const why = since.getTime() === standard.getTime()
    ? `标准窗口（前一天 ${String(anchorHour).padStart(2, "0")}:00 起）`
    : labelStart.getTime() === standard.getTime()
      ? `标准窗口（前一天 ${String(anchorHour).padStart(2, "0")}:00 起；为确保不漏，实际从 ${since.toISOString()} 起读）`
      : ranAfterStandard
        ? `上次运行（${new Date(prevRunMs).toISOString()}）之后收件箱没有更新的邮件，覆盖点停在 ${since.toISOString()}；仍从那里补起，避免漏邮件`
        : `上次只覆盖到 ${since.toISOString()}（中间有整天没跑过），从那里补起，避免漏邮件`;

  return { since, labelStart, why, standard };
}

/**
 * 本次运行之后，下次的"覆盖点"应该是什么。
 * - 读到了邮件 → 推进到"最新那封 + 1 秒"（避免重复读同一封）
 * - 一封都没读到 → **保持不变**（这样缓存没同步完也不会漏邮件）
 */
export function nextWindowStart({ since, newestSeenMailAt }) {
  if (newestSeenMailAt) {
    const d = new Date(newestSeenMailAt);
    // 绝不倒退：缓存没同步完时，见到的最新邮件可能比已覆盖点还旧，
    // 照它推进会把窗口拉回去、重复报旧邮件（2026-09-23 差点发生）。
    if (!Number.isNaN(d.getTime())) {
      const floor = Date.parse(since || "");
      const next = d.getTime() + 1000;
      return new Date(Number.isNaN(floor) ? next : Math.max(next, floor)).toISOString();
    }
  }
  return new Date(since).toISOString();
}

/**
 * 强制收信**之后**还是没看到更新的邮件：这是"缓存坏了"还是"今天真的没邮件"？
 *
 * 两者在数据上几乎一模一样：收件箱最新一封还是上次那封、总数也没变
 *（2026-09-23 13:25 实测：缓存冻结时连 Items.Count 都冻住了 —— 9/22 21:20 和
 * 9/23 13:25 都是"共 1895 封、最新 9/22 20:53"）。所以**不能**凭"看起来很旧"就报警，
 * 否则每个安静的周末都会误报 —— 那正是用户最烦的那种假警报。
 *
 * 只有拿到**正面证据**才升级成警告（warn）：
 *   0) 桥接层明确给出了没同步成的原因（syncWhy：not-connected / sync-timeout）→ 直接采纳
 *      （2026-09-28 事故：Outlook 冷启动没连上 Exchange，同步空转 3 秒就"完成"）；
 *   1) 刚强制收过信，但同步失败/超时 → 我们确知它没同步成；
 *   2) 收件箱"倒退"了：见到的最新邮件比上次已经处理过的最新邮件还旧；
 *   3) 收件箱里最新的邮件居然早于窗口起点（连已覆盖的都没了）。
 * 其余情况只给一条**陈述事实**的提示（info），不喊狼来了：
 *   "收信后仍没有更新的邮件；收件箱里最新一封是 X（N 小时前）"。
 */
export function staleVerdict({ newestSeenMailAt = null, prevSeenMailAt = null, coveragePoint = null, since = null, syncOk = true, syncWhy = null, now = null, contentGap = 0 } = {}) {
  const tn = Date.parse(newestSeenMailAt || "");
  if (Number.isNaN(tn)) {
    return { level: "warn", why: "outlook-no-time", newest: null, lagHours: null };
  }
  const lagHours = Math.max(0, Math.round(((Date.parse(now || "") || Date.now()) - tn) / 3600000));
  const base = { newest: newestSeenMailAt, lagHours };
  // 知道**为什么**没同步成时直接采纳，措辞比笼统的 sync-failed 精确得多：
  //   sync-timeout  = 强制收信 120 秒没结束
  //   not-connected = Outlook 当时压根没连上 Exchange（冷启动最常见，见桥接层 -Sync 的连接等待）
  if (syncWhy) return { ...base, level: "warn", why: syncWhy };
  if (!syncOk) return { ...base, level: "warn", why: "sync-failed" };
  const tp = Date.parse(prevSeenMailAt || "");
  if (!Number.isNaN(tp) && tn < tp) return { ...base, level: "warn", why: "went-backwards" };
  const ts = Date.parse(since || "");
  // ⚠️ 必须留 2 分钟容差：窗口起点 = 上次最新邮件 +1 秒，所以"安静"时 tn 永远比 since 早这 1 秒。
  // 不留容差会把每个安静的日子都报成"邮件可能没读全"（2026-09-24 08:02 登录补跑实测误报）。
  if (!Number.isNaN(ts) && ts - tn > 120000) return { ...base, level: "warn", why: "older-than-window" };
  // 「本地缓存有洞」：服务器说文件夹里有 N 条，本地却少了 contentGap 条（见桥接层 0x36020003 的注释）。
  // 这是**正面证据** —— 邮件确实不在本地，而"最新那封很新鲜"完全挡不住这种**中段空洞**
  //（2026-10-09 实测：少了 14 封、含用户 13:35 的指令邮件，日报照发不误、指令没人执行）。
  if (Number(contentGap) > 0) return { ...base, level: "warn", why: "cache-incomplete", contentGap: Number(contentGap) };
  return { ...base, level: "info", why: "quiet-after-sync" };
}

/**
 * 收件箱看起来"没同步完"时，要不要强制收一次信再重读？（只决定**动作**，不决定措辞）
 *
 * 为什么需要：Outlook 读的是**本地缓存**。20:00 触发时 Outlook 常常还没启动
 * （脚本会把它拉起来），这时缓存可能只同步到几小时前 —— 于是"取到 0 封"。
 * 2026-09-22 真实发生：收件箱总数一天涨了 130 多封，脚本却报"今天没有新邮件"。
 * 2026-09-23 13:25 又发生一次：缓存停在前一天 20:53，当天一整天的邮件都没进来。
 *
 * 注意：这里判"可疑"是**故意的宽松** —— 可疑就收一次信（几秒钟的事），
 * 但绝不等于要在日报里报警（报警由 staleVerdict 决定，需要正面证据）。
 */
export function shouldRetryEmptyRead({ count = 0, newestSeenMailAt = null, since = null, coveragePoint = null, now = null, maxLagHours = 6, contentGap = 0 } = {}) {
  // 【零号信号·最确凿】桥接层报"本地缓存比服务器少了 N 条"：邮件确实不在本地，
  // 这是**中段空洞** —— "最新那封很新鲜"、"总数没倒退"这些信号全都挡不住它
  //（2026-10-09 实测：少了 14 封、含用户 13:35 的指令邮件，日报照发，指令没人执行）。
  if (Number(contentGap) > 0) return true;
  // 【最硬的信号】缓存"倒退"：这次见到的最新邮件，**没有超过上次已经覆盖到的位置**
  // → 收件箱在系统眼里倒退了，只可能是本地缓存没同步完。
  // 2026-09-23 13:47 实测：上次覆盖到 04:39:52.269Z，这次见到的最新邮件是 04:39:51.269Z
  // —— 就差这 1 秒，而那 19 封（含用户刚发的回信）确实还没进缓存。
  // 所以这里**故意不留容差**：安静的时候确实会多跑一次同步，但漏一封邮件的代价大得多。
  // （2026-09-23 13:25 就是反例：缓存只同步到前一天 20:53，却报了"0 封新邮件"。）
  const tc = Date.parse(coveragePoint || "");
  const tn = Date.parse(newestSeenMailAt || "");
  if (Number.isNaN(tn)) return true;              // 连"见到的最新邮件"都没有 → 更像没同步完
  if (!Number.isNaN(tc) && tn < tc) return true;
  // 【第二条线】收件箱里最新邮件落后"现在"太久：邮件每天都在来，缓存不可能半天不动。
  // 这条能抓住"覆盖点本身也在缓存后面"的情况（13:25 那种：覆盖点=20:53，缓存=20:53，
  // 看起来一致，其实整个收件箱都停在 16 小时前）。
  const tw = Date.parse(now || "") || Date.now();
  if (tw - tn > maxLagHours * 3600 * 1000) return true;
  if (count > 0) return false;                    // 读到了、又不陈旧，就不用重试
  if (!since) return true;                        // 没有窗口起点（很少见）也值得重读一次
  return false;
}

/**
 * 强制收信之后：要不要"再等一会儿重读一次"？
 *
 * 为什么需要（2026-09-28 真实事故）：Outlook 冷启动、还没连上 Exchange 时，
 * 同步对象会**空转**并在 3 秒内报告"完成" —— 缓存一动不动，程序于是得出
 * "收信后确实没有更新的邮件"，日报就发了"无新邮件"，而服务器上躺着两天的新邮件。
 * 那次三条报警线全都判不出来：缓存冻结的位置**恰好等于覆盖点**（就差程序自己加的 1 秒），
 * 收件箱没倒退、也不早于窗口起点 —— 数据上它和"今天真的没邮件"一模一样。
 *
 * 唯一能区分二者的，是**同步的耗时**：空转快得像没干活（几秒），
 * 而真下载了东西的同步要么耗时更长，要么缓存的总数/最新邮件会变。
 * 所以：同步报成功 + 耗时短得可疑 + 缓存完全没动 → 再等一会儿重读一次。
 *
 * 代价可控：调用方只在"读到的结果已经可疑"的分支里调它（外面由 shouldRetryEmptyRead 守着），
 * 安静的收件箱因此只是偶尔多等十几秒，不会误报、也不会写错日报。
 */
export function shouldRecheckAfterSync({ before = null, after = null, syncWhy = null, elapsedMs = null, minElapsedMs = 5000 } = {}) {
  // 同步本身就报了错（超时 / 没连上 / 其他失败）→ 日报里已经会报警，重读也是白读
  if (syncWhy) return false;
  // 没有耗时数据 → 不下判断（宁可少等一次，也不要凭空拖慢每一天）
  // 注意 Number(null) === 0、Number(undefined) === NaN：null/undefined 必须当"没数据"，
  // 否则 null 会被当成"耗时 0 毫秒"，反而变成最像空转的那一档。
  if (elapsedMs === null || elapsedMs === undefined) return false;
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms)) return false;
  // 同步耗时正常及以上 → 认为它确实干了活
  if (ms >= minElapsedMs) return false;
  // 缓存"动了"（总数变了，或最新邮件时间前进了）→ 已经读到东西，不用再等
  const tn = Date.parse(before?.newestSeen || "");
  const an = Date.parse(after?.newestSeen || "");
  const tc = Number(before?.total);
  const ac = Number(after?.total);
  const countMoved = Number.isFinite(tc) && Number.isFinite(ac) && tc !== ac;
  const newestMoved = Number.isFinite(tn) && Number.isFinite(an) && an > tn;
  if (countMoved || newestMoved) return false;
  return true;
}

/**
 * 一封都没读到、但缓存里的最新邮件却落在窗口内 —— 要不要**冻结覆盖点**？
 *
 * 这两种事实本该矛盾：窗口内的邮件一定会被导出。真出现这种组合，只可能是导出/解析出了岔子
 * （2026-09-29 真实事故：桥接层把"窗口里只有 1 封"写成了裸 JSON 对象，Node 侧读成空数组）。
 * 而 meta 里的 newestSeen 恰恰就是那封**没被读到**的邮件 —— 照它推进覆盖点，等于把它永久跳过。
 *
 * 返回 true 时调用方必须把 newestSeenMailAt 置空：窗口起点保持不变，下次重新覆盖这段区间。
 * 正常日子不会误报：确实没新邮件时，缓存里的最新邮件一定早于窗口起点（覆盖点已经推过它了）。
 */
export function shouldHoldWindow({ takenCount = 0, newestSeenMailAt = null, since = null } = {}) {
  if (takenCount > 0) return false;
  const tn = Date.parse(newestSeenMailAt || "");
  const ts = Date.parse(since || "");
  if (Number.isNaN(tn) || Number.isNaN(ts)) return false;
  return tn > ts;
}