import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {identityFilter} from './ranking.mjs'

const MODEL='Xenova/bge-small-zh-v1.5'
// Transformers 4 changed the tokenizer and ONNX runtime. Rebuild derived
// vectors once so a query and its candidates use the same encoder.
const signature=MODEL+'@75c43b06:q8:cls:transformers4'
let encoder
async function load(){
  const {env,pipeline}=await import('@huggingface/transformers')
  env.allowRemoteModels=false
  env.allowLocalModels=true
  env.useFSCache=false
  env.localModelPath=join(import.meta.dirname,'models')+'/'
  return pipeline('feature-extraction',MODEL,{local_files_only:true,dtype:'q8',device:'cpu',
    session_options:{intraOpNumThreads:2,interOpNumThreads:1}})
}
async function vectors(texts){
  const p=await (encoder??=load().catch(e=>{encoder=null;throw e}))
  const output=await p(texts,{pooling:'cls',normalize:true})
  return output.tolist().map(row=>{
    if(row.length!==512||!row.every(Number.isFinite))throw Error('invalid vector')
    return Float32Array.from(row)
  })
}
function document(f){
  // English slugs can dominate a short Chinese claim. Preserve them in the lexical index.
  if (/\p{Script=Han}/u.test(f.claim) && !/\p{Script=Han}/u.test(f.key) && f.claim.length>=15) return f.claim
  return [f.scope,f.key,f.claim,...f.tags].join('。')
}
function digest(text){
  return createHash('sha256').update(signature).update(text).digest('hex')
}
function dot(a,b){
  let score=0
  for(let j=0;j<a.length;j++)score+=a[j]*b[j]
  return score
}

// This index can be discarded and rebuilt. Never persist queries, private notes or source text.
export async function semantic(data,rows,query=null,{threshold=0.55,limit=8}={}){
  let cache
  try{
    if(process.env.RESEARCH_SEMANTIC==='off')return {available:false,error:'本地语义检索已关闭',hits:[]}
    const active=rows.filter(f=>f.status==='current')
    const eligible=query===null?active:active.filter(identityFilter(query))
    if(query!==null && !eligible.length)return {available:true,hits:[],indexed:0}
    cache=new DatabaseSync(join(data,'semantic.sqlite'))
    cache.exec('PRAGMA busy_timeout=4000; CREATE TABLE IF NOT EXISTS vectors (id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, value BLOB NOT NULL) STRICT')
    const read=cache.prepare('SELECT value FROM vectors WHERE id=? AND fingerprint=?')
    const write=cache.prepare('INSERT OR REPLACE INTO vectors VALUES (?,?,?)')
    const indexed=new Map(), missing=[]
    for(const f of eligible){
      const text=document(f), key=digest(text)
      const bytes=read.get(f.id,key)?.value
      if(bytes?.length===2048){
        const v=new Float32Array(bytes.slice().buffer)
        if(Math.abs(dot(v,v)-1)<0.005){indexed.set(f.id,v);continue}
      }
      missing.push({id:f.id,text,key})
    }
    for(let i=0;i<missing.length;i+=12){
      const batch=missing.slice(i,i+12)
      const vs=await vectors(batch.map(b=>b.text))
      cache.exec('BEGIN IMMEDIATE')
      try{
        for(const [j,b] of batch.entries()){
          write.run(b.id,b.key,Buffer.from(vs[j].buffer))
          indexed.set(b.id,vs[j])
        }
        cache.exec('COMMIT')
      }catch(e){cache.exec('ROLLBACK');throw e}
    }
    const result={available:true,model:MODEL,indexed:indexed.size,created:missing.length,hits:[]}
    if(query===null){
      const remove=cache.prepare('DELETE FROM vectors WHERE id=? AND fingerprint=?')
      for(const r of cache.prepare('SELECT id,fingerprint FROM vectors').all())
        if(!indexed.has(r.id))remove.run(r.id,r.fingerprint)
      return result
    }
    const [q]=await vectors([query])
    result.hits=Array.from(indexed,([id,v])=>({id,score:Number(dot(q,v).toFixed(4))}))
      .filter(h=>h.score>=threshold).sort((a,b)=>b.score-a.score||b.id-a.id).slice(0,limit)
    return result
  }catch(e){
    console.error('semantic:',e.message)
    return {available:false,hits:[],error:'本地向量索引不可用，请检查模型和缓存。已保留关键词检索。'}
  }finally{cache?.close()}
}
