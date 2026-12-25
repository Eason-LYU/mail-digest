// 运行锁的守卫（2026-11-29 审计后加）：
// 定时 / 登录补跑 / 手动双击 同时进来会互相覆盖 .state，这条锁保证同一时刻只有一个实例在改状态。
// 关键行为：第二个实例拿不到锁 → 直接退出；僵死锁（确认进程已死）→ 能接管，不会永久卡死。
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

test("活进程持锁时，即使超过 ttl 也不接管（宁可停跑，不可双发）", () => {
  const dir = tmpState();
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();   // 2 小时前
  fs.writeFileSync(path.join(dir, "run.lock"), JSON.stringify({ pid: process.pid, at: old }), "utf8");
  const got = acquireLock(dir, { ttlMs: 30 * 60 * 1000 });
  // 2026-11-30 改：原来会按 ttl 抢，慢跑的一次可能和第二个实例同时发信；
  // 现在活进程一律不抢，要人工确认后删锁。
  assert.equal(got, null, "活进程必须挡住，哪怕它已经跑了很久");
  assert.ok(fs.existsSync(path.join(dir, "run.lock")), "不接管就不能动别人的锁文件");
});

test("锁文件读不出内容时拒绝接管（不猜、不抢）", () => {
  const dir = tmpState();
  fs.writeFileSync(path.join(dir, "run.lock"), "{ 这不是合法 JSON", "utf8");
  const got = acquireLock(dir, {});
  assert.equal(got, null, "读不出内容说明可能正在被创建，不能抢");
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

test("同 PID 的新锁不能被旧 release 删除", () => {
  const dir=tmpState(), file=path.join(dir,"run.lock");
  const release=acquireLock(dir);
  fs.writeFileSync(file, JSON.stringify({pid:process.pid,token:"new"}));
  release();
  assert.equal(JSON.parse(fs.readFileSync(file)).token,"new");
});
test("未知主机、无效 PID 和并发恢复均拒绝接管", () => {
  const dir=tmpState(), file=path.join(dir,"run.lock");
  for (const entry of [{pid:-1},{pid:999999,host:"other-host-invalid"},{}]) {
    fs.writeFileSync(file,JSON.stringify(entry)); assert.equal(acquireLock(dir),null);
  }
  fs.writeFileSync(file,JSON.stringify({pid:999999}));
  fs.writeFileSync(file+".recover","busy");
  assert.equal(acquireLock(dir),null);
});
