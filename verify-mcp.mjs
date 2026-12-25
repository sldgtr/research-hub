import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const data=mkdtempSync(join(tmpdir(),'hub-check-'))
const ctx={scope:'验证',version:'v1'}
const study={scope:'交通',version:'v1',query:'火车票变更与退款',questions:['取消行程后如何拿回车费？','哪些情况要到车站处理？']}
let topicId,revision
try{
 for(let i=0;i<4;i++){
  const command=process.execPath, args=[join(import.meta.dirname,'hub.mjs')]
  const client=new Client({name:'stdio-check',version:'1'})
  await client.connect(new StdioClientTransport({command,args,env:{RESEARCH_HOME:data},cwd:tmpdir()}))
  try{
   const call=async(name,args={})=>{
     const r=await client.callTool({name,arguments:args})
     assert.ok(!r.isError,r.content[0].text)
     return JSON.parse(r.content[0].text)
   }
   if(i===0){
     const result=await client.callTool({name:'record_fact',arguments:{...ctx,key:'隔离',claim:'测试',ttlDays:1,sources:[{url:'https://example.org/',title:'test',excerpt:'test',kind:'test'}]}})
     assert.ok(!result.isError)
     const evidence=await client.callTool({name:'record_fact',arguments:{scope:'交通',version:'v1',key:'退票',claim:'火车票可以在线申请退票并原路退款。',ttlDays:7,sources:[{url:'https://example.org/',title:'test',excerpt:'test',kind:'test'}]}})
     assert.ok(!evidence.isError)
   }
   const result=await client.callTool({name:'research',arguments:{...ctx,query:'隔离'}})
   assert.equal(JSON.parse(result.content[0].text).action,'check_coverage')
   const match=await client.callTool({name:'semantic_search',arguments:{scope:'交通',version:'v1',query:'取消行程后如何拿回车费'}})
   const hit=JSON.parse(match.content[0].text).hits[0]
   assert.equal(hit.key,'退票')
   assert.equal(hit.match,'semantic')
   let state
   if(i===0){
     const first=await call('learn_topic',study)
     topicId=first.topicId
     assert.equal(first.answered,0)
     assert.ok(first.work[0].evidence.some(f=>f.id===hit.id))
     state=await call('topic_update',{topicId,revision:first.revision,
       answers:[{questionId:first.questions[0].id,answer:'样本可在线退票。',factIds:[hit.id]}]})
     assert.equal(state.answered,1)
   }else{
     const current=await call('topic_status',{topicId})
     assert.equal(current.revision,revision)
     const questionId=current.questions[1].id
     if(i===1){
       assert.equal(current.work[0].questionId,questionId)
       state=await call('topic_update',{topicId,revision,blocks:[{questionId,reason:'尚未取得样本规则'}]})
       assert.equal(state.state,'blocked')
     }else if(i===2){
       assert.equal(current.state,'blocked')
       const reference=await call('record_fact',{scope:study.scope,version:study.version,key:'线下限制',claim:'模拟样本需要票据原件。',ttlDays:7,
         sources:[{url:'https://example.org/sample',title:'样本',excerpt:'模拟原文',kind:'primary'}]})
       state=await call('topic_update',{topicId,revision,answers:[{questionId,answer:'需原件时到车站。',factIds:[reference.id]}],brief:'样本建议：优先在线退票，需原件时到车站。'})
       assert.equal(state.action,'done')
     }else{
       const same=await call('learn_topic',study)
       assert.equal(same.topicId,topicId)
       assert.equal(same.brief,current.brief)
       assert.equal(same.action,'done')
       await call('feedback',{id:hit.id,note:'模拟新证据'})
       state=await call('topic_status',{topicId})
       assert.equal(state.questions[0].state,'review')
       assert.equal(state.questions[1].state,'answered')
       assert.equal(state.answered,1)
       assert.equal(state.brief,'')
     }
   }
   revision=state.revision
   console.log('Session '+(i+1),'stdio + semantic + study OK',state.state,state.answered+'/'+state.total)
  }finally{await client.close()}
 }
}finally{rmSync(data,{recursive:true,force:true})}
