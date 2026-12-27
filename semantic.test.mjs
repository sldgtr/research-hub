import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempDisposableSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {semantic} from './semantic.mjs'
import {rankCandidates} from './ranking.mjs'
import {Store} from './store.mjs'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
const rows=[
  ['电脑','电池续航','降低屏幕亮度并启用节能模式可以延长笔记本电脑的电池续航。'],
  ['摄影','曝光补偿','画面过暗时可以提高曝光补偿使照片变亮。'],
  ['交通','退票','火车票可以在线申请退票并原路退款。'],
  ['网络','带宽','大文件下载速度受网络带宽限制。'],
  ['Raspberry Pi 5','raspberry-pi-5-display','树莓派 5 通过两个 micro HDMI 接口支持双屏同时输出 4K 60Hz。']
].map(([scope,key,claim],i)=>({id:i+1,scope,key,claim,tags:[],status:'current',version:i===4?'5':'v1'}))
test('真实 CPU 模型按语义检索，缓存可复用，排除错误型号、反馈与无关题',async()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-real-'))
 const build=await semantic(tmp.path,rows)
 assert.equal(build.created,5)
 const legacy=new DatabaseSync(join(tmp.path,'semantic.sqlite'))
 try{legacy.exec("UPDATE vectors SET fingerprint='old-encoder' WHERE id=1")}finally{legacy.close()}
 assert.equal((await semantic(tmp.path,rows)).created,1)
 for(const [q,id] of [['取消行程后如何拿回车费',3],['相机拍出来黑乎乎的怎么办',2],['能不能同时连接两台显示器',5]]){
   assert.ok(!rankCandidates(rows,q).some(h=>h.fact.id===id))
   const r=await semantic(tmp.path,rows,q)
   assert.equal(r.created,0)
   assert.equal(r.hits[0]?.id,id,q)
 }
 assert.deepEqual((await semantic(tmp.path,rows,'冰箱制冷效果差怎么办')).hits,[])
 assert.deepEqual((await semantic(tmp.path,rows,'Raspberry Pi 4 显示器')).hits,[])
 const changed=rows.map(f=>f.id===3?{...f,status:'pending'}:f.id===1?{...f,claim:'更正后的正文'}:f)
 const update=await semantic(tmp.path,changed)
 assert.equal(update.created,1)
 assert.equal(update.indexed,4)
 const cache=new DatabaseSync(join(tmp.path,'semantic.sqlite'),{readOnly:true})
 try{assert.equal(cache.prepare('SELECT count(*) n FROM vectors WHERE id=3').get().n,0)}finally{cache.close()}
})
test('按时间维护、复核、版本隔离、关闭向量仍可按关键词查询',()=>{
 using tmp=mkdtempDisposableSync(join(tmpdir(),'rh-check-'))
 const entry=join(import.meta.dirname,'hub.mjs')
 const run=(name,input={},off=false)=>JSON.parse(execFileSync(process.execPath,[entry,name,JSON.stringify(input)],
   {encoding:'utf8',env:{...process.env,RESEARCH_HOME:tmp.path,RESEARCH_SEMANTIC:off?'off':'on'}}))
 const ctx={scope:'交通',version:'v1'}
 const f={...ctx,key:'退票',claim:rows[2].claim,tags:[],sources:[{url:'https://example.org/',title:'test',excerpt:'test',kind:'test'}],ttlDays:1}
 const db=new Store(tmp.path)
 const first=db.save(f)
 db.close()
 const raw=new DatabaseSync(join(tmp.path,'research.sqlite'))
 raw.prepare('UPDATE facts SET createdAt=?,expiresAt=? WHERE id=?').run(new Date(Date.now()-86400000).toISOString(),new Date(Date.now()+3600000).toISOString(),first.id)
 raw.close()
 const q={...ctx,query:'取消行程后如何拿回车费'}
 assert.equal(run('maintenance').needsReview,1)
 assert.equal(JSON.parse(readFileSync(join(tmp.path,'review.json'),'utf8'))[0].reason,'expiring')
 assert.equal(run('research',q).action,'search_web')
 assert.equal(run('semantic_search',{...q,version:'v2'}).hits.length,0)
 const again=run('record_fact',f)
 assert.notEqual(again.expiresAt,first.expiresAt)
 assert.equal(run('review_queue')[0].reason,'expiring')
 const fresh=run('record_fact',{...f,replace:true})
 assert.equal(run('research',q).action,'inspect_sources')
 const lex=run('lookup',{query:'退票'},true)
 assert.equal(lex.semanticAvailable,false)
 assert.equal(lex.candidates[0].id,fresh.id)
 assert.equal(run('maintenance').needsReview,0)
})

test('版本数字和带单位的规格同时出现时，仍排除其他型号及错误数值',async()=>{
 const {identityFilter}=await import('./ranking.mjs')
 const f=rows[4]
 assert.ok(identityFilter('Raspberry Pi 5 dual 4K 60Hz micro HDMI')(f))
 assert.ok(!identityFilter('Raspberry Pi 4 dual 4K 60Hz micro HDMI')(f))
 assert.ok(!identityFilter('Raspberry Pi 5 dual 4K 60Hz micro HDMI')({...f,claim:'支持 4K 160Hz'}))
})
