import fs from "node:fs";
import path from "node:path";

// 只重试读取，不重试发送或结果未知的操作。
export async function readInbox(bridge,args,opts,log,delay=2000) {
  const code=bridge(args,opts);
  if (args[0] !== "-Dump" || code !== 2) return code;
  log("Outlook 暂不可用，稍后重试读取一次。");
  await new Promise(resolve=>setTimeout(resolve,delay));
  return bridge(args,opts);
}

export function recordRun(dir,started,result,count,log) {
  const file=path.join(dir,"run-history.json");
  const tmp=file+"."+process.pid+".tmp";
  try {
    let items=[];
    if (fs.existsSync(file)) {
      const raw=fs.readFileSync(file,"utf8");
      try { items=JSON.parse(raw); if (!Array.isArray(items)) throw Error(); }
      catch {
        fs.renameSync(file,file+"."+Date.now()+".broken");
        items=[];
        log("已保留损坏的历史文件并重建运行记录。");
      }
    }
    items.unshift({at:started.toISOString(),seconds:Math.max(0,Math.round((Date.now()-started)/1000)),result,count});
    fs.writeFileSync(tmp,JSON.stringify(items.slice(0,100),null,2));
    fs.renameSync(tmp,file);
  } catch { log("运行历史未更新，不影响日报发送状态。"); }
}
