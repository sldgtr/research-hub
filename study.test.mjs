import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempDisposableSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from './store.mjs'
import {Topics} from './topics.mjs'
import {studyTools,outline,contextChoices,findTopics} from './study.mjs'
import {exportWiki} from './dashboard.mjs'

const ctx={scope:'示例设备 3',version:'3'}
const start={...ctx,query:'连接显示设备',questions:['接口类型？']}
const src={kind:'primary',title:'模拟手册',url:'https://example.org/guide',excerpt:'双接口'}
const ref={...ctx,key:'接口',claim:'可以同时使用两个端口',sources:[src]}
const answer={questionId:1,answer:'两个接口',factIds:[1]}
function fixture(dir){
 const db=new Store(dir),topics=new Topics(dir,db)
 const tools=studyTools({topics,db,after:fn=>fn(),retrieve:async(query,t)=>({
   rows:db.search({...t,query:''}),similar:[]
 })})
 const call=async (key,value)=>{
   const [,shape,run]=tools[key]
   const input=Object.fromEntries(Object.entries(shape).map(([k,schema])=>[k,schema.parse(value[k])]))
   return await run(input)
 }
 return {db,topics,call,close(){topics.close();db.close()}}
}
test('提纲按用途变化，已有范围只提示不跨版本合并',()=>{
 const types=['显示器选购','显示器故障排查','显示器接线教程','光学基础'].map(query=>outline({query}))
 assert.ok(types[0][1].includes('成本'))
 assert.ok(types[1][0].includes('故障'))
 assert.ok(types[2][0].includes('开始前'))
 assert.ok(types[3][0].includes('关键概念'))
 assert.deepEqual(contextChoices({scope:'示例设备 3 接线排查',version:'示例设备 3'},[ctx,ctx]),[ctx])
 assert.deepEqual(contextChoices({scope:'示例设备 3 接线排查',version:'3.2'},[ctx]),[])
 assert.deepEqual(contextChoices(ctx,[ctx]),[])
})
test('建题前避免重复分类，禁写凭证或原始链接；只有新角度才追加',async()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-study-'))
 const {db,topics,call,close}=fixture(tmp.path)
 try{
   db.save(ref)
   const near=await call('learn_topic',{...start,scope:'示例设备 3 连接显示器',version:'示例设备 3'})
   assert.equal(near.action,'choose_context')
   for(const query of ['用户 a@b.org 的实验','https://example.org/','password=demo','D:/私人资料'])
     await assert.rejects(call('learn_topic',{...start,query}))
   assert.equal(topics.list().length,0)
   const t=await call('learn_topic',start)
   assert.equal(t.answered,0)
   assert.equal(t.work[0].evidence[0].id,1)
   const done=await call('topic_update',{topicId:t.id,revision:t.revision,answers:[answer],brief:'已有两个接口。'})
   assert.equal(done.action,'done')
   assert.equal((await call('learn_topic',start)).revision,done.revision)
   const extra=await call('learn_topic',{...start,needs:['功耗']})
   assert.equal(extra.total,2)
   assert.equal(extra.answered,1)
   assert.ok(extra.questions[1].question.includes('功耗'))
   assert.equal(extra.brief,'')
   const again=await call('learn_topic',{...start,questions:['接口类型','供电要求？'],needs:['功耗']})
   assert.equal(again.total,3)
   assert.equal(again.questions[0].answer,answer.answer)
   assert.equal(findTopics(topics.list(),'连接显示设备')[0].id,t.id)
 }finally{close()}
})
test('强制复查跨连接持久化，缺证、重开、重复调用都不能绕过核实',async()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-check-'))
 let app=fixture(tmp.path)
 try{
   app.db.save(ref)
   const t=await app.call('learn_topic',start)
   await app.call('topic_update',{topicId:t.id,revision:t.revision,answers:[answer],brief:'原总结'})
   let p=await app.call('learn_topic',{...start,fresh:true})
   assert.equal(p.action,'verify')
   assert.equal(p.brief,'')
   app.close()
   app=fixture(tmp.path)
   p=await app.call('topic_status',{topicId:t.id})
   assert.equal(p.action,'verify')
   assert.ok(p.work[0].requiresCheck)
   const change=delta=>app.call('topic_update',{topicId:t.id,revision:p.revision,...delta})
   await assert.rejects(change({answers:[answer]}),/checkedNow/)
   p=await change({blocks:[{questionId:1,reason:'未找到最新手册'}]})
   assert.equal(p.state,'blocked')
   p=await change({reopen:[1]})
   assert.equal(p.action,'verify')
   await assert.rejects(change({answers:[answer]}),/checkedNow/)
   p=await change({answers:[{...answer,checkedNow:true}],brief:'核对过的结论'})
   assert.equal(p.action,'done')
   assert.equal((await app.call('topic_status',{topicId:t.id})).brief,'核对过的结论')
 }finally{app.close()}
})
test('导出失败仍持久化失效标记，对立资料过期后原总结不能自行复活',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()})
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-export-'))
 const {db,topics,close}=fixture(tmp.path)
 try{
   db.save(ref)
   const x=topics.start({...ctx,title:start.query,questions:start.questions})
   topics.update({topicId:x.id,revision:x.revision,answers:[answer],brief:'不应再使用的结论'})
   db.save({...ref,claim:'不支持',ttlDays:1})
   assert.throws(()=>topics.withSnapshot(()=>{throw Error('模拟写入失败')}),/模拟写入失败/)
   t.mock.timers.tick(86400001)
   assert.equal(db.get(1).status,'current')
   const p=topics.get(x.id)
   assert.equal(p.state,'active')
   assert.equal(p.questions[0].state,'review')
   assert.equal(p.brief,'')
   topics.withSnapshot((all,studies)=>exportWiki({list:()=>all},tmp.path,studies))
   const exported=readFileSync(join(tmp.path,'wiki','study-1.md'),'utf8')
   assert.match(exported,/待复核/)
   assert.doesNotMatch(exported,/不应再使用的结论|两个接口/)
 }finally{close()}
})

test('缺证的题只提示新线索，不把相似命中当成已经学会',async()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-new-lead-'))
 const {db,call,close}=fixture(tmp.path)
 try{
   const t=await call('learn_topic',start)
   const blocked=await call('topic_update',{topicId:t.id,revision:t.revision,blocks:[{questionId:1,reason:'缺失接口资料'}]})
   assert.equal(blocked.action,'blocked')
   db.save({...ref,version:'另一版'})
   assert.equal((await call('topic_status',{topicId:t.id})).action,'blocked')
   const newFact=db.save(ref)
   const p=await call('topic_status',{topicId:t.id})
   assert.equal(p.action,'inspect_sources')
   assert.equal(p.work[0].newLead,true)
   assert.equal(p.work[0].evidence[0].id,newFact.id)
   assert.equal(p.answered,0)
   const reject=await call('topic_update',{topicId:t.id,revision:p.revision,blocks:[{questionId:1,reason:'仍缺独立证据'}]})
   assert.equal(reject.action,'blocked')
 }finally{close()}
})
const prices={...ctx,query:'最新价格',questions:['甲款售价？','乙款售价？']}
const quote=id=>({questionId:id,answer:id+'元',factIds:[id]})
const checked=id=>({...quote(id),checkedNow:true})
test('最新价格分批复查跨连接保留进度，完成后再次学习开始新一轮',async()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-prices-'))
 let app=fixture(tmp.path)
 try{
   for(const id of [1,2])app.db.save({...ref,key:prices.questions[id-1],claim:id+'元'})
   let p=await app.call('learn_topic',prices)
   const update=delta=>app.call('topic_update',{topicId:p.id,revision:p.revision,...delta})
   const resume=async()=>{
     app.close()
     app=fixture(tmp.path)
     return app.call('topic_status',{topicId:p.id})
   }
   p=await update({answers:[quote(1),quote(2)],brief:'初稿'})
   assert.equal(p.action,'verify')
   assert.deepEqual(p.refresh,[1,2])
   p=await update({answers:[checked(1)],brief:'第一项已核对'})
   assert.deepEqual(p.refresh,[2])
   p=await resume()
   assert.deepEqual(p.refresh,[2])
   p=await app.call('learn_topic',prices)
   assert.deepEqual(p.refresh,[2])
   p=await update({answers:[checked(2)],brief:'两款均已核实'})
   assert.equal(p.action,'done')
   assert.equal((await resume()).brief,'两款均已核实')
   const old=p.revision
   p=await app.call('learn_topic',prices)
   assert.equal(p.action,'verify')
   assert.deepEqual(p.refresh,[1,2])
   assert.equal(p.brief,'')
   await assert.rejects(update({revision:old,answers:[checked(1)]}),/revision/)
   p=await app.call('learn_topic',{...prices,fresh:true})
   await assert.rejects(update({answers:[quote(1)]}),/checkedNow/)
   p=await update({answers:[checked(1)]})
   p=await resume()
   assert.deepEqual(p.refresh,[2])
   p=await app.call('learn_topic',{...prices,fresh:true})
   assert.deepEqual(p.refresh,[2])
   p=await update({answers:[checked(2)]})
   assert.equal(p.action,'summarize')
   p=await resume()
   assert.deepEqual(p.refresh,[])
   p=await update({brief:'复核结束'})
   assert.equal(p.action,'done')
   app.db.feedback({id:1,note:'报价有误'})
   p=await resume()
   assert.equal(p.questions[0].state,'review')
   assert.equal(p.brief,'')
 }finally{app.close()}
})
test('临期前的核对不能跳过临期复查，核对后仍会过期',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()})
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-expiring-'))
 const {db,call,close}=fixture(tmp.path)
 try{
   db.save({...ref,ttlDays:10})
   let p=await call('learn_topic',start)
   const update=()=>call('topic_update',{topicId:p.id,revision:p.revision,answers:[{...answer,checkedNow:true}],brief:'接口结论'})
   p=await update()
   assert.equal(p.action,'done')
   t.mock.timers.tick(9*86400000)
   p=await call('topic_status',{topicId:p.id})
   assert.equal(p.action,'verify')
   p=await update()
   assert.equal(p.action,'done')
   assert.equal((await call('topic_status',{topicId:p.id})).action,'done')
   t.mock.timers.tick(86400001)
   p=await call('topic_status',{topicId:p.id})
   assert.equal(p.questions[0].state,'review')
   assert.equal(p.brief,'')
 }finally{close()}
})
