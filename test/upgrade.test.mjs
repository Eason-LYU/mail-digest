import {test} from "node:test";
import assert from "node:assert/strict";
import {normalizeDue,markDone} from "../lib/todos.mjs";
import {classify} from "../lib/classify.mjs";
test("跨年、英文和非法截止日",()=>{
 const now=new Date("2026-12-25T12:00:00+08:00");
 assert.equal(normalizeDue("1月5日",now),"2027-01-05");
 assert.equal(normalizeDue("2026年1月5日",now),"2026-01-05");
 assert.equal(normalizeDue("by 6th January 2027",now),"2027-01-06");
 assert.equal(normalizeDue("2027-02-29",now),null);
});
test("不以歧义前缀销账",()=>{
 const ledger={items:["aa","ab"].map(key=>({key,status:"open"}))};
 assert.equal(markDone(ledger,"a"),null);
 assert.equal(markDone(ledger,"aa").status,"done");
});
test("明确回复请求",()=>assert.equal(classify({subject:"[Response Required] Confirm your details",isRead:true}).bucket,"action"));
