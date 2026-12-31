const $=selector=>document.querySelector(selector);
const fragment=new URLSearchParams(location.hash.slice(1));
const initialCode=fragment.get('code')||'';
const initialView=fragment.get('view')||'';
let token=fragment.get('token')||sessionStorage.getItem('tmg-token')||'';
if(location.hash){if(fragment.get('token'))sessionStorage.setItem('tmg-token',token);history.replaceState(null,'',location.pathname);}
let state={filter:'all',query:'',account:'',conversation:'',dateFrom:'',dateTo:'',items:[],total:0,selected:null,settings:{paused:false},demo:false,conversations:[]};
let searchTimer,toastTimer,requestNumber=0,lastStats='',initialized=false;
let exportParams=null,exportController=null;
const labels={all:'全部消息',history:'多个版本',deleted:'已删除 / 撤回',uncertain:'状态待确认'};
const states={starting:['正在读取缓存','首次扫描可能需要 10 秒。'],guarding:['正在保护','客户端的新变化会自动保存在本机。'],waiting:['等待客户端','现有历史可以查看；新消息需要客户端同步。'],db_not_found:['等待本地缓存','登录目标客户端并打开一个会话。'],paused:['归档已暂停','已保存的历史可以继续查看。'],parser_error:['需要检查缓存格式','本轮未归档，已保存的历史仍可查看。'],snapshot_busy:['等待缓存写入完成','将在下一轮自动重试。'],demo:['演示模式','以下为合成数据，不读取本地客户端缓存。']};
function element(tag,className,text){const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=String(text);return node;}
function time(value,full=false){if(!value)return'时间未知';const date=new Date(value);if(Number.isNaN(date.getTime()))return'时间未知';return date.toLocaleString('zh-CN',full?{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}:{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});}
function compact(value){return Number(value||0).toLocaleString('zh-CN');}
async function apiResponse(endpoint,options={}){const response=await fetch(`/api/${endpoint}`,{...options,headers:{Authorization:`Bearer ${token}`,...(options.body?{'Content-Type':'application/json'}:{}),...options.headers},cache:'no-store'});if(!response.ok){const payload=await response.json().catch(()=>({error:'request_failed'}));throw new Error(payload.error||'request_failed');}return response;}
async function api(endpoint,options={}){return(await apiResponse(endpoint,options)).json();}
function errorMessage(error){return{open_from_tray:'请从 提姆丝Message Guard 托盘选择“打开历史”，以连接本地档案。',local_service_error:'本地服务未能完成操作。请查看运行信息，或从托盘重启程序。',startup_requires_windows_tray:'请使用 Windows 托盘程序启动后，再设置登录启动。',demo_cannot_enable_startup:'演示模式不设置 Windows 登录启动。',demo_cannot_enable_keep_alive:'演示模式不启用保持在线或防息屏。',invalid_date_filter:'请输入有效日期。',invalid_date_range:'结束日期不能早于起始日期。',invalid_time_zone:'当前时区无法识别，请检查系统时区设置。',incomplete_conversation_filter:'请重新选择账户和会话。',invalid_export_versions:'请选择有效的导出版本选项。'}[error.message]||'无法连接本地归档服务，请确认托盘程序正在运行。';}
function notice(text){$('#notice').textContent=text;$('#notice').hidden=!text;}
function toast(text){clearTimeout(toastTimer);$('#toast').textContent=text;$('#toast').hidden=false;toastTimer=setTimeout(()=>$('#toast').hidden=true,2600);}
function badge(item){if(item.status==='deleted')return element('span','tag deleted','已删除 / 撤回');if(item.status.startsWith('possibly_'))return element('span','tag uncertain','状态待确认');if(item.versionCount>1)return element('span','tag history',`${item.versionCount} 个版本`);if(item.editedAt)return element('span','tag edited','归档前已编辑');return null;}
function renderList(){
  const list=$('#message-list');list.replaceChildren();
  for(const [index,item]of state.items.entries()){
    const row=element('button',`message-row${state.selected===item.id?' active':''}`);row.type='button';row.setAttribute('role','listitem');row.setAttribute('aria-label',`${item.senderName}，${time(item.sentAt)}，查看历史`);row.dataset.messageId=String(item.id);
    const initials=Array.from(item.senderName||'?').slice(0,2).join('');row.append(element('span',`avatar ${['','blue','tan','rose'][index%4]}`,initials));
    const summary=element('div','message-summary'),top=element('div','message-top');top.append(element('span','sender',item.senderName),element('time','message-time',time(item.sentAt)));summary.append(top);
    const preview=item.body||(item.versionCount===0?'首次归档时已删除，未保存到原文':item.attachments.length?'[附件]':'[此消息没有文本正文]');summary.append(element('p','message-preview',preview));
    const bottom=element('div','message-bottom');bottom.append(element('span','conversation-label',item.conversationTitle));const status=badge(item);if(status)bottom.append(status);
    if(state.query&&item.matchedVersion&&item.matchedVersion<item.versionCount)bottom.append(element('span','tag edited',`命中旧版本 V${item.matchedVersion}`));summary.append(bottom);row.append(summary);row.addEventListener('click',()=>selectMessage(item.id));list.append(row);
  }
  $('#list-title').textContent=labels[state.filter]||'消息';$('#result-count').textContent=`${compact(state.total)} 条记录`;
  $('#list-empty').hidden=state.items.length>0;$('#page-count').textContent=state.total?`已显示 ${state.items.length} / ${compact(state.total)}`:'';$('#load-more').hidden=state.items.length>=state.total;
  const hasFilters=state.query||state.filter!=='all'||state.account||state.conversation||state.dateFrom||state.dateTo;
  $('#empty-title').textContent=hasFilters?'没有匹配的消息':'还没有归档消息';$('#empty-copy').textContent=hasFilters?'试试更短的关键词，或选择“全部消息”。':'目标客户端登录并加载消息后，这里会自动出现本地记录。';
}
function messageParams(){
  const params=new URLSearchParams({q:state.query,status:state.filter});
  if(state.account){const account=JSON.parse(state.account);params.set('source',account.sourceId);params.set('account',account.accountId);}
  if(state.conversation){const c=JSON.parse(state.conversation);params.set('source',c.sourceId);params.set('account',c.accountId);params.set('conversation',c.conversationId);}
  if(state.dateFrom&&state.dateTo&&state.dateFrom>state.dateTo)throw new Error('invalid_date_range');
  for(const [value,key,end]of [[state.dateFrom,'from',false],[state.dateTo,'before',true]]){
    if(!value)continue;
    const date=new Date(`${value}T00:00:00`);
    if(!Number.isFinite(date.getTime()))throw new Error('invalid_date_filter');
    if(end)date.setDate(date.getDate()+1); // Next local midnight also handles DST days.
    params.set(key,date.toISOString());
  }
  return params;
}
async function loadMessages(append=false){
  const epoch=++requestNumber;$('#export-open').disabled=true;$('#date-error').hidden=true;
  try{
    const params=messageParams();params.set('limit','50');params.set('offset',String(append?state.items.length:0));
    const result=await api(`messages?${params}`);if(epoch!==requestNumber)return;
    state.items=append?[...state.items,...result.items]:result.items;state.total=result.total;renderList();$('#export-open').disabled=state.total===0;
  }catch(error){if(epoch!==requestNumber)return;$('#date-error').textContent=errorMessage(error);$('#date-error').hidden=false;}
}
async function selectMessage(id){
  state.selected=id;renderList();const panel=$('#detail-panel');panel.classList.add('open');panel.replaceChildren(element('p','detail-meta','正在读取版本…'));
  try{const data=await api(`messages/${id}`);if(state.selected!==id)return;renderDetail(data);}catch(error){panel.replaceChildren(element('p','detail-meta',errorMessage(error)));}
}
function renderDetail(data){
  const panel=$('#detail-panel'),m=data.message;panel.replaceChildren();const head=element('div','detail-head');head.append(element('span','detail-kicker','MESSAGE TIMELINE'));
  const nameRow=element('div','detail-name-row');nameRow.append(element('h3','',m.sender_name));const close=element('button','close-button','×');close.setAttribute('aria-label','关闭消息详情');close.addEventListener('click',()=>{panel.classList.remove('open');state.selected=null;renderList();});nameRow.append(close);head.append(nameRow);
  head.append(element('div','detail-meta',`${m.conversation_title}\n发送于 ${time(m.sent_at,true)}`));panel.append(head);const timeline=element('div','timeline'),timelineRows=[];
  for(const v of data.versions){
    const item=element('section',`timeline-item${v.version===m.current_version?' latest':''}`),heading=element('div','timeline-heading');
    const label=v.version===1?'最早保存的版本':v.event_type==='attachment_changed'?'附件发生变化':`编辑后的版本 · V${v.version}`;
    heading.append(element('span','',label),element('time','',time(v.observed_at)));item.append(heading);
    item.append(element('pre','body-card',v.body||(v.attachments.length?'[仅包含附件]':'[没有文本正文]')));
    for(const attachment of v.attachments)item.append(element('div','attachment-item',`▧ ${attachment.name}${attachment.type?' · '+attachment.type:''}`));
    const copy=element('button','copy-button','复制此版本');copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(v.body);toast('已复制此版本');}catch{toast('复制不可用，请选中文字复制。');}});item.append(copy);
    const baseline=data.events.find(e=>e.event_type==='captured'&&e.evidence==='already_edited_at_first_capture');
    if(v.version===1&&baseline)item.append(element('p','snapshot-note','首次归档时已经编辑过，修改前的正文未被捕获。'));
    timelineRows.push({at:v.observed_at,order:1,node:item});
  }
  if(!data.versions.length)timeline.append(element('p','snapshot-note','首次观察到这条消息时，它已经被删除。没有已保存的正文可供恢复。'));
  const visibleEvents=data.events.filter(e=>['deleted','possibly_missing','possibly_deleted','restored','reappeared'].includes(e.event_type));
  for(const e of visibleEvents){
    const deleted=e.event_type==='deleted',uncertain=e.event_type.startsWith('possibly_');const item=element('section',`timeline-item ${deleted?'deleted':uncertain?'uncertain':''}`),heading=element('div','timeline-heading');
    const title={deleted:'已删除 / 撤回',possibly_missing:'缓存中暂未发现',possibly_deleted:'持续缺失，原因待确认',restored:'观察到消息恢复',reappeared:'重新在缓存中发现'}[e.event_type];
    heading.append(element('span','',title),element('time','',time(e.source_time||e.observed_at)));item.append(heading);
    item.append(element('p','',deleted?(data.versions.length?'已经保存的版本仍然保留。':'未捕获删除前的正文。'):uncertain?'缓存缺失可能来自清理或同步，不能据此确定撤回。':'此前保存的历史仍然保留。'));timelineRows.push({at:e.observed_at,order:e.event_type==='restored'?0:2,node:item});
  }
  timelineRows.sort((a,b)=>a.at.localeCompare(b.at)||a.order-b.order).forEach(row=>timeline.append(row.node));
  timeline.append(element('p','snapshot-note',`首次归档：${time(m.first_seen_at,true)}\n版本时间表示本机观察时间；删除时间优先使用客户端标记。`));panel.append(timeline);
}
async function loadFilters(){
  const [accounts,conversations]=await Promise.all([api('accounts'),api('conversations')]);
  const accountSelect=$('#account-select');accountSelect.replaceChildren(new Option('全部账户',''));
  accounts.items.forEach((a,i)=>accountSelect.append(new Option(`本机账户 ${i+1} · ${compact(a.messages)} 条`,JSON.stringify({sourceId:a.sourceId,accountId:a.accountId}))));
  if([...accountSelect.options].some(o=>o.value===state.account))accountSelect.value=state.account;
  else{state.account='';state.conversation='';accountSelect.value='';}
  state.conversations=conversations.items;renderConversationOptions();
}
function renderConversationOptions(){
  const select=$('#conversation-select'),account=state.account?JSON.parse(state.account):null;
  select.replaceChildren(new Option('全部会话',''));
  for(const c of state.conversations){
    if(account&&(c.sourceId!==account.sourceId||c.accountId!==account.accountId))continue;
    select.append(new Option(c.title,JSON.stringify({sourceId:c.sourceId,accountId:c.accountId,conversationId:c.conversationId})));
  }
  select.value=state.conversation;
}
async function poll(){
  if(document.hidden&&initialized)return;
  try{
    const result=await api('status');state.settings=result.settings;state.demo=result.demo;
    const entry=states[result.state]||states.starting;$('#guard-state').textContent=entry[0];$('#guard-caption').textContent=entry[1];$('#state-dot').className=`state-dot ${['guarding','demo'].includes(result.state)?'ok':'warn'}`;
    $('#scan-time').textContent=result.scanning?'正在扫描缓存…':result.lastScanAt?`最近扫描 ${time(result.lastScanAt)} · ${(result.lastDurationMs/1000).toFixed(1)} 秒`:state.demo?'只用于演示归档效果':'尚未完成扫描';
    $('#pause-button').textContent=result.settings.paused?'继续归档':'暂停归档';$('#pause-button').disabled=state.demo;$('#refresh-button').disabled=result.scanning||result.settings.paused||state.demo;
    $('#mode-badge').hidden=!state.demo;$('#demo-actions').hidden=!state.demo;
    for(const [id,key]of [['stat-messages','messages'],['stat-history','withHistory'],['stat-deleted','deleted'],['nav-total','messages'],['nav-history','withHistory'],['nav-deleted','deleted'],['nav-uncertain','uncertain']])$(`#${id}`).textContent=compact(result.stats[key]);
    notice(result.state==='parser_error'?`缓存格式需要检查（${result.lastError||'parser_error'}）。本轮未归档；已保存的历史仍可查看。`:'');
    const statsKey=JSON.stringify([result.stats.messages,result.stats.versions,result.stats.deleted,result.stats.uncertain]);
    if(!initialized){initialized=true;await loadFilters();await loadMessages();if(initialView==='settings')await openSettings();}
    else if(statsKey!==lastStats){await loadFilters();await loadMessages();if(state.selected)await selectMessage(state.selected);}
    lastStats=statsKey;
  }catch(error){notice(errorMessage(error));$('#guard-state').textContent='连接已断开';}
}
async function openSettings(){
  try{const settings=await api('settings');$('#auto-start').checked=settings.autoStart;$('#auto-start').disabled=state.demo;$('#keep-online').checked=Boolean(settings.keepOnline);$('#keep-online').disabled=state.demo;$('#prevent-sleep').checked=Boolean(settings.preventSleep);$('#prevent-sleep').disabled=state.demo;$('#scan-interval').value=String(settings.scanIntervalMs);$('#missing-scans').value=String(settings.deletionConfirmationScans);$('#data-path').textContent=settings.dataDir;$('#settings-error').textContent='';$('#settings-dialog').showModal();}catch(error){notice(errorMessage(error));}
}
document.querySelectorAll('[data-filter]').forEach(button=>button.addEventListener('click',()=>{state.filter=button.dataset.filter;document.querySelectorAll('[data-filter]').forEach(b=>b.classList.toggle('selected',b===button));void loadMessages();}));
$('#search-input').addEventListener('input',event=>{clearTimeout(searchTimer);++requestNumber;state.query=event.target.value.trim();$('#export-open').disabled=true;searchTimer=setTimeout(()=>{void loadMessages();},220);});
$('#account-select').addEventListener('change',event=>{state.account=event.target.value;state.conversation='';renderConversationOptions();void loadMessages();});
$('#conversation-select').addEventListener('change',event=>{state.conversation=event.target.value;void loadMessages();});
$('#date-from').addEventListener('change',event=>{state.dateFrom=event.target.value;void loadMessages();});
$('#date-to').addEventListener('change',event=>{state.dateTo=event.target.value;void loadMessages();});
$('#clear-dates').addEventListener('click',()=>{state.dateFrom='';state.dateTo='';$('#date-from').value='';$('#date-to').value='';void loadMessages();});
$('#export-open').addEventListener('click',()=>{
  exportParams=messageParams();const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone;exportParams.set('timeZone',timeZone);
  const conversation=$('#conversation-select').selectedOptions[0].textContent,account=$('#account-select').selectedOptions[0].textContent;
  $('#export-summary').textContent=`${account}\n会话：${conversation}\n发送日期：${state.dateFrom||'不限'} 至 ${state.dateTo||'不限'}\n状态：${labels[state.filter]||state.filter}\n关键词：${state.query||'不限'}\n当前匹配 ${compact(state.total)} 条消息，导出完整结果。`;
  $('#export-time-note').textContent=`时间使用本机时区 ${timeZone}，每个时间带 UTC 偏移。日期范围包含结束当天；未知发送时间的消息仅在不限日期时列出。`;
  $('#export-search-note').hidden=!state.query;$('#export-error').textContent='';$('#export-dialog').showModal();
});
$('#export-dialog').addEventListener('close',()=>exportController?.abort());
$('#export-form').addEventListener('submit',async event=>{
  event.preventDefault();if(exportController||!exportParams)return;
  const button=$('#export-download');button.disabled=true;button.textContent='正在准备 CSV…';$('#export-error').textContent='';
  exportController=new AbortController();const params=new URLSearchParams(exportParams);params.set('versions',$('#export-versions').checked?'all':'latest');
  params.set('layout',$('#export-compact').checked?'compact':'full');
  try{
    const response=await apiResponse(`messages/export?${params}`,{signal:exportController.signal});
    const blob=await response.blob(),url=URL.createObjectURL(blob),link=element('a');
    link.href=url;link.download=/filename="([^"]+)"/.exec(response.headers.get('Content-Disposition')||'')?.[1]||'timusi-messages.csv';
    document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
    $('#export-dialog').close();toast('CSV 已准备好，请查看浏览器下载。');
  }catch(error){if(error.name!=='AbortError')$('#export-error').textContent=errorMessage(error);}
  finally{exportController=null;button.disabled=false;button.textContent='下载 CSV';}
});
$('#load-more').addEventListener('click',()=>loadMessages(true));
$('#refresh-button').addEventListener('click',async()=>{try{await api('refresh',{method:'POST'});toast('已安排重新扫描');await poll();}catch(error){notice(errorMessage(error));}});
$('#pause-button').addEventListener('click',async()=>{try{await api('settings',{method:'PATCH',body:JSON.stringify({paused:!state.settings.paused})});await poll();}catch(error){notice(errorMessage(error));}});
$('#settings-open').addEventListener('click',openSettings);
document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>$(`#${b.dataset.close}`).close()));
$('#settings-form').addEventListener('submit',async event=>{event.preventDefault();const button=event.submitter;button.disabled=true;try{await api('settings',{method:'PATCH',body:JSON.stringify({autoStart:$('#auto-start').checked,keepOnline:state.demo?false:$('#keep-online').checked,preventSleep:state.demo?false:$('#prevent-sleep').checked,scanIntervalMs:Number($('#scan-interval').value),deletionConfirmationScans:Number($('#missing-scans').value)})});$('#settings-dialog').close();toast('设置已保存');await poll();}catch(error){$('#settings-error').textContent=errorMessage(error);}finally{button.disabled=false;}});
$('#diagnostics-button').addEventListener('click',async()=>{try{$('#diagnostics-content').textContent=JSON.stringify(await api('diagnostics'),null,2);$('#diagnostics-dialog').showModal();}catch(error){notice(errorMessage(error));}});
document.querySelectorAll('[data-demo-action]').forEach(b=>b.addEventListener('click',async()=>{try{await api('demo',{method:'POST',body:JSON.stringify({action:b.dataset.demoAction})});await poll();toast('演示消息已更新');}catch(error){notice(errorMessage(error));}}));
async function exchangeInitialCode(){
  if(!initialCode)return;
  const response=await fetch('/api/auth/exchange',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:initialCode}),cache:'no-store'});
  if(!response.ok)return;
  const payload=await response.json().catch(()=>null);
  if(payload&&typeof payload.token==='string'){token=payload.token;sessionStorage.setItem('tmg-token',token);}
}
await exchangeInitialCode();await poll();setInterval(poll,5000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)void poll();});
