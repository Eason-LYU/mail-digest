// 跨进程运行锁：同一份 .state 目录同时只允许一个实例在跑。
//
// 为什么需要：定时任务、开机补跑、手动双击 可能同时进来；它们都会「读台账 → 改 → 写回」，
// 没有锁时后写的那次会整块覆盖前一次的结果（也出现过同一天两封日报）。
//
// 实现是「创建文件成功即持锁」（O_EXCL），不依赖任何第三方库：
//   · 锁文件里写 pid + 时间，便于排查是谁占着；
//   · 超过 ttlMs 没释放视为僵死（进程被杀、蓝屏），直接接管，避免永远卡住；
//   · 释放时只删自己写入的那份（比对 pid），不会误删后来者的锁。

import fs from "node:fs";
import path from "node:path";

const LOCK_NAME = "run.lock";

/** 读出锁文件内容；读不到/格式坏都返回 null。 */
function readLock(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const v = JSON.parse(raw);
    return {
      pid: Number(v?.pid) || 0,
      at: v?.at ? new Date(v.at) : null,
      host: String(v?.host || ""),
    };
  } catch {
    return null;
  }
}

/**
 * 尝试持锁。成功返回 release()（可重复调用）；失败返回 null。
 * @param {string} stateDir  .state 目录
 * @param {{ttlMs?:number, now?:Date, log?:(s:string)=>void}} [opts]
 */
export function acquireLock(stateDir, { ttlMs = 30 * 60 * 1000, now = new Date(), log = () => {} } = {}) {
  const file = path.join(stateDir, LOCK_NAME);
  fs.mkdirSync(stateDir, { recursive: true });

  const payload = JSON.stringify(
    { pid: process.pid, at: now.toISOString(), host: process.env.COMPUTERNAME || "" },
    null,
    2,
  );

  try {
    fs.writeFileSync(file, payload, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    // 已有锁：判断是不是僵死
    const held = readLock(file);
    const ageMs = held?.at ? now.getTime() - held.at.getTime() : Infinity;
    let alive = false;
    if (held?.pid) {
      try {
        process.kill(held.pid, 0);   // 探测进程是否还在（不真的发信号）
        alive = true;
      } catch (err) {
        alive = err?.code === "EPERM";  // 存在但没权限 → 视为活着
      }
    }
    if (alive && ageMs < ttlMs) {
      log(`已有实例在跑（pid ${held.pid}，${Math.round(ageMs / 60000)} 分钟前开始），本次不重复处理。`);
      return null;
    }
    log(`接管僵死锁（pid ${held?.pid || "?"}，${Number.isFinite(ageMs) ? Math.round(ageMs / 60000) + " 分钟" : "时间未知"}）。`);
    try { fs.unlinkSync(file); } catch { /* 别人先删了也无所谓 */ }
    try {
      fs.writeFileSync(file, payload, { encoding: "utf8", flag: "wx" });
    } catch {
      return null;
    }
  }

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    try {
      const cur = readLock(file);
      if (cur && cur.pid && cur.pid !== process.pid) return;  // 已经不是我们的锁
      fs.unlinkSync(file);
    } catch { /* 文件不在了就算了 */ }
  };
}
