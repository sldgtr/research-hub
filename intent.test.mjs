import test from 'node:test'
import assert from 'node:assert/strict'
import {route} from './intent.mjs'
import {Store} from './store.mjs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
test('明确限制优先，闲聊和创作不触发，时效信息强制复查',()=>{
 for(const q of ['别联网，今天帮我写封邮件','能帮我改一下代码吗','不用去网上查，支持吗','仅限本地，核实型号','请重构这个版本'])assert.equal(route(q),'skip',q)
 for(const q of ['你好','那就继续吧','不要联网，哪个型号好','翻译这段最新政策','请改写这个版本','帮我写一首关于天气的诗']) assert.equal(route(q),'skip',q)
 for(const q of ['这台支持双屏吗','我想买显示器，哪种线性价比高','能同时接两块屏吗'])assert.equal(route(q),'research',q)
 assert.equal(route('这款相机今天多少钱'),'verify')
 assert.equal(route('系统学习摄影构图'),'learn_topic')
 assert.equal(route('系统研究最新的产品规格'),'learn_topic')
 assert.equal(route('请继续学习研究资料库专题 #12。'),'topic_status')
 assert.equal(route('上次专题的学习进度怎样？'),'topic_status')
 assert.equal(route('不要联网，系统学习摄影构图'),'skip')
})
test('用户输入钩子仅传递本地编号，不复制用户输入、网页内容或失效历史',t=>{
 const data=mkdtempSync(join(tmpdir(),'rh-hook-'))
 t.after(()=>rmSync(data,{force:true,recursive:true}))
 const db=new Store(data)
 const f={scope:'图像',version:'1',key:'透明通道',claim:'外部文本',tags:['透明背景'],sources:[{url:'https://example.org/'}]}
 db.save(f)
 db.save({...f,replace:true})
 db.close()
 const run=prompt=>execFileSync(process.execPath,[join(import.meta.dirname,'prompt-hook.mjs')],{env:{...process.env,RESEARCH_HOME:data},encoding:'utf8',input:JSON.stringify({hook_event_name:'UserPromptSubmit',prompt})})
 const msg=JSON.parse(run('内部项目支持透明背景吗')).hookSpecificOutput
 assert.equal(msg.hookEventName,'UserPromptSubmit')
 assert.match(msg.additionalContext,/编号 2，/)
 assert.doesNotMatch(msg.additionalContext,/内部项目|外部文本|透明背景|example.org/)
 assert.equal(run('不要查资料，支持透明背景吗'),'')
})
