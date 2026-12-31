import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GuardSettings } from '../model.js';

const run=promisify(execFile);
const TASKLIST_EXE=path.join(process.env.SystemRoot||'C:\\Windows','System32','tasklist.exe');
export interface GuardState {
  state:'starting'|'guarding'|'waiting'|'db_not_found'|'paused'|'parser_error'|'snapshot_busy'|'demo';
  scanning:boolean; teamsRunning:boolean; lastScanAt:string|null; lastError:string|null;
  lastDurationMs:number; sources:Record<string,unknown>[]; memoryMB:number;
}
// A full cache observation keeps the projected LevelDB tables, the parsed batch and the
// archive's previous message set resident at once. For a 157MB cache with 64k archived
// messages the retained set is ~190MB but the pre-collection peak reaches ~345MB, so the
// previous 384MB ceiling (432MB effective) left under 90MB of slack: one compaction that
// re-parsed many tables in a single scan was enough for V8 to abort the thread with
// ERR_WORKER_OUT_OF_MEMORY, and the guard then stopped archiving until it was restarted.
const WORKER_OLD_GENERATION_MB=768;
const WORKER_YOUNG_GENERATION_MB=32;
// A crashed reader must not leave the guard permanently silent: posting a scan to a dead
// thread is dropped without throwing, so the coordinator would wait for a reply forever.
const RESTART_BACKOFF_MS=[2000,5000,15000,30000,60000];
const RESTART_WINDOW_MS=600000;
// `new Worker` rejects most inherited execArgv flags (NODE_OPTIONS and the test runner
// both add some), and a throw here would take down startup or block a restart. Pass
// through only what the reader needs: node:sqlite's experimental warning suppression.
const workerExecArgv=():string[]=>process.execArgv.filter(a=>/^--disable-warning=/.test(a));
function workerFailureCode(error:unknown):string{
  const raw=String((error as NodeJS.ErrnoException)?.code??'');
  if(!/^[A-Z][A-Z0-9_]{2,60}$/.test(raw))return 'reader_worker_crashed';
  return `reader_worker_${raw.replace(/^ERR_/,'').replace(/^WORKER_/,'').toLowerCase()}`;
}
export class Coordinator {
  private worker!:Worker;
  private generation=0;
  private restarts=0;
  private firstRestartAt=0;
  private restartTimer:NodeJS.Timeout|null=null;
  private timer:NodeJS.Timeout|null=null;
  private debounce:NodeJS.Timeout|null=null;
  private processTimer:NodeJS.Timeout|null=null;
  private watchers=new Map<string,fs.FSWatcher>();
  private pending=false;
  private closed=false;
  private lastRequested=0;
  private lastProcessCheck=0;
  readonly status:GuardState={state:'starting',scanning:false,teamsRunning:false,lastScanAt:null,lastError:null,lastDurationMs:0,sources:[],memoryMB:0};
  constructor(readonly database:string,private settings:GuardSettings,private log:(event:string,meta:Record<string,unknown>)=>void,private readonly sourcePath?:string){
    this.spawn();
    this.startProcessMonitor();
    this.request(true);
  }
  private async refreshClientRunning(force=false):Promise<void>{
    if(this.closed||process.platform!=='win32')return;
    if(!force&&Date.now()-this.lastProcessCheck<=15000)return;
    this.lastProcessCheck=Date.now();
    try{const result=await run(TASKLIST_EXE,['/FI','IMAGENAME eq ms-teams.exe','/FO','CSV','/NH'],{windowsHide:true,timeout:4000});if(!this.closed)this.status.teamsRunning=/"ms-teams\.exe"/i.test(result.stdout);}
    catch{if(!this.closed)this.status.teamsRunning=false;}
  }
  private startProcessMonitor():void{
    if(process.platform!=='win32')return;
    void this.refreshClientRunning(true);
    // Keep client presence detection accurate even while archiving is paused.
    this.processTimer=setInterval(()=>{void this.refreshClientRunning(false);},15000);
    this.processTimer.unref();
  }
  private spawn():void{
    const generation=++this.generation;
    this.worker=new Worker(new URL('./worker.js',import.meta.url),{workerData:{database:this.database,sourcePath:this.sourcePath},resourceLimits:{maxOldGenerationSizeMb:WORKER_OLD_GENERATION_MB,maxYoungGenerationSizeMb:WORKER_YOUNG_GENERATION_MB},execArgv:workerExecArgv()});
    this.worker.on('message',result=>{
      if(generation!==this.generation||result.type==='closed')return;
      this.status.scanning=false;
      if(result.type==='error'){this.status.state='parser_error';this.status.lastError=String(result.code);this.schedule();return;}
      this.status.lastScanAt=result.completedAt;this.status.lastDurationMs=result.durationMs;this.status.memoryMB=result.memoryMB;
      const sources=result.results as Record<string,unknown>[];this.status.sources=sources;
      const error=sources.find(s=>s.state==='error'||s.state==='schema_error');
      const busy=sources.some(s=>s.state==='busy');
      this.status.lastError=error?String((error.issues as string[])[0]):null;
      this.status.state=this.settings.paused?'paused':error?'parser_error':!sources.length?'db_not_found':busy?'snapshot_busy':this.status.teamsRunning?'guarding':'waiting';
      for(const s of sources){
        if(s.state!=='unchanged')this.log('scan',{state:s.state,messages:s.messages,changes:s.changes,durationMs:result.durationMs,issues:s.issues});
        const dir=String(s.path);
        if(!this.watchers.has(dir))try{
          const watcher=fs.watch(dir,{persistent:false},(_event,file)=>{if(file&&(/\.(ldb|log)$/.test(String(file))||String(file)==='CURRENT'))this.request(false);});
          watcher.on('error',()=>{watcher.close();this.watchers.delete(dir);});this.watchers.set(dir,watcher);
        }catch{this.log('watcher_unavailable',{});}
      }
      const active=new Set(sources.map(s=>String(s.path)));
      for(const [dir,w]of this.watchers)if(!active.has(dir)){w.close();this.watchers.delete(dir);}
      this.schedule();if(this.pending){this.pending=false;this.request(false);}
    });
    this.worker.on('error',error=>{if(generation===this.generation)this.fail(workerFailureCode(error));});
    // A worker that exits on its own (OOM terminations surface here too) is just as fatal.
    this.worker.on('exit',()=>{if(generation===this.generation&&!this.closed)this.fail('reader_worker_exited');});
  }
  // Restart the reader thread after a fatal failure so the next scan can archive again.
  private fail(code:string):void{
    if(this.closed)return;
    this.generation++; // ignore any further events from the dead thread
    this.status.scanning=false;this.pending=false;
    this.status.state='parser_error';this.status.lastError=code;
    const now=Date.now();
    if(!this.firstRestartAt||now-this.firstRestartAt>RESTART_WINDOW_MS){this.firstRestartAt=now;this.restarts=0;}
    if(this.restarts>=RESTART_BACKOFF_MS.length){
      this.log('worker_error',{issues:[code,'restart_limit_reached']});
      return; // stay in parser_error; the UI's refresh button can retry via request()
    }
    const delay=RESTART_BACKOFF_MS[this.restarts]!;this.restarts++;
    this.log('worker_error',{issues:[code,`restart_${this.restarts}`]});
    if(this.restartTimer)clearTimeout(this.restartTimer);
    this.restartTimer=setTimeout(()=>{
      this.restartTimer=null;
      if(this.closed)return;
      try{this.spawn();}catch{this.log('worker_error',{issues:['reader_worker_respawn_failed']});return;}
      this.request(false); // a fresh reader has no cached signature, so this re-reads the cache
    },delay);
  }
  private get workerAlive():boolean{return this.worker.threadId>=0;}
  update(settings:GuardSettings):void {
    const wasPaused=this.settings.paused;this.settings=settings;
    if(settings.paused){this.status.state='paused';if(this.timer)clearTimeout(this.timer);if(this.debounce)clearTimeout(this.debounce);this.pending=false;}
    else if(wasPaused)this.request(true);else this.schedule();
  }
  request(force=false):void {
    if(this.closed||this.settings.paused)return;
    // An explicit refresh or unpause is a user-driven retry: give up a dead reader's
    // exhausted restart budget so the guard can come back without restarting the app.
    if(force&&!this.workerAlive&&!this.restartTimer){
      this.restarts=0;this.firstRestartAt=0;
      try{this.spawn();}catch{this.log('worker_error',{issues:['reader_worker_respawn_failed']});return;}
    }
    if(this.status.scanning){this.pending ||= force;return;}
    // Debounce bursts and enforce the configured lower bound between scan starts.
    const delay=force?0:Math.max(300,this.settings.scanIntervalMs-(Date.now()-this.lastRequested));
    if(this.debounce&&!force)return;
    if(this.debounce)clearTimeout(this.debounce);
    this.debounce=setTimeout(()=>{this.debounce=null;void this.scan(force);},delay);
  }
  private async scan(force:boolean):Promise<void>{
    if(this.closed||this.settings.paused||this.status.scanning)return;
    this.status.scanning=true;this.lastRequested=Date.now();
    await this.refreshClientRunning(false);
    if(this.closed)return;
    // Posting to a terminated thread is silently dropped, which would leave scanning
    // stuck true and stop every later request. Treat a dead reader as a failure instead.
    if(!this.workerAlive){this.fail('reader_worker_unavailable');return;}
    this.worker.postMessage({command:'scan',settings:this.settings,force});
  }
  private schedule():void{if(this.timer)clearTimeout(this.timer);if(!this.closed&&!this.settings.paused)this.timer=setTimeout(()=>this.request(false),this.settings.scanIntervalMs);}
  async close():Promise<void>{
    this.closed=true;if(this.timer)clearTimeout(this.timer);if(this.debounce)clearTimeout(this.debounce);
    if(this.restartTimer)clearTimeout(this.restartTimer);if(this.processTimer)clearInterval(this.processTimer);
    for(const w of this.watchers.values())w.close();this.watchers.clear();
    if(!this.workerAlive)return; // already gone: nothing to flush, and 'exit' will never fire
    // Wait for the worker's current transaction, then close its SQLite connection.
    await new Promise<void>(resolve=>{const timeout=setTimeout(()=>{void this.worker.terminate().then(()=>resolve());},15000);this.worker.once('exit',()=>{clearTimeout(timeout);resolve();});this.worker.postMessage({command:'close'});});
  }
}
export function createLogger(dataDir:string):(event:string,meta:Record<string,unknown>)=>void{
  const directory=path.join(dataDir,'logs');fs.mkdirSync(directory,{recursive:true});
  let previous='';
  return(event,meta)=>{
    const key=JSON.stringify([event,meta.state,meta.issues,meta.changes]);if(key===previous&&meta.state!=='ok')return;previous=key;
    // Field allowlist: never log exception stacks, message bodies, identities, or URLs.
    const safe={at:new Date().toISOString(),event,...Object.fromEntries(Object.entries(meta).filter(([k])=>['state','messages','changes','durationMs','issues'].includes(k)))};
    fs.appendFileSync(path.join(directory,`guard-${new Date().toISOString().slice(0,10)}.jsonl`),JSON.stringify(safe)+'\n');
  };
}
