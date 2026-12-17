import { Archive } from './db/archive.js';
import { HistoryEngine } from './history/history-engine.js';
import { normalizeMessage } from './parser/teams-schema.js';
import type { ScanBatch,MessageObservation } from './model.js';
const account='demo-tenant:demo-user',conversation='19:demo-release@thread.v2';
function observation(id:string,body:string,revision:number,options:{sender?:string;deleted?:boolean;edited?:boolean}={}):MessageObservation{
  const result=normalizeMessage({id,conversationId:conversation,creator:`demo:${options.sender??'林晓'}`,imDisplayName:options.sender??'林晓',
    type:'Message',state:1,messageType:'RichText/Html',content:body,version:String(revision),originalArrivalTime:revision-600000,
    properties:{files:'[]',cards:'[]',...(options.edited?{edittime:revision}:{}),...(options.deleted?{deletetime:revision}:{})}},
    {accountId:account,conversationId:conversation,chainKey:id,sequence:revision});
  if(!result)throw new Error('invalid_demo');return result;
}
function demoBatch(messages:MessageObservation[],time:number):ScanBatch{
  return{sourceId:'demo',sourcePath:'synthetic-demo',signature:`demo-${time}`,maxSequence:time,observedAt:new Date(time).toISOString(),complete:true,issues:[],warnings:[],fingerprint:'demo',
    messages,conversations:[{accountId:account,conversationId:conversation,title:'产品发布 · 工作群',kind:'chat',lastActivityAt:new Date(time).toISOString()}],coverage:[],
    metrics:{copiedBytes:0,reusedTables:0,reusedRecords:0,decodedRecords:messages.length,droppedRecords:0,durationMs:0,accounts:1}};
}
export function seedDemo(archive:Archive):void{
  if(Number(archive.stats().messages)>0)return;
  const engine=new HistoryEngine(archive),now=Date.now()-3600000;
  engine.ingest(demoBatch([
    observation('demo-live','今晚 8 点上线。请大家提前 15 分钟确认发布清单。',now),
    observation('demo-2','<p>回归测试已完成，主流程全部通过。</p><p>测试报告放在共享目录，发布前可以再看一遍。</p>',now+5000,{sender:'陈远'}),
    observation('demo-3','<p>会议调整到周三 14:00，请预留时间。</p>',now+15000,{sender:'苏宁'}),
    observation('demo-4','<p>收到，我来负责监控告警。</p>',now+25000,{sender:'周悦'})
  ],now+30000));
  engine.ingest(demoBatch([observation('demo-3','<p>会议调整到周三 15:00，请预留时间。</p>',now+60000,{sender:'苏宁',edited:true})],now+70000));
  engine.ingest(demoBatch([observation('demo-live','今晚 9 点上线。请大家提前 15 分钟确认发布清单。',now+120000,{edited:true})],now+130000));
  engine.ingest(demoBatch([observation('demo-live','',now+180000,{deleted:true})],now+190000));
}
export function applyDemoAction(archive:Archive,action:string):void{
  const time=Date.now();let m:MessageObservation;
  if(action==='delete')m=observation('demo-live','',time,{deleted:true});
  else m=observation('demo-live',action==='restore'?'消息已恢复：今晚 9 点上线。':'更新：今晚 10 点上线，发布清单同步更新。',time,{edited:true});
  new HistoryEngine(archive).ingest(demoBatch([m],time));
}
