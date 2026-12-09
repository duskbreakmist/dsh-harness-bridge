// 只投影工具级元数据。不要把原始事件、参数、输出或推理内容交给调用者。
function safeName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : 'unknown'
}
function durations(intervals){
  let edge=0,total=0;
  for(const [a,b] of intervals.slice().sort((x,y)=>x[0]-y[0])){
    total+=Math.max(0,b-Math.max(a,edge));
    edge=Math.max(edge,b);
  }
  return total;
}
function timings(rows,start,last,items){
  const jobs=new Map();
  for(const e of rows){
    if(e.time<start.time||e.time>last)continue;
    if(e.type!=="job/registered"&&e.type!=="job/settled")continue;
    const d=e.data,begin=d.startedAt??e.time;
    if(begin<start.time)continue;
    const settled=e.type==="job/settled";
    const end=Math.min(settled?d.finishedAt??e.time:last,last);
    jobs.set(d.jobId,{id:d.jobId,kind:safeName(d.kind),start_ms:begin-start.time,
       duration_ms:Math.max(0,end-begin),status:settled?d.status:"unsettled"});
  }
  const runs=[...jobs.values()], elapsed=last-start.time;
  const intervals=xs=>xs.filter(x=>x.start_ms!==undefined).map(x=>[x.start_ms,x.start_ms+(x.duration_ms??elapsed-x.start_ms)]);
  const calls=intervals(items.filter(x=>x.kind==="call")), work=intervals(runs);
  const occupied=durations([...calls,...work]);
  const byTool=new Map();
  for(const x of items.filter(x=>x.kind==="dispatch")){
    if(!byTool.has(x.tool))byTool.set(x.tool,[]);
    byTool.get(x.tool).push(x);
  }
  return {jobs:runs,timing:{job_count:runs.length,unsettled:runs.filter(x=>x.status==="unsettled").length,
    job_ms:durations(work),call_ms:durations(calls),call_or_job_ms:occupied,other_ms:elapsed-occupied,
    dispatch_by_tool:[...byTool].map(([tool,xs])=>({tool,count:xs.length,wall_ms:durations(intervals(xs))})).sort((a,b)=>b.wall_ms-a.wall_ms)}};
}
export function traceTurn(rows, turn, offset = 0) {
  const starts = rows.filter(e=>e.type==="turn/start");
  const start = turn ? starts.find(e=>e.data.turn===turn) : starts.at(-1);
  if (!start) return {status:"turn_unavailable"};
  const items=[], pending=new Map();
  let step=0, end="active", last=start.time;
  for (const e of rows.slice(rows.indexOf(start)+1)) {
    const d=e.data||{};
    if (e.type==="turn/start") break;
    last=e.time;
    if(e.type==="turn/end"){end=safeName(d.reason?.kind);break;}
    if(e.type==="step/start") step++;
    if(e.type==="tool/call" || e.type==="tool/ptc-dispatch-start"){
      const kind=e.type==="tool/call"?"call":"dispatch";
      const item={seq:e.seq,step,kind,tool:safeName(d.name),start_ms:e.time-start.time,status:"pending"};
      items.push(item);
      pending.set(kind==="call"?d.callId:d.subCallId,item);
    }
    if(e.type==="tool/result" || e.type==="tool/ptc-dispatch"){
      const nested=e.type==="tool/ptc-dispatch";
      const id=nested?d.subCallId:d.message?.toolCallId;
      let item=pending.get(id);
      if(!item && nested){
        item={seq:e.seq,step,kind:"dispatch",tool:safeName(d.name)};
        items.push(item);
      }
      if(!item) continue;
      if(item.start_ms!==undefined) item.duration_ms=e.time-start.time-item.start_ms;
      const code=nested && d.name==="ops_bash" ? d.content?.[0]?.text?.match(/\[exit code: (-?\d+)\]/)?.[1] : undefined;
      if(code!==undefined) item.exit=Number(code);
      item.status=(d.isError||d.error||d.message?.isError||Number(code||0)!==0)?"failed":"returned";
      pending.delete(id);
    }
  }
  const {timing} = timings(rows,start,last,items);
  const page = items.slice(offset,offset+40);
  return {timing: {...timing, dispatch_by_tool:timing.dispatch_by_tool.slice(0,40)},turn:start.data.turn,end,elapsed_ms:last-start.time,steps:step,
    calls:items.filter(i=>i.kind==="call").length,dispatches:items.filter(i=>i.kind==="dispatch").length,
    failed:items.filter(i=>i.status==="failed").length,events:page,total:items.length,nextOffset:offset+page.length<items.length?offset+page.length:null};
}
