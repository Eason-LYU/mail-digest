// 运行锁的守卫（2026-11-29 审计后加）：
// 定时 / 登录补跑 / 手动双击 同时进来会互相覆盖 .state，这条锁保证同一时刻只有一个实例在改状态。
// 关键行为：第二个实例拿不到锁 → 直接退出；僵死锁（进程已死或超时）→ 能接管，不会永久卡死。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock } from "../lib/lock.mjs";

function tmpState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mail-digest-lock-"));
}

test("拿得到锁：第一次成功、第二次失败", () => {
  const dir = tmpState();
  const a = acquireLock(dir, {});
  assert.equal(typeof a, "function", "第一次应该拿到释放函数");
  const b = acquireLock(dir, {});
  assert.equal(b, null, "第二个实例必须拿不到锁");
  a();
  const c = acquireLock(dir, {});
  assert.equal(typeof c, "function", "释放后应该又能拿到");
  c();
});

test("释放是幂等的：重复调用不报错", () => {
  const dir = tmpState();
  const a = acquireLock(dir, {});
  a();
  assert.doesNotThrow(() => a());
});

test("僵死锁（记录里的 pid 不存在）会被接管", () => {
  const dir = tmpState();
  // 造一个"上次的进程已经没了"的锁：pid 用一个几乎不可能存在的值
  fs.writeFileSync(
    path.join(dir, "run.lock"),
    JSON.stringify({ pid: 999999, at: new Date().toISOString() }),
    "utf8",
  );
  const got = acquireLock(dir, {});
  assert.equal(typeof got, "function", "pid 已死应视为僵死锁并接管");
  got();
});

test("超时的锁会被接管（进程还活着也一样）", () => {
  const dir = tmpState();
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();   // 2 小时前
  fs.writeFileSync(path.join(dir, "run.lock"), JSON.stringify({ pid: process.pid, at: old }), "utf8");
  const got = acquireLock(dir, { ttlMs: 30 * 60 * 1000 });
  assert.equal(typeof got, "function", "超过 ttl 就该接管，否则进程一死就永远卡住");
  got();
});

test("释放时不会删掉别人的锁", () => {
  const dir = tmpState();
  const a = acquireLock(dir, {});
  a();
  // 别人接手了
  const b = acquireLock(dir, {});
  assert.equal(typeof b, "function");
  a();                                    // 老实例再释放一次（模拟重复调用）
  assert.ok(fs.existsSync(path.join(dir, "run.lock")), "不能把别人的锁删掉");
  b();
  assert.equal(fs.existsSync(path.join(dir, "run.lock")), false, "自己释放后文件应消失");
});
