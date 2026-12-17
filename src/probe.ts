import { discoverTeamsDbs } from 'libzaungast/format';
import { SnapshotReader } from './reader/snapshot.js';
import { TeamsSchemaParser } from './parser/teams-schema.js';
import { sha256 } from './parser/normalizer.js';

async function main():Promise<void>{
  const index=process.argv.indexOf('--source');
  const candidates=discoverTeamsDbs({override:index>=0?process.argv[index+1]:undefined});
  if(!candidates.length)throw new Error('teams_database_not_found');
  for(const candidate of candidates){
    const reader=new SnapshotReader(candidate.dir),parser=new TeamsSchemaParser();
    const results:Record<string,unknown>[]=[];
    for(let n=0;n<2;n++){
      const start=Date.now(),copy=await reader.capture(true);
      if(!copy)throw new Error('missing_forced_snapshot');
      const batch=parser.parse(copy.snapshot,{sourceId:sha256(candidate.dir.toLowerCase()).slice(0,24),sourcePath:candidate.dir,
        signature:copy.signature,observedAt:new Date().toISOString(),copiedBytes:copy.copiedBytes,reusedTables:copy.reusedTables});
      results.push({round:n+1,healthy:batch.complete,issues:batch.issues,warnings:batch.warnings,fingerprint:batch.fingerprint,
        messages:batch.messages.length,conversations:batch.conversations.length,
        editedMarkers:batch.messages.filter(m=>m.editedAt).length,deletionMarkers:batch.messages.filter(m=>m.deleted).length,
        ...batch.metrics,totalDurationMs:Date.now()-start});
      if(!batch.complete)process.exitCode=1;
    }
    process.stdout.write(JSON.stringify({source:candidate.dir,readOnly:true,rawMessagesExported:false,results},null,2)+'\n');
  }
}
main().catch(error=>{process.stderr.write(`Probe failed: ${/^[a-z_]{3,90}$/.test(error.message)?error.message:'cache_read_failed'}\n`);process.exitCode=1;});
