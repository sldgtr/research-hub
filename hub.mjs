import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {z} from 'zod'
import {join} from 'node:path'
import {readFileSync,mkdirSync} from 'node:fs'
import {Store} from './store.mjs'
import {Topics} from './topics.mjs'
import {studyTools,findTopics} from './study.mjs'
import {rankCandidates,identityFilter} from './ranking.mjs'
import {semantic} from './semantic.mjs'
import {buildQueue,writeReport} from './maintenance.mjs'
import {isFresh,route,guidance} from './intent.mjs'
import {startDashboard,exportWiki} from './dashboard.mjs'

const data=process.env.RESEARCH_HOME || join(import.meta.dirname,'data')
mkdirSync(data,{recursive:true})
const db=new Store(data)
const topics=new Topics(data,db)
const str=n=>z.string().trim().min(1).max(n)
const id=z.number().int().positive()
const context={scope:str(120),version:str(100)}
const query={...context,query:str(600)}
const source=z.object({
  title:str(240), url:str(2048).url().refine(s=>{
    const u=new URL(s)
    return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password
  }), excerpt:str(1200),kind:z.enum(['official','primary','test','community','secondary']),
  origin:str(240).optional().describe('同源转载填同一原始发布者或原文URL')
}).strict()
const fact={...context,key:str(140),claim:str(2000),tags:z.array(str(80)).max(24).default([]),
  sources:z.array(source).min(1).max(12),ttlDays:z.number().int().min(1).max(365),
  dependsOn:z.array(id).max(50).default([]),replace:z.boolean().default(false)}
const compact=({id,scope,version,key,claim,status,expiresAt,tags,sources})=>
  ({id,scope,version,key,claim,status,expiresAt,tags,links:sources?.map(s=>s.url)})
function maintain(){
  return topics.withSnapshot((all,studies,transaction)=>{
    exportWiki({list:()=>all},data,studies)
    const report=writeReport(data,buildQueue(all),all.length,transaction)
    const review = t => t.questions.some(q=>q.state==='review'||q.needsRefresh)
    return {...report,topics:studies.length,complete:studies.filter(t=>t.state==='complete'&&!review(t)).length,
      reviewTopics:studies.filter(review).map(t=>t.id)}
  })
}
async function maintenance(){
  const index=await semantic(data,db.list())
  return {...maintain(),index}
}
function status(){
  let checkedAt=null
  try{checkedAt=JSON.parse(readFileSync(join(data,'maintenance.json'),'utf8')).checkedAt}catch{}
  const rows=db.list(),queue=buildQueue(rows)
  return {checkedAt,total:rows.length,needsReview:queue.length,queue}
}
async function retrieve(query,ctx){
  const read=()=>ctx?db.search({...ctx,query:''}):db.list().filter(f=>!f.supersededBy)
  const result=await semantic(data,read(),query)
  // A different MCP process can replace or flag a fact during inference.
  const rows=read(), current=new Map(rows.filter(f=>f.status==='current').map(f=>[f.id,f]))
  result.hits=result.hits.filter(h=>current.has(h.id))
  return {rows,result,similar:result.hits.map(h=>({...compact(current.get(h.id)),similarity:h.score,match:'semantic'}))}
}
function after(f){
  const result=f()
  try{maintain()}catch(e){return {saved:result,warning:'数据库写入成功，导出失败，请运行 maintenance。'+e.message}}
  return result
}
async function plan(a,mode){
  const {rows:scoped,similar,result}=await retrieve(a.query,a)
  const direct=db.search(a).filter(identityFilter(a.query))
  const required=scoped.filter(identityFilter(a.query)).filter(f=>a.needs.includes(f.key))
  const found=[...new Map([...required,...direct].map(f=>[f.id,f])).values()].slice(0,24)
  const byKey=new Map(found.filter(f=>f.status==='current').map(f=>[f.key,f]))
  const missing=a.needs.filter(k=>byKey.get(k)?.status!=='current')
  const nearby=rankCandidates(scoped.filter(identityFilter(a.query)),a.query).map(h=>compact(h.fact))
  const related=[...new Map([...nearby,...similar].map(f=>[f.id,f])).values()].filter(f=>!found.some(g=>g.id===f.id))
  const ids=new Set([...found,...related].map(f=>f.id))
  const tasks=buildQueue(scoped).filter(x=>ids.has(x.id)).map(({id,reason,next})=>({id,reason,next}))
  const fresh=a.fresh||mode==='verify'||isFresh(a.query)||tasks.some(t=>t.reason==='expiring')
  const review=found.some(f=>f.status!=='current' &&
    !(f.status==='expired' && found.some(g=>g.key===f.key && g.status==='current')))
  const lookup=fresh||review||missing.length||!found.some(f=>f.status==='current')
  const focus=[a.scope,a.version,a.query,...missing].join(' ').trim()
  const inspect=lookup&&!fresh&&!review&&!missing.length&&mode==='research'&&similar.length>0
  return {action:inspect?'inspect_sources':lookup?'search_web':'check_coverage',evidence:found.map(compact),related,missing,
    semanticAvailable:result.available,maintenance:tasks,
    searches:lookup&&!inspect?[focus+' 官方 原始资料 更新记录',focus+' 实测 成本 限制',focus+' 例外 反例 已知问题']:[],
    next:inspect?'语义相近仅是线索。先用 sources 核对证据和范围，覆盖需求就复用，否则补查。':lookup?'用宿主联网工具，先脱敏再检索，打开原文，按缺口追查。确认后逐条 record_fact。':'逐项确认条件与证据，相关不等于足够。缺项必须补查，足够就按当前目标重新取舍。',
    topics:findTopics(topics.list().filter(t=>t.scope===a.scope&&t.version===a.version),a.query,ids)}
}
const tools={
  lookup:['具体事实、选型、型号和版本问题先用此工具。输入脱敏自然问句即可按关键词和语义找到证据编号，缺项查原文后用 record_fact 写回。',{query:str(600)},async({query})=>{
    const {rows,result}=await retrieve(query)
    const hits=rankCandidates(rows.filter(identityFilter(query)).map(f=>({...f,tags:[...f.tags,f.scope,f.scope+' '+f.version]})),query)
    const norm=s=>s.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
    const tokens=s=>s.normalize('NFKC').toLowerCase().match(/[a-z]+|\d+(?:\.\d+)*|[\p{Script=Han}]+/gu)??[]
    const q=tokens(query)
    const hasVersion=v=>tokens(v).length>0 && q.some((_,i)=>tokens(v).every((t,j)=>q[i+j]===t))
    const exact=hits.filter(({fact:f})=>f.status==='current' && norm(f.scope).length>=3 &&
      norm(query).includes(norm(f.scope)) && hasVersion(f.version))
    const scores=new Map(result.hits.map(h=>[h.id,h.score]))
    const combined=new Map(hits.map(h=>[h.fact.id,h]))
    for(const id of scores.keys())if(!combined.has(id))combined.set(id,{fact:rows.find(f=>f.id===id),matched:[]})
    const same=[...combined.values()].every(({fact:f})=>f.scope===exact[0]?.fact.scope && f.version===exact[0]?.fact.version && f.status==='current')
    const preview=same && !isFresh(query) && route(query)!=='verify' ? exact.slice(0,3).map(h=>compact(rows.find(f=>f.id===h.fact.id))) : []
    const tasks=buildQueue(rows).filter(t=>combined.has(t.id)).map(({id,reason,next})=>({id,reason,next}))
    const only=combined.values().next().value?.fact
    const sameContext=only && [...combined.values()].every(({fact:f})=>f.scope===only.scope&&f.version===only.version)
    const recheck=tasks.some(t=>!['duplicate'].includes(t.reason))
    return {suggested:recheck?'verify':route(query)==='skip'?'research':route(query),preview:recheck?[]:preview,semanticAvailable:result.available,warning:result.error,maintenance:tasks,
      topics:findTopics(topics.list(),query,combined.keys()),
      suggestedContext:sameContext?{scope:only.scope,version:only.version,hint:'确认同一环境后，建题和存事实时原样复用这两个字段。具体用途只放在标题中。'}:undefined,
      candidates:[...combined.values()].map(({fact:{id,scope,version,key,status},matched})=>({id,scope,version,key,status,matched,similarity:scores.get(id),match:matched.length?(scores.has(id)?'hybrid':'keyword'):'semantic'})),
      next:recheck?'仅对与本题相关的待办执行 verify。打开原始来源确认后用 record_fact 的 replace=true 写回，无法确认时保留原状态。':preview.length?'先用 sources 核对适用条件与原文摘要。满足需求且无需实时核验时直接复用，否则只补查缺口。':'先按编号调用 sources，核对版本。无匹配时用明确的产品分支和版本新建专题，联网查证后先 record_fact 再回答。'}
  }],
  catalog:['发现已有专题和版本，先复用规范名称。',{},()=>{
    const map=new Map()
    for(const f of db.list()){
      const k=JSON.stringify([f.scope,f.version])
      if(!map.has(k))map.set(k,{scope:f.scope,version:f.version,count:0})
      map.get(k).count++
    }
    return [...map.values()]
  }],
  knowledge_search:['按范围和版本检索本地证据。语义匹配仅为线索，用 sources 核验。',query,async a=>{
    const {similar}=await retrieve(a.query,a)
    const exact=db.search(a).filter(identityFilter(a.query)).map(compact)
    return [...exact,...similar.filter(f=>!exact.some(e=>e.id===f.id))].slice(0,20)
  }],
  semantic_search:['本地语义查找，严格限定范围和版本，仅返回当前有效线索。相似度不代表正确率。',query,async a=>{
    const {similar,result}=await retrieve(a.query,a)
    return {available:result.available,error:result.error,hits:similar}
  }],
  record_fact:['核对原文后保存一条有出处的事实。纠正或完成待核事实复查时用 replace，保留历史。',fact,a=>after(()=>{
    if(a.replace && a.dependsOn.some(i=>db.get(i)?.key===a.key))throw Error('不能依赖将被替代的记录')
    return db.save(a)
  })],
  sources:['按编号读取原始出处、原文摘录和适用条件。',{id},a=>db.get(a.id)??null],
  feedback:['用户反馈，标记为待复核，不当成公共事实。',{id,note:str(1000)},a=>after(()=>db.feedback(a)??db.get(a.id))],
  review_queue:['按优先级获取反馈、冲突、失效、临期、重复知识，结合 sources 核实后处理。',{offset:z.number().int().nonnegative().default(0)},({offset})=>status().queue.slice(offset,offset+40)],
  maintenance:['刷新本地向量缓存、复核队列、学习进度及 Wiki，不擅自续期。',{},maintenance],
  ...studyTools({topics,db,retrieve,after})
}
for(const [mode,desc] of Object.entries({research:'日常选型、具体问题',verify:'复核争议或时效信息'})){
  tools[mode]=[desc+'。查本地并规划缺口，宿主负责执行联网检索和写回。',{
    ...query,needs:z.array(str(140)).max(12).default([]).describe('必须覆盖的事实键'),
    fresh:z.boolean().default(false)},a=>plan(a,mode)]
}
function run(name,input){
  if(!Object.hasOwn(tools,name))throw Error('未知工具')
  const [,shape,fn]=tools[name]
  return fn(z.object(shape).strict().parse(input))
}
const command=process.argv[2]
if(command==='dashboard'){
  const server=startDashboard({list:()=>db.list(),feedback:a=>after(()=>db.feedback(a))},data,7316,{
    maintenance:status,semantic:async q=>(await retrieve(q)).result,topics:()=>topics.list()
  })
  server.once('listening',()=>console.log('http://127.0.0.1:7316'))
  maintain()
}else if(command){
  try{
    const output=await run(command,command==='maintenance'?{}:JSON.parse(process.argv[3]||readFileSync(0,'utf8')))
    console.log(JSON.stringify(output))
    if(command==='maintenance'&&!output.index.available && process.env.RESEARCH_SEMANTIC!=='off')process.exitCode=2
  }
  finally{topics.close();db.close()}
}else{
  const server=new McpServer({name:'research-hub',version:'1.3.0'},{instructions:guidance})
  for(const [name,[description,inputSchema]] of Object.entries(tools)){
    server.registerTool(name,{description,inputSchema:z.strictObject(inputSchema)},async a=>({
      content:[{type:'text',text:JSON.stringify((await run(name,a))??null)}]
    }))
  }
  await server.connect(new StdioServerTransport())
}
