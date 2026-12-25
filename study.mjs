import {z} from 'zod'
import {buildQueue} from './maintenance.mjs'
import {isFresh} from './intent.mjs'
import {identityFilter,rankCandidates} from './ranking.mjs'

const positive=z.number().int().positive().safe()
const publicText=n=>z.string().trim().min(1).max(n).refine(s=>!/(?:[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]|[a-z]:[\\/]|(?:\/Users|\/home)\/|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/\S+|(?:api[_-]?key|password|access[_-]?token|密码|密钥)\s*[:=：]|bearer\s+\S{8,})/iu.test(s),'请先去掉网址、本机路径、凭证和个人信息。来源链接只填在事实来源中。')
const question=publicText(240)
const questions=z.array(question).max(16)
const context={scope:publicText(120),version:publicText(100)}
const normalized=s=>s.normalize('NFKC').toLowerCase().replace(/[\s，,。?!？！]/gu,'')
const unresolved=new Set(['review','open'])
const topicId=positive.describe('专题编号，不是事实编号')

// A common mistake is putting the full research goal in scope and a product name
// in version. Return existing choices, never merge two branches on a fuzzy match.
export function contextChoices(request,rows){
  const fold=s=>s.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase()
  const name=fold(request.scope),v=fold(request.version)
  const choices=new Map()
  for(const {scope,version} of rows){
    if(scope===request.scope&&version===request.version)return []
    const label=fold(scope),edition=fold(version)
    const extendsLabel=name.startsWith(label)&&/^[\s·:：/（(、-]/u.test(name.slice(label.length))
    const expanded=fold(scope+' '+version)
    const sameVersion=v===edition||v===expanded||v===label&&label.endsWith(' '+edition)
    if(sameVersion&&(name===label||extendsLabel||name===expanded)){
      const key=JSON.stringify([scope,version])
      if(!choices.has(key))choices.set(key,{scope,version})
    }
  }
  return [...choices.values()].slice(0,5)
}

// The host supplies domain-specific questions. These starting points also support
// simple clients sending only a topic title and existing fact keys.
export function outline({query,questions:custom=[],needs=[]}){
  const title=query.replace(/^(?:请|帮我|深入研究|系统学习|系统研究|专题调研|研究一下|学习一下|\s)+/u,'').trim().slice(0,95)||query.slice(0,95)
  const decision=/选购|购买|取舍|挑选|选型|怎么选|对比|比较|性价比|推荐|区别|优劣|\bvs\b|choos|compar/i
  const problem=/排查|故障|报错|无信号|异常|无法|失败|修复|崩溃|排错|troubleshoot|debug/i
  const method=/操作|流程|入门|使用|部署|搭建|设置|制作|配置|安装|练习|如何|教程|上手|接线|setup|how to/i
  const prompts=problem.test(title)?
    ['怎样复现并分辨常见故障？','哪些条件最容易引发故障，怎样逐个排除？','优先尝试哪些可逆修复，怎样验证结果？','什么情况下应停止尝试或换方案？']:
    decision.test(title)?
    ['哪些硬性条件会排除备选方案？','同等条件下各方案的实际收益和总成本如何？','不同使用场景下优先选什么？','哪些反例或限制会改变选择？']:
    method.test(title)?
    ['开始前需要哪些条件，适用于哪些环境？','怎样完成最小可行操作？','如何检验效果并改进？','最常见的失败原因和处理办法有哪些？']:
    ['关键概念及适用范围是什么？','哪些机制决定结果，依据是什么？','如何在实际场景中应用和检验？','有哪些例外、反例或尚存分歧？']
  const base=custom.length?custom:prompts.map(q=>title+' · '+q)
  const extra=needs.filter(k=>!base.some(q=>normalized(q).includes(normalized(k)))).map(k=>k+'的适用条件和依据是什么？')
  const out=[...new Map([...extra,...base].map(q=>[normalized(q),q])).values()]
  if(!out.length||out.length>16)throw Error('请合并重复问题，每个专题容纳 1 至 16 个问题。')
  return out
}

export function summary(t){
  const {id,scope,version,title,state,answered,total,revision,updatedAt}=t
  return {id,title,scope,version,revision,state,answered,total,updatedAt,
    gaps:t.questions.filter(q=>q.state!=='answered').map(q=>q.id)}
}

// Discovery is deliberately separate from reuse. Cross-topic hints never contain an answer.
export function findTopics(topics,query,ids=[]){
  const n=normalized(query)
  const seen=new Set(ids)
  const scored=topics.map(t=>{
    const title=normalized(t.title)
    const exact=n===title?3:n.length>=3&&title.length>=3&&(n.includes(title)||title.includes(n))?2:0
    const factHit=t.questions.some(q=>q.factIds.some(id=>seen.has(id)))
    const fromText=t.questions.some(q=>n.length>=4&&normalized(q.question).includes(n))
    return {t,score:exact+(factHit?1:0)+(fromText?1:0)}
  })
  return scored.filter(s=>s.score).sort((a,b)=>b.score-a.score||b.t.id-a.t.id).slice(0,5).map(s=>summary(s.t))
}

function searchHints(t,q){
  const context=t.scope.endsWith(' '+t.version)?t.scope:[t.scope,t.version].join(' ')
  const focus=q.question.includes(t.title)?q.question:t.title+' '+q.question
  const base=focus.includes(context)?focus:context+' '+focus
  const follow=/反例|争议|局限|限制|例外|失败|故障|问题|风险/u.test(q.question)
    ?'已知问题 复现条件 变更记录':/选择|差异|成本|收益|比较|取舍|性能/u.test(q.question)
    ?'对比 实测 数据 测试条件':'实践案例 独立验证 适用条件'
  return [base+' 原始资料 官方说明',base+' '+follow]
}

function evidenceInfo(t,rows){
  const facts=new Map(rows.map(f=>[f.id,f]))
  const linked=new Set(t.questions.filter(q=>q.state==='answered').flatMap(q=>q.factIds))
  const sources=new Map()
  const origins=new Set()
  let firsthand=false
  for(const id of linked){
    const f=facts.get(id)
    if(f?.status!=='current')continue
    for(const s of f.sources){
      let url
      try{url=new URL(s.url)}catch{continue}
      if(!['http:','https:'].includes(url.protocol)||url.username||url.password)continue
      url.hash=''
      const origin=(s.origin||url.hostname.replace(/^www\./,'')).trim().toLowerCase()
      origins.add(origin)
      if(['official','primary','test'].includes(s.kind))firsthand=true
      if(!sources.has(url.href))sources.set(url.href,{title:s.title,url:url.href,kind:s.kind,factIds:[]})
      const entry=sources.get(url.href)
      if(!entry.factIds.includes(id))entry.factIds.push(id)
    }
  }
  return {facts:linked.size,sourceCount:sources.size,originCount:origins.size,
    caution:linked.size===0?'':!firsthand?'只有转述或社区经验，先补一手资料或明确限定。':
      origins.size===1?'来源集中在同一发布者，实际效果和横向比较须另核实。':'',
    sources:[...sources.values()].slice(0,12)}
}

export function studyTools({topics,db,retrieve,after}){
  async function progress(id,justChecked=new Set()){
    let t=topics.get(id)
    const work=[]
    const focus=t.questions.filter(q=>unresolved.has(q.state))
      .sort((a,b)=>Number(b.state==='review')-Number(a.state==='review'))
    // Don't repeat a failed investigation just because the topic was reopened.
    // If a later study has contributed a new lead, offer it without auto-endorsing it.
    if (focus.length<3 && t.questions.some(q=>q.state==='blocked')) {
      const newest=db.search({scope:t.scope,version:t.version,query:''}).find(f=>f.status==='current')?.id??0
      focus.push(...t.questions.filter(q=>q.state==='blocked'&&newest>q.lastFactId))
    }
    for(const q of focus){
      if(work.length>=3)break
      // A subject label in every generated heading is not evidence for every question.
      const probe=q.question.startsWith(t.title+' · ')?q.question.slice(t.title.length+3):q.question
      const {rows,similar}=await retrieve(probe,t)
      const lexical=rankCandidates(rows.filter(identityFilter(probe)),probe).map(h=>h.fact.id)
      const ids=new Set([...lexical,...similar.map(f=>f.id)].filter(fid=>q.state!=='blocked'||fid>q.lastFactId))
      const byId=new Map(rows.map(f=>[f.id,f]))
      const evidence=[...ids].map(i=>byId.get(i)).filter(f=>f?.status==='current').slice(0,4)
        .map(({id,key,claim})=>({id,key,claim:claim.slice(0,300)}))
      if(q.state==='blocked'&&!evidence.length)continue
      const search=q.fresh||isFresh(q.question)||isFresh(t.title)||!evidence.length||
        buildQueue(rows).some(item=>ids.has(item.id)&&item.reason==='expiring')
      work.push({questionId:q.id,action:search?'search_web':'inspect_sources',evidence,requiresCheck:Boolean(q.fresh),
        ...(q.state==='blocked'?{newLead:true}:{}),
        searches:search?searchHints(t,q):[]})
    }
    // Re-read after asynchronous embedding, including feedback from another client.
    const latest=topics.get(id)
    const rows=db.search({scope:latest.scope,version:latest.version,query:''})
    const current=new Set(rows.filter(f=>f.status==='current').map(f=>f.id))
    const changed=latest.revision!==t.revision||latest.questions.some((q,i)=>q.state!==t.questions[i]?.state)
    t=latest
    if(changed)work.length=0
    for(const item of work){
      item.evidence=item.evidence.filter(f=>current.has(f.id))
      if(!item.evidence.length&&item.action==='inspect_sources'){
        item.action='search_web'
        item.searches=searchHints(t,t.questions.find(q=>q.id===item.questionId))
      }
    }
    const due=new Set(buildQueue(rows).filter(a=>a.reason==='expiring').map(a=>a.id))
    const refresh=t.questions.filter(q=>q.fresh||(q.state==='answered'&&!justChecked.has(q.id)&&
      (isFresh(q.question)||isFresh(t.title)||q.factIds.some(fid=>due.has(fid))))).map(q=>q.id)
    const action=changed?'reload':work.some(w=>w.requiresCheck)?'verify':t.state==='complete'?(refresh.length?'verify':'done'):
      t.state==='blocked'&&!work.length?'blocked':t.state==='summarize'?'summarize':work[0]?.action??'reload'
    const next={
      reload:'专题已变更，先用 topic_status 读取最新 revision。',
      verify:'逐项重查 refresh 对应的原文。确认后用 topic_update 提交 answers，每项附 checkedNow=true 和有效 factIds。不能确认则写 blocks，不得引用旧摘要。',
      done:'按当前需求提炼建议和适用条件。仅在用户要求时展开完整专题。',
      blocked:'说明仍无证据的问题，保留已核实部分。有新的线索时用 topic_update 的 answers 补答或 reopen 重开。',
      summarize:'检查各题证据和例外。仍有重要盲区用 addQuestions 补充，否则用 topic_update 的 brief 写入简短实用建议。',
      inspect_sources:'先用 sources 检查候选原文，只为缺口查网页。按题绑定已核实的编号，不能因语义相近就算完成。',
      search_web:'使用宿主搜索工具核对原文。新事实先 record_fact，再把真实编号绑定到对应问题。'
    }[action]
    const instructions=['search_web','inspect_sources'].includes(action)
      ?' 用 topic_update 提交 answers 或 blocks，可同时 addQuestions。根据返回的 work 继续，直到完成或无证据。':''
    return {...t,topicId:t.id,action,next:next+instructions,brief:action==='done'?t.brief:'',
      work,refresh,evidence:evidenceInfo(t,rows)}
  }

  return {
    learn_topic:[
      '用户要系统学习或专题研究时，开始或续学一个公开专题。先自行拟 3–6 个可验证问题传入 questions，再按 work 查证、记录事实、提交 topic_update，继续到结论。不要只给提纲。',
      {...context,query:publicText(600).describe('公开的专题标题，范围和版本请原样沿用 lookup 候选的 scope 和 version。不要传原始对话。'),
        distinct:z.boolean().default(false).describe('仅在确认相似分类的规则环境确实不同后设为 true'),
        questions:questions.optional().describe('具体问题，每题对应会改变判断的一项证据。省略则按目标生成初始提纲。'),
        needs:z.array(publicText(140)).max(12).default([]),fresh:z.boolean().default(false)},
      async a=>{
        if(!a.distinct){
          const choices=contextChoices(a,[...db.list(),...topics.list()])
          if(choices.length)return {action:'choose_context',choices,
            next:'尚未建档。若为同一产品和规则版本，沿用 choices 中原样的 scope、version 重新调用 learn_topic，把用途放在 query 中。若确为不同分支，传 distinct=true。自行比对，无需用户操作。'}
        }
        const result=after(()=>topics.start({scope:a.scope,version:a.version,title:a.query,questions:outline(a),
          append:a.questions??[],needs:a.needs,fresh:a.fresh}))
        const topic=result.saved??result
        const p=await progress(topic.id)
        return {...p,outline:p.questions.map(q=>q.question),searches:p.work.flatMap(w=>w.searches),
          warning:result.warning}
      }
    ],
    topic_status:[
      '不填 topicId 可列出已有专题，填入编号可恢复进度、读结论并查看下一批待查问题及依据。',
      {topicId:topicId.optional(),scope:context.scope.optional(),version:context.version.optional(),
        offset:z.number().int().nonnegative().default(0)},
      a=>{
        const matches=t=>(!a.scope||t.scope===a.scope)&&(!a.version||t.version===a.version)
        if(a.topicId){
          if(!matches(topics.get(a.topicId)))throw Error('专题范围或版本不符')
          return progress(a.topicId)
        }
        const rows=topics.list().filter(matches)
        return {count:rows.length,topics:rows.slice(a.offset,a.offset+40).map(summary)}
      }
    ],
    topic_update:[
      '提交专题进展并取得下一批任务。answers 必须绑定同版本有效事实。blocks 标明缺证原因。若所有题已回答，可在同一请求写入可复用的简短 brief。revision 不符时重新读取。',
      {topicId,revision:positive,answers:z.array(z.object({
          questionId:positive,answer:publicText(800),factIds:z.array(positive).min(1).max(12),
          checkedNow:z.boolean().optional().describe('只有本轮确实重新打开原文核实后才填 true，强制复核必须填写')
        }).strict()).max(16).optional(),
        blocks:z.array(z.object({questionId:positive,reason:publicText(400)}).strict()).max(16).optional(),
        addQuestions:questions.optional(),reopen:z.array(positive).max(16).optional(),
        brief:publicText(800).optional().describe('结论、用法和改变选择的条件，勿含个人信息或未查证推测')},
      async a=>{
        const result=after(()=>topics.update(a))
        const checked=new Set(a.answers?.filter(q=>q.checkedNow).map(q=>q.questionId))
        return {...await progress(a.topicId,checked),warning:result.warning}
      }
    ]
  }
}
