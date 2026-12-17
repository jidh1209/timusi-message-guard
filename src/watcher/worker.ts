import { PARSER_RULES_VERSION } from '../parser/stores.js';
import { parentPort,workerData } from 'node:worker_threads';
import { discoverTeamsDbs } from 'libzaungast/format';
import { Archive } from '../db/archive.js';
import { HistoryEngine } from '../history/history-engine.js';
import { SnapshotReader,readerErrorCode } from '../reader/snapshot.js';
import { TeamsSchemaParser } from '../parser/teams-schema.js';
import { sha256 } from '../parser/normalizer.js';
import type { GuardSettings } from '../model.js';

const archive=new Archive(workerData.database as string),history=new HistoryEngine(archive);
const readers=new Map<string,{reader:SnapshotReader;parser:TeamsSchemaParser}>();
async function handle(request:{command:string;settings:GuardSettings;force?:boolean}):Promise<void>{
  if(request.command==='close'){archive.close();parentPort!.postMessage({type:'closed'});parentPort!.close();return;}
  if(request.command!=='scan')return;
  const results:Record<string,unknown>[]=[],started=Date.now();
  try {
    const candidates=discoverTeamsDbs({override:workerData.sourcePath as string|undefined});
    const active=new Set(candidates.map(c=>c.dir));
    for(const dir of readers.keys())if(!active.has(dir))readers.delete(dir); // release only in-memory copies
    for(const candidate of candidates){
      const sourceId=sha256(candidate.dir.toLowerCase()).slice(0,24),begin=Date.now();
      try {
        let entry=readers.get(candidate.dir);
        if(!entry){entry={reader:new SnapshotReader(candidate.dir),parser:new TeamsSchemaParser()};readers.set(candidate.dir,entry);}
        const capture=await entry.reader.capture(request.force);
        if(!capture){results.push({sourceId,path:candidate.dir,state:'unchanged'});continue;}
        const batch=entry.parser.parse(capture.snapshot,{sourceId,sourcePath:candidate.dir,signature:`${PARSER_RULES_VERSION}:${capture.signature}`,
          observedAt:new Date().toISOString(),copiedBytes:capture.copiedBytes,reusedTables:capture.reusedTables});
        batch.metrics.durationMs=Date.now()-begin;
        const changes=history.ingest(batch,request.settings.deletionConfirmationScans);
        if(!batch.complete)entry.reader.invalidate();
        results.push({sourceId,path:candidate.dir,state:batch.complete?'ok':'schema_error',messages:batch.messages.length,
          issues:batch.issues,warnings:batch.warnings,metrics:batch.metrics,changes});
      }catch(error){
        const code=readerErrorCode(error);
        readers.get(candidate.dir)?.reader.invalidate();history.recordFailure(sourceId,candidate.dir,code,Date.now()-begin);
        results.push({sourceId,path:candidate.dir,state:code==='cache_changed_during_snapshot'?'busy':'error',issues:[code]});
      }
    }
    parentPort!.postMessage({type:'scan',results,durationMs:Date.now()-started,completedAt:new Date().toISOString(),memoryMB:Math.round(process.memoryUsage().rss/1048576)});
  }catch(error){parentPort!.postMessage({type:'error',code:'worker_scan_failed'});}
}
let pipeline=Promise.resolve();
parentPort!.on('message',request=>{pipeline=pipeline.then(()=>handle(request)).catch(()=>{parentPort!.postMessage({type:'error',code:'worker_request_failed'});});});
