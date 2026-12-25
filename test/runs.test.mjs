import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {readInbox,recordRun} from "../lib/runs.mjs";
test("只对 Outlook 不可用重试一次，发送不重试",async()=>{
  for (const [op,code,n] of [["-Dump",2,2],["-Dump",3,1],["-Send",2,1],["-Dump",0,1]]) {
    let calls=0;
    await readInbox(()=>{calls++;return code},[op],{},()=>{},0);
    assert.equal(calls,n);
  }
});
test("仅保留最近 100 次运行",()=>{
  const d=fs.mkdtempSync(path.join(os.tmpdir(),"digest-history-"));
  for(let i=0;i<103;i++) recordRun(d,new Date(),"sent",i,assert.fail);
  const rows=JSON.parse(fs.readFileSync(path.join(d,"run-history.json")));
  assert.equal(rows.length,100); assert.equal(rows[0].count,102);
});

test("损坏历史原样归档后继续记录",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"digest-recovery-"));
 try {
   const file=path.join(dir,"run-history.json");
   fs.writeFileSync(file,"{");
   recordRun(dir,new Date(),"skipped",0,()=>{});
   assert.equal(JSON.parse(fs.readFileSync(file))[0].result,"skipped");
   assert.equal(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith(".broken"))),"utf8"),"{");
 } finally {fs.rmSync(dir,{recursive:true});}
});
