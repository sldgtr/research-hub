import test from 'node:test'
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
test('two stdio sessions, independent decisions, conflict, replacement, feedback',async t=>{
 const data=mkdtempSync(join(tmpdir(),'hub-sdk-'))
 t.after(()=>rmSync(data,{recursive:true,force:true}))
 const session=async fn=>{
   const client=new Client({name:'test',version:'1'})
   await client.connect(new StdioClientTransport({command:process.execPath,args:[join(import.meta.dirname,'hub.mjs')],env:{RESEARCH_HOME:data}}))
   try{
     const {tools}=await client.listTools()
     assert.ok(tools.some(x=>x.name==='research'))
     for(const {name,inputSchema} of tools)assert.equal(inputSchema.additionalProperties,false,name)
   assert.match(client.getInstructions(),/lookup/)
     await fn(async(name,args)=>{
       const r=await client.callTool({name,arguments:args})
       if(r.isError)throw Error(r.content[0].text)
       return JSON.parse(r.content[0].text)
     })
   }finally{await client.close()}
 }
 const ctx={scope:'实验',version:'2.0'}
 const q={...ctx,query:'体积',needs:['体积']}
 const f={...ctx,key:'体积',claim:'样本为 20 MB',tags:['大小'],ttlDays:7,sources:[{url:'https://example.org/test',title:'样本',excerpt:'20 MB',kind:'test'}]}
 await session(async call=>{
   assert.equal((await call('research',q)).action,'search_web')
   await assert.rejects(call('record_fact',{...f,sources:[]}))
   await assert.rejects(call('record_fact',{...f,sources:[{...f.sources[0],url:'file:///secret'}]}))
   assert.equal((await call('record_fact',f)).status,'current')
 })
 await session(async call=>{
   assert.equal((await call('research',{...q,query:'大小'})).action,'check_coverage')
   const match=await call('lookup',{query:'这个样本的体积大小是多少'})
   assert.equal(match.candidates[0].id,1)
   assert.ok(!('claim' in match.candidates[0]))
   assert.deepEqual(match.preview,[])
   await call('record_fact',{...f,scope:'示例机器',version:'7'})
   const preview=await call('lookup',{query:'示例机器 7 体积'})
   assert.deepEqual(preview.preview.map(x=>x.tags),[['大小']])
   assert.deepEqual((await call('lookup',{query:'示例机器 7 最新体积'})).preview,[])
   assert.deepEqual((await call('lookup',{query:'示例机器 8 体积'})).preview,[])
   assert.equal((await call('research',{...q,query:'最新体积'})).action,'search_web')
   const multi=await call('lookup',{query:'体积'})
   assert.deepEqual(multi.candidates.map(x=>x.version).sort(),['2.0','7'])
   assert.deepEqual(multi.preview,[])
   assert.equal((await call('research',{...q,version:'1'})).evidence.length,0)
   assert.equal((await call('research',{...q,needs:['体积','质量']})).action,'search_web')
   for(const name of ['learn_topic','verify'])assert.equal((await call(name,q)).action,'search_web')
   assert.equal((await call('record_fact',{...f,claim:'30 MB'})).status,'disputed')
   assert.equal((await call('research',q)).action,'search_web')
   const next=await call('record_fact',{...f,replace:true})
   assert.equal((await call('sources',{id:1})).status,'superseded')
   await call('feedback',{id:next.id,note:'复查测量方法'})
   assert.equal((await call('review_queue',{}))[0].status,'pending')
   assert.match(readFileSync(join(data,'wiki','index.md'),'utf8'),/实验/)
   await call('record_fact',{...f,scope:'Widget',version:'1.2',key:'兼容',tags:['Widget 1.20']})
   const bad=await call('lookup',{query:'Widget 1.20 兼容'})
   assert.deepEqual(bad.preview,[])
   assert.deepEqual(bad.candidates,[])
   assert.deepEqual((await call('semantic_search',{scope:'Widget',version:'1.2',query:'Widget 1.20 兼容'})).hits,[])
   assert.ok((await call('maintenance',{})).index.available)
 })
})
