import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type Schedule = { label:string; mode:'dry-run'|'repair'; target:string[]; interval:number; duration:number };
type Clock = {now:()=>number; wait:(ms:number)=>Promise<unknown>};
const systemClock: Clock = {now:()=>Date.now(),wait:sleep};
const utc=(ms:number)=>new Date(ms).toISOString();
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export async function overnight(root:string, config:Schedule, scan:(label:string)=>Promise<unknown>, clock:Clock=systemClock) {
  const {label,interval,duration}=config;
  if (!/^[\w-]{1,64}$/.test(label) || ![interval,duration].every(n=>Number.isSafeInteger(n)&&n>=1&&n<=604800) || interval>duration || duration/interval>10000) throw Error('Invalid schedule');
  const id=hash([config.mode,config.target,label]);
  const dir=join(root,id); await mkdir(dir,{recursive:true,mode:0o700});
  // A separate connection holds an OS-released writer lock across waits and activities;
  // the ledger must commit independently of this long-lived transaction.
  const lock=new DatabaseSync(join(dir,'owner.sqlite'));
  let db:DatabaseSync|undefined;
  try {
    lock.exec('BEGIN IMMEDIATE'); db=new DatabaseSync(join(dir,'ledger.sqlite'));
    db.exec(`CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY, config TEXT NOT NULL, start INTEGER NOT NULL, done INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cycles (slot INTEGER PRIMARY KEY, status TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, slot INTEGER);`);
    db.prepare('INSERT OR IGNORE INTO run VALUES (1,?,?,0)').run(JSON.stringify(config),clock.now());
    const run=db.prepare('SELECT * FROM run WHERE id=1').get()!;
    if(run.config!==JSON.stringify(config)) throw Error('Schedule changed; use original settings');
    const start=Number(run.start), end=start+duration*1000, period=interval*1000;
    const event=(kind:string,slot:number|null)=>db!.prepare('INSERT INTO events(at,event,slot) VALUES (?,?,?)').run(utc(clock.now()),kind,slot);
    const tx=(fn:()=>void)=>{db!.exec('BEGIN');try{fn();db!.exec('COMMIT');}catch(e){db!.exec('ROLLBACK');throw e;}};
    if (!run.done) {
      event('scheduler-online',null);
      for (;;) {
        const last=db.prepare('SELECT slot,status FROM cycles ORDER BY slot DESC LIMIT 1').get();
        const resume=last?.status==='running';
        const now=clock.now();
        if (!resume && now>=end) break;
        const next=last?Number(last.slot)+1:0;
        const slot=resume?Number(last.slot):Math.max(next,Math.floor((now-start)/period));
        if(!resume && now<start+slot*period){await clock.wait(Math.min(end,start+slot*period)-now);continue;}
        tx(()=>{if(!resume) db!.prepare("INSERT INTO cycles VALUES (?,'running',NULL)").run(slot);event(resume?'cycle-resumed':'cycle-started',slot);});
        let status='completed', result:string|null=null;
        try {result=JSON.stringify(await scan(hash([id,slot])));if(result===undefined)throw Error();}
        catch {status='failed';result=null;}
        tx(()=>{db!.prepare('UPDATE cycles SET status=?,result=? WHERE slot=?').run(status,result,slot);event('cycle-'+status,slot);});
      }
      tx(()=>{db!.exec('UPDATE run SET done=1');event('schedule-closed',null);});
    }
    const cycles=db.prepare('SELECT * FROM cycles ORDER BY slot').all().map(c=>({...c,result:c.result===null?null:JSON.parse(String(c.result))}));
    const events=db.prepare('SELECT * FROM events ORDER BY seq').all();
    const issues=new Set<string>(), verified=new Set<string>(), drafts=new Set<string>();
    for(const {result} of cycles){
      for(const d of result?.decisions??result?.issues??[]){
        issues.add(d.issueId);
        if(d.status==='pending-review' && d.analysisId && d.url){verified.add(d.issueId);drafts.add(d.url);}
      }
    }
    const closedAt=String(events.at(-1)!.at);
    const report={id,config,startedAt:utc(start),deadline:utc(end),closedAt,elapsedMs:Date.parse(closedAt)-start,uniqueIssues:issues.size,verifiedFixes:verified.size,pendingReview:[...drafts],schedulerStarts:events.filter(e=>e.event==='scheduler-online').length,recoveredCycles:events.filter(e=>e.event==='cycle-resumed').length,missedSlots:Math.ceil(duration/interval)-cycles.length,failedCycles:cycles.filter(c=>c.status==='failed').length,cycles};
    for(const [name,text] of [['events.jsonl',events.map(e=>JSON.stringify(e)).join('\n')],['morning.json',JSON.stringify(report,null,2)]]) {
      const file=join(dir,name);await writeFile(file+'.tmp',text+'\n',{mode:0o600});await rename(file+'.tmp',file);
    }
    return report;
  } finally {try{db?.close();}finally{lock.close();}}
}
