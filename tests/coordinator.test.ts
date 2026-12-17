import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Coordinator,createLogger} from '../src/watcher/coordinator.js';
import {DEFAULT_SETTINGS} from '../src/model.js';

async function workspace(t:TestContext,name:string){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),`tmg-${name}-`));
  t.after(async()=>{await fs.rm(dir,{recursive:true,force:true});});
  const cache=path.join(dir,'cache');await fs.mkdir(cache);
  await fs.writeFile(path.join(cache,'CURRENT'),'MANIFEST-000001\n');
  await fs.writeFile(path.join(cache,'MANIFEST-000001'),'');
  await fs.writeFile(path.join(cache,'000002.log'),Buffer.alloc(0));
  return {cache,database:path.join(dir,'history.db'),dataDir:dir};
}
const wait=async(predicate:()=>boolean,timeoutMs=30000)=>{
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){if(predicate())return true;await new Promise(r=>setTimeout(r,50));}
  return false;
};

test('a crashed reader thread is restarted and keeps archiving instead of stalling forever',async t=>{
  const {cache,database,dataDir}=await workspace(t,'coordinator-restart');
  const events:{event:string;meta:Record<string,unknown>}[]=[];
  const log=createLogger(dataDir);
  const coordinator=new Coordinator(database,{...DEFAULT_SETTINGS,scanIntervalMs:1000},(event,meta)=>{events.push({event,meta});log(event,meta);},cache);
  try {
    assert.ok(await wait(()=>coordinator.status.lastScanAt!==null),'first scan never completed');
    const firstScanAt=coordinator.status.lastScanAt;

    // Kill the reader the way an out-of-memory termination does: the thread is gone and
    // any scan posted to it is dropped without throwing.
    await (coordinator as unknown as {worker:{terminate():Promise<number>}}).worker.terminate();

    assert.ok(await wait(()=>coordinator.status.state==='parser_error'),'crash was not reported');
    assert.match(String(coordinator.status.lastError),/^reader_worker_/);
    const failure=events.find(e=>e.event==='worker_error');
    assert.ok(failure,'crash was not logged');
    assert.match(JSON.stringify(failure.meta.issues),/restart_1/);

    // The whole point: a later scan still lands, so new messages keep being archived.
    // (This synthetic cache has no Teams object stores, so a healthy scan reports
    // schema_error — what matters is that the reader itself answers again.)
    assert.ok(await wait(()=>coordinator.status.lastScanAt!==null&&coordinator.status.lastScanAt!==firstScanAt),'reader never recovered after the crash');
    assert.equal(coordinator.status.scanning,false);
    assert.equal(coordinator.status.lastError,'teams_message_schema_not_found');
  } finally { await coordinator.close(); }
});

test('closing after the reader is already dead resolves without waiting for a lost exit event',async t=>{
  const {cache,database,dataDir}=await workspace(t,'coordinator-close');
  const log=createLogger(dataDir);
  const coordinator=new Coordinator(database,{...DEFAULT_SETTINGS,paused:true},log,cache);
  await (coordinator as unknown as {worker:{terminate():Promise<number>}}).worker.terminate();
  const started=Date.now();
  await coordinator.close();
  assert.ok(Date.now()-started<5000,'close fell through to the 15s terminate timeout');
});
