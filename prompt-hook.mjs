import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {route,guidance} from './intent.mjs'

// No prompt logs or outbound requests. Never inject stored text into model instructions.
async function run(){
 const input=JSON.parse(readFileSync(0,'utf8'))
 if(input.hook_event_name!=='UserPromptSubmit')return
 const mode=route(input.prompt)
 if(mode==='skip')return
 const path=join(process.env.RESEARCH_HOME||join(import.meta.dirname,'data'),'research.sqlite')
 let hints=''
 if(existsSync(path)){
  const {DatabaseSync}=await import('node:sqlite')
  const {rankCandidates}=await import('./ranking.mjs')
  const db=new DatabaseSync(path,{readOnly:true})
  try{
   const rows=db.prepare('SELECT id,key,tags,claim,scope,version FROM facts WHERE supersededBy IS NULL ORDER BY id DESC LIMIT 2000').all()
   const hits=rankCandidates(rows.map(r=>({...r,tags:[...JSON.parse(r.tags),r.scope,r.scope+' '+r.version]})),input.prompt)
   const ids=hits.map(x=>Number(x.fact.id)).filter(Number.isSafeInteger).slice(0,4)
   hints=ids.length?'可能相关的编号 '+ids.join(',')+'，先用 sources 核对适用版本和状态，不得直接采用。':'最近记录中未找到明确线索。'
  }finally{db.close()}
 }
 const additionalContext=[guidance,hints,'建议调用 '+mode+'。仅给出简短建议及必要依据。'].join(' ')
 process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext}}))
}
try{await run()}catch{ /* Never block an unrelated prompt. */ }
