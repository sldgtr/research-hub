import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { publishFile } from './publish-file.mjs';
import { join } from 'node:path';

const labels = ['当前可用', '待复查', '已过期', '存在冲突', '历史记录'];
function records(store) {
  const now = Date.now();
  return store.list().map(f => {
    const { id, scope, version, key, claim, tags, sources, status, expiresAt } = f;
    const expiry = expiresAt == null || expiresAt === '' ? Infinity :
      typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
    let group = 1;
    if (status === 'disputed' || /conflict/.test(status)) group = 3;
    else if (['superseded','archived','replaced','historical','retired'].includes(status)) group = 4;
    else if (status === 'expired' || expiry <= now) group = 2;
    else if (status === 'current' && expiry > now) group = 0;
    return { id, scope, version, key, claim, tags, status, group, expiresAt,
      createdAt:f.createdAt, feedback:f.feedback ?? [], sources: sources.map(({url,title,excerpt,kind,origin}) => {
        let href;
        try {
          const u = new URL(url);
          if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) href = u.href;
        } catch { /* Local references are plain text. */ }
        return {url,title,excerpt,kind,origin,href};
      }) };
  }).sort((a,b) => b.id - a.id);
}

function md(value) {
  return String(value ?? '').replace(/[\s\u0000-\u001f]+/g,' ').trim()
    .replace(/[\\`*_{}[\]()#+.!|~$-]/g,'\\$&')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

function entry(f) {
  const lines = ['### ' + md(f.key) + ' · #' + f.id, '', md(f.claim), '',
    '状态 ' + md(f.status) + '　｜　到期 ' + md(f.expiresAt ?? '未设置') +
    '　｜　标签 ' + (f.tags.map(md).join('、') || '无'), '', '**来源**', ''];
  if (!f.sources.length) lines.push('暂无来源');
  for (const s of f.sources) {
    const title = md(s.title || s.url || '未命名来源');
    const link = s.href ? '[' + title + '](<' + s.href.replaceAll('&','&amp;') + '>)' :
      title + ' ' + md(s.url);
    lines.push('- ' + link + '　' + [s.kind,s.origin].filter(Boolean).map(md).join(' · '));
    if (s.excerpt) lines.push('  > ' + md(s.excerpt));
  }
  return lines.join('\n');
}

export function exportWiki(store, dataDir, studies=[]) {
  const dir = join(dataDir, 'wiki');
  const facts = records(store);
  const topics = Map.groupBy(facts, f => JSON.stringify([f.scope,f.version]));
  mkdirSync(dir, {recursive:true});
  if (!lstatSync(dir).isDirectory()) throw new Error('wiki 必须为普通目录');
  function publish(name, body) {
    const tmp = join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, body + '\n', {flag:'wx'});
    try { publishFile(tmp, join(dir,name)); }
    catch (err) {
      try { rmSync(tmp, {force:true}); } catch { /* preserve the publish error */ }
      throw err;
    }
  }
  const index = ['# 研究专题索引', '', '仅「当前可用」栏可直接引用。其余记录供复查与追溯。', ''];
  if (studies.length) {
    const byId = new Map(facts.map(f=>[f.id,f]));
    const states = {open:'待查',review:'证据待复核',blocked:'缺证据',answered:'已回答'};
    const phase = {active:'学习中',blocked:'待补证',summarize:'待总结',complete:'已完成'};
    index.push('## 专题学习','');
    for (const t of topicViews(studies, store)) {
      const file = 'study-' + t.id + '.md';
      const title = md(t.title);
      const info = [md(t.scope),md(t.version),phase[t.state],t.answered + ' / ' + t.total].join(' · ');
      const lines = ['# '+title,'[返回索引](index.md)','专题 #'+t.id+' · '+info];
      if (t.state==='complete') lines.push('## 使用建议',md(t.brief));
      const ids = new Set();
      for (const [i,q] of t.questions.entries()) {
        lines.push('## '+(i+1)+'. '+md(q.question),states[q.state]);
        if(q.state==='answered') {
          lines.push(md(q.answer),'依据　'+q.factIds.map(id=>'[#'+id+'](#fact-'+id+')').join('、'));
          for(const id of q.factIds) ids.add(id);
        } else if(q.state==='blocked') lines.push(md(q.reason));
        else if(q.state==='review') lines.push('原结论暂停使用。请重新核对资料 '+q.factIds.map(id=>'#'+id).join('、')+'。');
      }
      if(ids.size) lines.push('## 资料与来源');
      for(const id of ids) {
        const fact=byId.get(id);
        if(fact?.group===0) lines.push('<a id="fact-'+id+'"></a>',entry(fact));
      }
      publish(file,lines.join('\n\n'));
      index.push('- ['+title+']('+file+')　'+info);
    }
    index.push('','## 按范围浏览事实','');
  }
  for (const [identity, rows] of topics) {
    const {scope, version} = rows[0];
    const title = md(scope) + ' · ' + (md(version) || '未指定版本');
    const name = 'topic-' + createHash('sha256').update(identity).digest('hex').slice(0,24) + '.md';
    const page = ['# ' + title, '[返回索引](index.md)', '仅「当前可用」栏可直接引用。'];
    const counts = labels.map((label,i) => {
      const section = rows.filter(r => r.group === i);
      page.push('## ' + label, section.map(entry).join('\n\n') || '暂无记录');
      return label + ' ' + section.length;
    });
    publish(name,page.join('\n\n'));
    index.push('- [' + title + '](' + name + ')　' + counts.join(' / '));
  }
  if (!topics.size) index.push('暂无专题');
  publish('index.md', index.join('\n'));
  return {dir, index:join(dir,'index.md'), topics:topics.size, facts:facts.length};
}

function topicViews(topics, store) {
  if (!Array.isArray(topics)) throw Error();
  if (!topics.length) return [];
  const current = new Set(store.list().filter(f => f.status === 'current' &&
    (!f.expiresAt || new Date(f.expiresAt).getTime() > Date.now())).map(f => f.id));
  const validId = id => Number.isSafeInteger(id) && id > 0;
  const text = value => typeof value === 'string' ? value : '';
  return topics.map(t => {
    if (!validId(t.id) || !['active','blocked','summarize','complete'].includes(t.state)) throw Error();
    const questions = t.questions.map(q => {
      if (!['open','review','blocked','answered'].includes(q.state)) throw Error();
      const factIds = q.factIds.filter(validId);
      const verified = q.state === 'answered' && !q.needsRefresh && !q.fresh && text(q.answer).trim() && factIds.length > 0 &&
        factIds.length === q.factIds.length && factIds.every(id => current.has(id));
      return {question:text(q.question), factIds,
        state:!verified && q.state === 'answered' ? 'review' : q.state,
        answer:verified ? q.answer : '', reason:q.state === 'blocked' ? text(q.reason) : ''};
    });
    const total = questions.length;
    const answered = questions.filter(q => q.state === 'answered').length;
    const ready = total > 0 && total === answered && total === t.total && answered === t.answered;
    const state = !ready && ['complete','summarize'].includes(t.state) ? 'active' : t.state;
    return {id:t.id, scope:text(t.scope), version:text(t.version), title:text(t.title),
      state, answered, total, brief:state === 'complete' ? text(t.brief) : '', questions};
  });
}

function client(labels) {
  const get = id => document.getElementById(id);
  const scopeName = f => f.scope.endsWith(' '+f.version) ? f.scope : [f.scope,f.version].filter(Boolean).join(' / ');
  function add(parent, tag, text, cls) {
    const el = document.createElement(tag);
    el.textContent = text ?? '';
    if (cls) el.className = cls;
    parent.append(el);
    return el;
  }
  let rows = [], selected = -1, limit = 40;
  let hits = null, request = 0, target = null;
  const q = get('q'), status = get('searchStatus');
  function resetSearch(id = null) {
    request++;
    hits = null;
    target = id;
    limit = 40;
    status.textContent = id === null ? '' : '正在查看记录 #' + id;
    get('keyword').hidden = id === null;
    get('semantic').disabled = false;
    render();
  }
  get('search').onsubmit = async event => {
    event.preventDefault();
    const query = q.value.trim();
    resetSearch();
    if (!query) return q.focus();
    const current = request;
    status.textContent = '正在按语义查找…';
    get('semantic').disabled = true;
    try {
      const response = await fetch('/api/semantic', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({query}), signal:AbortSignal.timeout(30000)
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      if (current !== request) return;
      if (!result.available) throw Error();
      hits = new Map(result.hits.map(h => [h.id,h.score]));
      status.textContent = '语义结果按相关度排列，编辑搜索词可切回关键词。';
      get('keyword').hidden = false;
      render();
    } catch {
      if (current === request) status.textContent = '语义查找暂不可用，已保留关键词结果。';
    } finally {
      if (current === request) get('semantic').disabled = false;
    }
  };
  function locate(id) {
    if (!rows.some(r => r.id === id)) {
      get('msg').textContent = '列表中找不到 #' + id + '，请刷新核对。';
      return;
    }
    q.value = '';
    selected = -1;
    get('review').open = false;
    get('msg').textContent = '';
    resetSearch(id);
    get('list').firstElementChild.focus();
  }
  const reasons = {pending:'待核反馈',disputed:'结论冲突',stale:'依赖失效',
    expired:'已过期',expiring:'即将到期',duplicate:'跨键重复'};
  let refresh = 0;
  async function maintenance() {
    const current = ++refresh;
    const summary = get('maintenance'), queue = get('queue');
    summary.textContent = '正在读取维护状态…';
    queue.replaceChildren();
    try {
      const res = await fetch('/api/maintenance', {signal:AbortSignal.timeout(10000)});
      if (!res.ok) throw Error();
      const data = await res.json();
      if (current !== refresh) return;
      summary.textContent = '维护状态 · 共 ' + data.total + ' 条，待复核 ' + data.needsReview +
        ' 条　检查时间 ' + (data.checkedAt ? new Date(data.checkedAt).toLocaleString('zh-CN') : '未知');
      if (!data.queue.length) add(queue,'small','暂无复核待办。');
      for (const item of data.queue) {
        const box = add(queue,'section');
        add(box,'b',Object.hasOwn(reasons,item.reason) ? reasons[item.reason] : item.reason,'warn');
        add(box,'small',['优先级 ' + item.priority,item.scope,item.version,item.key].join(' / '));
        add(box,'p',item.next);
        add(box,'button','定位 #' + item.id).onclick = () => locate(item.id);
        for (const id of item.relatedIds)
          add(box,'button','相关 #' + id).onclick = () => locate(id);
      }
    } catch {
      if (current !== refresh) return;
      summary.textContent = '维护状态暂不可用，可继续查找资料。';
      queue.replaceChildren();
    }
  }
  const questionLabels = {open:'待查', review:'待复核', blocked:'缺证据', answered:'已完成'};
  function showTopic(parent, topic) {
    const card = add(parent,'details');
    const summary = add(card,'summary');
    add(summary,'strong','#' + topic.id + '　' + topic.title);
    add(summary,'small',scopeName(topic));
    const line = add(summary,'span','','progressline');
    const progress = add(line,'progress');
    progress.max = topic.total || 1;
    progress.value = topic.answered;
    progress.setAttribute('aria-label','已完成问题');
    add(line,'span',topic.answered + ' / ' + topic.total);
    const counts = add(line,'span','','counts');
    for (const [state,label] of Object.entries(questionLabels)) {
      const n = topic.questions.filter(item => item.state === state).length;
      if (n) add(counts,'b',label + ' ' + n,state === 'answered' ? 'ok' : 'warn');
    }
    if (topic.state === 'summarize') add(counts,'b','待总结','warn');
    if (topic.brief) {
      const lead=add(card,'div','','lead');
      add(lead,'strong','短结论');
      add(lead,'p',topic.brief);
    }
    const copy = add(card,'button','复制续学指令');
    const notice = add(card,'small','粘贴到任意已接入的对话中即可续学。','copyhint');
    notice.setAttribute('role','status');
    copy.onclick = async () => {
      const prompt = '请继续学习研究资料库专题 #' + topic.id + '。';
      try {
        await navigator.clipboard.writeText(prompt);
        notice.textContent = '已复制，可粘贴到对话中。';
      } catch {
        notice.textContent = '请手动复制以下指令';
        add(notice,'p',prompt);
      }
    };
    if (!topic.questions.length) add(card,'small','还没有细分问题。');
    topic.questions.forEach((item,i) => {
      const box = add(card,'section');
      add(box,'b',questionLabels[item.state],item.state === 'answered' ? 'ok' : 'warn');
      add(box,'strong','　' + (i+1) + '. ' + item.question);
      if (item.answer) add(box,'p',item.answer);
      if (item.state === 'review') add(box,'small','原答案已隐藏，请核对证据后在对话中重新确认。');
      if (item.reason) add(box,'small',item.reason);
      const links = add(box,'div');
      for (const id of item.factIds)
        add(links,'button','定位证据 #' + id).onclick = () => locate(id);
    });
  }
  let topicRequest = 0;
  async function loadTopics(current) {
    const list = get('topics'), label = get('topicStatus');
    try {
      const response = await fetch('/api/topics',{signal:AbortSignal.timeout(10000)});
      if (!response.ok) throw Error();
      const topics = await response.json();
      if (current !== topicRequest) return;
      const complete = topics.filter(t => t.state === 'complete').length;
      label.textContent = topics.length ? '共 ' + topics.length + ' 个，已完成 ' + complete + ' 个' : '暂无专题';
      if (!topics.length) add(list,'small','在对话中提出想学习的专题，创建后刷新这里查看进度。');
      for (const topic of topics) showTopic(list,topic);
    } catch {
      if (current !== topicRequest) return;
      list.replaceChildren();
      label.textContent = '暂不可用，请稍后刷新。';
    }
  }
  get('refreshTopics').onclick = () => load().catch(() => {
    get('msg').textContent = '读取失败，请刷新重试。';
  });
  async function load() {
    const current = ++topicRequest;
    get('topics').replaceChildren();
    get('topicStatus').textContent = '正在读取…';
    try {
      const response = await fetch('/api/facts');
      if (!response.ok) throw Error();
      const facts = await response.json();
      if (current !== topicRequest) return;
      rows = facts;
    } catch {
      if (current !== topicRequest) return;
      get('topicStatus').textContent = '刷新失败，请稍后重试。';
      throw Error();
    }
    maintenance();
    loadTopics(current);
    render();
  }
  function render() {
    const words = get('q').value.trim().toLowerCase().split(/\s+/);
    const byId = hits && new Map(rows.map(r => [r.id,r]));
    const matches = target !== null ? rows.filter(r => r.id === target)
      : hits ? Array.from(hits.keys(), id => byId.get(id)).filter(Boolean)
      : rows.filter(r => {
          const haystack = JSON.stringify(r).toLowerCase();
          return words.every(w => haystack.includes(w));
        });
    get('tabs').replaceChildren();
    ['全部', ...labels].forEach((label,i) => {
      const n = i ? matches.filter(r => r.group === i-1).length : matches.length;
      const b = add(get('tabs'),'button',label + '  ' + n);
      b.setAttribute('aria-pressed',selected === i-1);
      b.onclick = () => { selected = i-1; limit = 40; render(); };
    });
    const list = get('list');
    list.replaceChildren();
    const visible = matches.filter(r => selected < 0 || selected === r.group);
    if (!visible.length) add(list,'p',rows.length ? '没有匹配的记录，请调整筛选条件。' : '暂无研究记录。');
    for (const f of visible.slice(0,limit)) {
      const card = add(list,'article');
      if (target !== null) card.tabIndex = -1;
      const meta = add(card,'header');
      if (hits) add(meta,'small','相关度 ' + hits.get(f.id).toFixed(3));
      add(meta,'b',labels[f.group], f.group ? 'warn' : 'ok');
      add(meta,'small',[scopeName(f), '#' + f.id].join('  /  '));
      add(card,'h2',f.key);
      add(card,'p',f.claim);
      add(card,'small',[...f.tags.map(t => '#' + t), '到期 ' + (f.expiresAt ? new Date(f.expiresAt).toLocaleDateString('zh-CN') : '未设置')].join('　'));
      const sources = add(card,'details');
      add(sources,'summary','查看来源 · ' + f.sources.length);
      for (const s of f.sources) {
        const box = add(sources,'section');
        const a = add(box,s.href ? 'a' : 'strong',s.title || s.url || '未命名来源');
        if (s.href) { a.href = s.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
        add(box,'small',[s.kind,s.origin,s.url].filter(Boolean).join(' · '));
        if (s.excerpt) add(box,'p',s.excerpt);
      }
      const history = add(card,'details');
      add(history,'summary','同一范围与条目的历史');
      history.ontoggle = () => {
        if (!history.open || history.childElementCount > 1) return;
        for (const r of rows.filter(r => r.scope === f.scope && r.key === f.key && r.id !== f.id)) {
          const box = add(history,'section');
          add(box,'small',['#'+r.id,r.version,labels[r.group]].join(' · '));
          add(box,'p',r.claim);
          for (const item of r.feedback) add(box,'p',item.createdAt + ' · ' + item.note);
        }
        if (history.childElementCount === 1) add(history,'p','暂无其他版本或记录。');
      };
      const feedback = add(card,'details');
      add(feedback,'summary','提交反馈');
      for (const item of f.feedback) add(feedback,'p',item.createdAt + ' · ' + item.note);
      const form = add(feedback,'form');
      const note = add(form,'textarea');
      note.placeholder = '哪里需要核实？请写明原因';
      note.setAttribute('aria-label','复查原因');
      note.required = true;
      note.maxLength = 1000;
      const submit = add(form,'button','标记待复查');
      form.onsubmit = async e => {
        e.preventDefault();
        if (!note.value.trim()) return note.focus();
        submit.disabled = true;
        try {
          const res = await fetch('/api/feedback',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({id:f.id,note:note.value})});
          if (!res.ok) throw Error();
        } catch {
          get('msg').textContent = '反馈未确认，请刷新核对。';
          submit.disabled = false;
          return;
        }
        get('msg').textContent = '已提交 #' + f.id + ' 的复查反馈。';
        load().catch(() => get('msg').textContent = '反馈已提交，列表刷新失败。');
      };
    }
    if (visible.length > limit) add(list,'button','再显示 40 条').onclick = () => {limit += 40; render();};
  }
  q.oninput = () => resetSearch();
  get('keyword').onclick = () => resetSearch();
  load().catch(() => get('msg').textContent = '读取失败，请刷新重试。');
}

function page(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>研究资料库</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
body{margin:0;background:linear-gradient(135deg,#e2ede8,transparent 46%) fixed,#f5f4ef;color:#193632;font:16px/1.65 system-ui,"Microsoft Yahei",sans-serif}
main{max-width:920px;margin:auto;padding:5vh 5vw 12vh}
h1,h2{font-family:Georgia,"Songti SC",SimSun,serif;margin:.4em 0;line-height:1.35}
h1{font-size:clamp(30px,6vw,46px)}
aside{font:600 12px monospace;letter-spacing:.2em;color:#156453}
input,textarea,button{font:inherit;color:inherit;border:1px solid #ccd9d4;border-radius:10px;background:#fff}
input,textarea{width:100%;padding:13px 16px}
input:focus,textarea:focus{outline:2px solid #37816d}
#search{display:flex;gap:8px;flex-wrap:wrap}
#search input{flex:1 1 240px;min-width:0}
#queue{max-height:42vh;overflow:auto;overflow-wrap:anywhere}
#queue button,#topics button{margin:6px 6px 0 0}
#learning{background:#fffefa;border:1px solid #dce2dc;border-radius:16px;padding:14px 18px;overflow-wrap:anywhere}
#learning>summary{font-size:17px}
#topicStatus{font-size:14px;color:#596d67}
#topics>details{padding-top:15px;margin:14px 0}
#topics>details[open]>summary{padding-bottom:4px}
#topics .lead{border-radius:10px;background:#eef6f0;padding:14px 18px;color:#13493e;margin:9px 0}
#topics .lead p{margin:5px 0 0}
#topics .copyhint{display:inline-block;margin-left:8px}
#topics .progressline{display:flex;align-items:center;flex-wrap:wrap;gap:10px;font-variant-numeric:tabular-nums}
#topics section{padding:3px 0 6px 16px;margin:24px 0}
#topics strong{font-size:16px}
#topics progress{accent-color:#185749;width:min(48%,180px);vertical-align:middle}
.counts{display:flex;gap:5px;flex-wrap:wrap}
#refreshTopics{background:transparent;border:0;padding:2px 0 0;color:#136957}
#refreshTopics:hover{text-decoration:underline}
@media(max-width:540px){#topics .copyhint{display:block;margin:6px 0}#topics .progressline{gap:7px}#topics progress{width:100px}#topics section{padding-left:10px}}
#topics p{margin:6px 0 12px}
#review{margin-bottom:18px}
nav,header{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:14px 0}
button,summary{cursor:pointer;font-size:14px;font-weight:600}
button{padding:7px 13px;transition:.16s}
button:hover{border-color:#24755f;transform:translateY(-1px)}
button[aria-pressed=true],form button{background:#185749;color:white}
article{background:#fffefa;border:1px solid #dce2dc;border-radius:16px;margin:16px 0;padding:8px clamp(16px,4vw,34px) 20px;box-shadow:0 6px 24px #28463708;overflow-wrap:anywhere}
small{display:block;color:#596d67;margin:5px 0}
b{font-size:13px;padding:3px 9px;border-radius:6px}
.warn{color:#914011;background:#fff0d8}.ok{color:#14644d;background:#d9f2e5}
details{border-top:1px solid #e7ebe8;margin-top:10px;padding-top:10px}
summary,a{color:#136957}section{border-left:3px solid #bfd7cd;padding-left:14px;margin:14px 0}
p{white-space:pre-wrap}#msg:not(:empty){position:sticky;top:6px;background:#193632;color:white;padding:10px 16px;border-radius:8px}
</style><main><aside>RESEARCH HUB　/　本机工作区</aside><h1>研究资料库</h1>
<p>展开专题查看结论和依据，或搜索下方的资料。</p>
<details id="learning" open><summary>专题学习　<span id="topicStatus" role="status"></span></summary>
<div id="topics"></div><button id="refreshTopics">刷新专题与资料</button></details>
<details id="review"><summary>复核待办　<span id="maintenance"></span></summary><div id="queue"></div></details>
<form id="search" autocomplete="off">
<input type="search" id="q" maxlength="1000" aria-label="搜索资料" placeholder="输入关键词即时筛选，按回车查找相近含义">
<button id="semantic" type="submit">语义查找</button></form>
<small id="searchStatus" role="status"></small><button id="keyword" hidden>返回关键词筛选</button>
<nav id="tabs" aria-label="记录状态"></nav><div id="msg" role="status"></div><div id="list"></div></main>
<script nonce="${nonce}">(${client})(${JSON.stringify(labels)})</script></html>`;
}

export function startDashboard(store, dataDir, port = 7316, services = {}) {
  const server = createServer(async (req,res) => {
    const nonce = randomUUID();
    const host = '127.0.0.1:' + req.socket.localPort;
    const origin = 'http://' + host;
    res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; script-src 'nonce-" + nonce +
      "'; style-src 'nonce-" + nonce + "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    function send(code, value) {
      res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    }
    try {
      if (req.headers.host !== host) return send(403,'拒绝访问');
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
        return res.end(page(nonce));
      }
      if (req.method === 'GET' && req.url === '/api/facts') return send(200,records(store));
      if (req.method === 'GET' && ['/api/maintenance','/api/topics'].includes(req.url)) {
        const site = req.headers['sec-fetch-site'];
        if ((site !== undefined && site !== 'same-origin') ||
            (req.headers.origin !== undefined ? req.headers.origin !== origin : site !== 'same-origin'))
          return send(403,'拒绝跨站访问');
        if (req.url === '/api/topics') {
          try { return send(200,topicViews(services.topics(),store)); }
          catch { return send(503,'专题学习暂不可用'); }
        }
        try {
          const {checkedAt,total,needsReview,queue} = services.maintenance();
          const items = queue.map(({id,scope,version,key,reason,priority,next,relatedIds = []}) =>
            ({id,scope,version,key,reason,priority,next,relatedIds}));
          return send(200,{checkedAt,total,needsReview,queue:items});
        } catch { return send(503,'维护状态暂不可用'); }
      }
      if (req.method !== 'POST' || !['/api/feedback','/api/semantic'].includes(req.url))
        return send(404,'未找到');
      if (req.headers.origin !== origin ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
        return send(403,'拒绝跨站访问');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(415,'需要 JSON');
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) return send(413,'请求过长');
        chunks.push(chunk);
      }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return send(400,'JSON 无效'); }
      if (req.url === '/api/semantic') {
        const query = data?.query;
        if (typeof query !== 'string' || !query.trim() || query.length > 1000)
          return send(400,'请输入 1 至 1000 字的搜索词');
        try {
          const result = await services.semantic(query.trim());
          if (result.available === true && Array.isArray(result.hits)) {
            const hits = result.hits.filter(h => Number.isSafeInteger(h?.id) && Number.isFinite(h.score))
              .map(({id,score}) => ({id,score})).sort((a,b) => b.score - a.score);
            return send(200,{available:true,hits});
          }
        } catch { /* Do not expose service errors or query text. */ }
        return send(200,{available:false,hits:[],error:'语义查找暂不可用'});
      }
      const {id,note} = data ?? {};
      if (!Number.isSafeInteger(id) || typeof note !== 'string' || !note.trim() || note.length > 1000)
        return send(400,'请检查编号与反馈内容');
      if (!store.list().some(r => r.id === id)) return send(404,'记录不存在');
      store.feedback({id,note:note.trim()});
      send(200,{ok:true});
    } catch {
      if (!res.headersSent) send(500,'操作失败');
      else res.destroy();
    }
  });
  return server.listen(port,'127.0.0.1');
}
