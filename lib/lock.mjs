// 跨进程运行锁：同一份 .state 目录同时只允许一个实例在跑。
//
// 为什么需要：定时任务、开机补跑、手动双击 可能同时进来；它们都会「读台账 → 改 → 写回」，
// 没有锁时后写的那次会整块覆盖前一次的结果（也出现过同一天两封日报）。
//
// 实现是「创建文件成功即持锁」（O_EXCL），不依赖任何第三方库：
//   · 锁文件里写 pid + 时间，便于排查是谁占着；
//   · 只接管确认已退出的本机进程，超时只提醒；
//   · 释放时只删自己写入的那份（比对持锁标识），不会误删后来者的锁。

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOCK_NAME = "run.lock";

/** 读出锁文件内容；读不到/格式坏都返回 null。 */
function readLock(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const v = JSON.parse(raw);
    return {
      pid: v?.pid, token: v?.token,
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

  const token = randomUUID();
  const payload = JSON.stringify(
    { token, pid: process.pid, at: now.toISOString(), host: process.env.COMPUTERNAME || "" },
    null,
    2,
  );

  try {
    fs.writeFileSync(file, payload, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    // 已有锁：先判断它是不是还活着。
    // 2026-11-30 Astra 审计：原来「活进程 + 超过 ttl」也会被接管，慢跑的一次（比如 Outlook
    // 卡在 COM 上）就可能和第二个实例同时发信；所以现在改成**活进程一律不抢**。
    let held = readLock(file);
    if (!held) {
      // 读不出内容多半是对方刚创建、还没写完：等一小会儿再读一次，别急着抢。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      held = readLock(file);
    }
    if (!held) {
      log("锁文件存在但读不出内容（可能正被别人创建）。本次不接管，直接退出以免双实例。");
      return null;
    }

    if (!Number.isSafeInteger(held.pid) || held.pid <= 0 || held.pid > 2147483647 ||
        (held.host && held.host.toLowerCase() !== (process.env.COMPUTERNAME || "").toLowerCase())) {
      log("锁标识无效或来自其他主机，暂停运行。"); return null;
    }
    const ageMs = held.at ? now.getTime() - held.at.getTime() : Infinity;
    const ageText = Number.isFinite(ageMs) ? `${Math.round(ageMs / 60000)} 分钟` : "时间未知";
    let alive = false;
    if (held.pid) {
      try {
        process.kill(held.pid, 0);   // 探测进程是否还在（不真的发信号）
        alive = true;
      } catch (err) {
        alive = err?.code !== "ESRCH";  // 存在但没权限 → 视为活着
      }
    }

    if (alive) {
      log(`已有实例在跑（pid ${held.pid}，${ageText}前开始），本次不重复处理。`);
      if (Number.isFinite(ageMs) && ageMs > ttlMs) {
        log(`  注意：它已经跑了 ${ageText}，超过 ${Math.round(ttlMs / 60000)} 分钟阈值，但仍按「活着」处理。`);
        log("  如果确认它其实卡死/已经不在，请手动删掉 .state\\run.lock 再重跑。");
      }
      return null;
    }

    // pid 已死（或锁里没有 pid）→ 这才是真僵死锁，可以接管。
    // 同时发现死进程的两个实例必须串行复核，避免删掉刚接管的新锁。
    const guard = file + ".recover";
    try { fs.writeFileSync(guard, token, { flag: "wx" }); }
    catch (err) {
      if (err.code !== "EEXIST") throw err;
      log("已有锁恢复任务，请检查 run.lock.recover"); return null;
    }
    try {
      const current = readLock(file);
      if (!current || current.pid !== held.pid || current.token !== held.token ||
          current.host !== held.host || String(current.at) !== String(held.at)) return null;
      fs.unlinkSync(file);
      fs.writeFileSync(file, payload, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if (!["ENOENT","EEXIST"].includes(err.code)) throw err;
      return null;
    } finally { fs.unlinkSync(guard); }
  }
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    try {
      const cur = readLock(file);
      if (cur?.token !== token) return;  // 已经不是我们的锁
      fs.unlinkSync(file);
    } catch { /* 文件不在了就算了 */ }
  };
}
