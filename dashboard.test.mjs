import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempDisposableSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportWiki, startDashboard } from './dashboard.mjs';

function mock() {
  const rows = ['current','expired','disputed','superseded','stale','current','current'].map((status,i) => ({
    id:i+1, scope:'../../CON', version:i === 6 ? '../v2' : 'v1', key:'条目',
    claim:'结论' + i + '</script><img src=x onerror=alert(1)>', tags:['研究'], status,
    expiresAt:i === 5 ? '2000-01-01' : '2099-01-01',
    sources:[{kind:'网页',title:'原文',url:'https://example.org/a(b)',excerpt:'摘录'},
      {kind:'其他',title:'异常',url:'javascript:alert(1)',excerpt:'<script>'}]
  }));
  const writes = [];
  return {list:()=>rows,writes,feedback(data){writes.push(data);rows[data.id-1].status='pending';}};
}

test('按范围与版本导出，隔离历史、过期、冲突和依赖失效记录', () => {
  using temp = mkdtempDisposableSync(join(tmpdir(),'wiki-'));
  const store = mock();
  const {dir,index} = exportWiki(store,temp.path);
  exportWiki(store,temp.path);
  assert.deepEqual(readdirSync(temp.path),['wiki']);
  assert.equal(readdirSync(dir).length,3);
  const links = [...readFileSync(index,'utf8').matchAll(/\((topic-[a-f0-9]+\.md)\)/g)];
  assert.equal(links.length,2);
  const pages = links.map(m=>readFileSync(join(dir,m[1]),'utf8'));
  const page = pages.find(p=>p.includes('结论0'));
  assert.doesNotMatch(page,/结论6|<script>|\]\(javascript:/);
  assert.match(page,/https:\/\/example.org\/a\(b\)/);
  const sections = page.split(/^## /m).slice(1);
  for (const [i, ids] of [[0],[4],[5,1],[2],[3]].entries())
    assert.deepEqual([...sections[i].matchAll(/结论(\d)/g)].map(m=>Number(m[1])),ids);
});

test('拒绝通过目录链接写到外部', () => {
  using target = mkdtempDisposableSync(join(tmpdir(),'target-'));
  using temp = mkdtempDisposableSync(join(tmpdir(),'wiki-'));
  symlinkSync(target.path,join(temp.path,'wiki'),'junction');
  assert.throws(()=>exportWiki(mock(),temp.path),/普通目录/);
  assert.deepEqual(readdirSync(target.path),[]);
});

test('本机服务隔离 HTML 和数据，拒绝跨站及无效反馈',async t=>{
  const store = mock();
  const server = startDashboard(store,'',0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server,'listening');
  assert.equal(server.address().address,'127.0.0.1');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await fetch(origin);
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const html = await page.text();
  assert.doesNotMatch(html,/onerror=|innerHTML/);
  assert.match(html,/历史/);
  new Function(html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1]);
  const facts = async () => (await fetch(origin+'/api/facts')).json();
  assert.equal((await facts())[0].sources[1].href,undefined);
  const body = JSON.stringify({id:1,note:' 核实 '});
  const post = async (headers={},value=body) => (await fetch(origin+'/api/feedback',{
    method:'POST',headers:{origin,'Content-Type':'application/json',...headers},body:value})).status;
  assert.equal(await post({origin:'http://evil.example'}),403);
  assert.equal(await post({origin:''}),403);
  assert.equal(await post({'Content-Type':'text/plain'}),415);
  assert.equal(await post({},'x'.repeat(8193)),413);
  assert.equal(await post({},'{'),400);
  assert.equal(await post({},'{"id":1,"note":" "}'),400);
  assert.equal(await post({},'{"id":99,"note":"x"}'),404);
  assert.deepEqual(store.writes,[]);
  assert.equal(await post(),200);
  assert.deepEqual(store.writes,[{id:1,note:'核实'}]);
  assert.equal((await facts()).find(f=>f.id===1).group,1);
});

async function dashboard(t, services) {
  const store = mock();
  const server = startDashboard(store,'',0,services);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const semantic = (query, headers={}) => fetch(origin+'/api/semantic',{
    method:'POST',headers:{origin,'Content-Type':'application/json',...headers},
    body:JSON.stringify({query})
  });
  const maintenance = (headers={origin}) => fetch(origin+'/api/maintenance',{headers});
  return {origin,store,semantic,maintenance};
}

test('语义查找只接收同源 JSON 正文，按相关度返回编号且不写入', async t=>{
  const calls = [];
  const {origin,store,semantic} = await dashboard(t,{
    async semantic(query) {
      calls.push(query);
      return {available:true,hits:[{id:3,score:0.2},{id:1,score:0.9,private:true},{id:5,score:null}]};
    }
  });
  const html = await (await fetch(origin)).text();
  assert.match(html,/语义查找/);
  assert.match(html,/复核待办/);
  assert.doesNotMatch(html,/api\/semantic\?|innerHTML|insertAdjacentHTML/);
  assert.equal((await fetch(origin+'/api/semantic?query=x')).status,404);
  for (const headers of [{origin:''},{origin:'http://evil.example'},{'sec-fetch-site':'cross-site'}])
    assert.equal((await semantic('查找',headers)).status,403);
  assert.equal((await semantic('查找',{'Content-Type':'text/plain'})).status,415);
  for (const bad of [' ','字'.repeat(1001),null,1,{}]) assert.equal((await semantic(bad)).status,400);
  assert.equal((await semantic('字'.repeat(3000))).status,413);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await (await semantic(' 哪些条目需要核实？ ')).json(),
    {available:true,hits:[{id:1,score:0.9},{id:3,score:0.2}]});
  assert.deepEqual(calls,['哪些条目需要核实？']);
  assert.deepEqual(store.writes,[]);
});

test('维护状态允许同源浏览器 GET，限制字段并保留定位所需的编号',async t=>{
  const item = {id:3,scope:'范围',version:'v1',key:'</script><img onerror=alert(1)>',
    reason:'disputed',priority:50,next:'查原文',relatedIds:[1,2]};
  const summary = {checkedAt:'2026-12-25T00:00:00Z',total:7,needsReview:1};
  let calls = 0;
  const {maintenance,store,origin} = await dashboard(t,{
    maintenance() { calls++; return {...summary,queue:[{...item,links:['javascript:alert(1)']}]}; }
  });
  for (const headers of [{},{origin:'null'},{origin:'https://evil.example'},
    {origin,'sec-fetch-site':'same-site'},{'sec-fetch-site':'cross-site'}])
    assert.equal((await maintenance(headers)).status,403);
  assert.equal(calls,0);
  for (const headers of [{origin},{'sec-fetch-site':'same-origin'}]) {
    const res = await maintenance(headers);
    assert.match(res.headers.get('content-type'),/^application\/json/);
    assert.deepEqual(await res.json(),{...summary,queue:[item]});
  }
  assert.deepEqual(store.writes,[]);
});

test('缺少服务、模型离线与服务抛错时保留事实读取并隐藏内部错误',async t=>{
  const fail = () => {throw Error('private detail');};
  for (const services of [undefined,{semantic:fail,maintenance:fail},
    {semantic:async()=>({available:false,hits:[],error:'private detail'})}]) {
    const {semantic,maintenance,origin} = await dashboard(t,services);
    const result = await (await semantic('测试')).json();
    assert.equal(result.available,false);
    assert.deepEqual(result.hits,[]);
    assert.doesNotMatch(JSON.stringify(result),/private detail/);
    const res = await maintenance();
    assert.equal(res.status,503);
    assert.doesNotMatch(await res.text(),/private detail/);
    assert.equal((await (await fetch(origin+'/api/facts')).json()).length,7);
  }
});

function sampleTopic() {
  return {id:12,scope:'范围',version:'v2',title:'</script><img onerror=alert(1)>',revision:4,
    state:'complete',answered:1,total:1,brief:'短结论内容',private:'内部字段',
    questions:[{id:3,question:'问题',state:'answered',answer:'有效答案',factIds:[1,7],reason:'',private:'内部字段'}]};
}

test('分批复核期间，管理面板与离线文档同时隐藏待核答案和旧摘要',async t=>{
  using tmp = mkdtempDisposableSync(join(tmpdir(),'wiki-check-'));
  const topic = sampleTopic();
  topic.questions[0].needsRefresh = true;
  const {origin,store} = await dashboard(t,{topics:()=>[topic]});
  const [view] = await (await fetch(origin+'/api/topics',{headers:{origin}})).json();
  assert.equal(view.state,'active');
  assert.equal(view.questions[0].state,'review');
  assert.equal(view.brief,'');
  assert.equal(view.questions[0].answer,'');
  const {dir} = exportWiki(store,tmp.path,[topic]);
  const file = join(dir,'study-12.md');
  assert.doesNotMatch(readFileSync(file,'utf8'),/已完成|短结论内容|有效答案/);
  topic.questions[0].needsRefresh = false;
  exportWiki(store,tmp.path,[topic]);
  assert.match(readFileSync(file,'utf8'),/短结论内容/);
});

test('专题只读且同源，隐藏失效答案、旧总结和内部字段',async t=>{
  let calls = 0;
  const topic = sampleTopic();
  const {origin,store} = await dashboard(t,{topics(){ calls++; return [topic]; }});
  const read = (headers={origin}) => fetch(origin+'/api/topics',{headers});
  for (const headers of [{},{origin:'null'},{origin:'https://evil.example'},
    {origin,'sec-fetch-site':'same-site'},{'sec-fetch-site':'cross-site'},
    {origin:'https://evil.example','sec-fetch-site':'same-origin'}])
    assert.equal((await read(headers)).status,403);
  assert.equal((await fetch(origin+'/api/topics',{method:'POST',headers:{origin}})).status,404);
  assert.equal(calls,0);
  const res = await read({'sec-fetch-site':'same-origin'});
  assert.match(res.headers.get('content-type'),/^application\/json/);
  const [data] = await res.json();
  assert.equal(data.brief,topic.brief);
  assert.equal(data.questions[0].answer,'有效答案');
  assert.deepEqual(data.questions[0].factIds,[1,7]);
  assert.doesNotMatch(JSON.stringify(data),/内部字段|revision/);
  for (const state of ['active','blocked','summarize']) {
    topic.state = state;
    assert.doesNotMatch(await (await read()).text(),/短结论内容/);
  }
  topic.state = 'complete';
  for (const state of ['open','review','blocked']) {
    topic.questions[0].state = state;
    assert.doesNotMatch(await (await read()).text(),/短结论内容|有效答案/);
  }
  topic.questions[0].state = 'answered';
  for (const ids of [[],[1,2],[6],[99],[1,'7']]) {
    topic.questions[0].factIds = ids;
    const [item] = await (await read()).json();
    assert.equal(item.questions[0].state,'review');
    assert.equal(item.answered,0);
    assert.doesNotMatch(JSON.stringify(item),/短结论内容|有效答案/);
  }
  assert.deepEqual(store.writes,[]);
});

test('专题服务缺失或出错时不泄露异常',async t=>{
  for (const services of [{},{topics(){throw Error('内部路径');}}]) {
    const {origin} = await dashboard(t,services);
    const res = await fetch(origin+'/api/topics',{headers:{origin}});
    assert.equal(res.status,503);
    assert.doesNotMatch(await res.text(),/内部路径/);
    assert.equal((await fetch(origin+'/api/facts')).status,200);
  }
});

test('模拟面板加载、复制、证据定位与空态，不访问浏览器',async t=>{
  const topic = sampleTopic();
  const {origin} = await dashboard(t,{topics:()=>[topic]});
  const html = await (await fetch(origin)).text();
  const facts = await (await fetch(origin+'/api/facts')).json();
  let topics = await (await fetch(origin+'/api/topics',{headers:{origin}})).json();
  let focused, copied;
  class Element {
    children = [];
    value = '';
    constructor(tag) { this.tag = tag; }
    append(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    get firstElementChild() { return this.children[0]; }
    setAttribute(key,value) { this[key] = value; }
    focus() { focused = this; }
    all() { return [this,...this.children.flatMap(child=>child.all())]; }
  }
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  const get = id => elements.get(id);
  const document = {getElementById:get,createElement:tag=>new Element(tag)};
  const navigator = {clipboard:{writeText(value){copied = value;}}};
  const request = async path => ({
    ok:path === '/api/facts' || (path === '/api/topics' && topics !== null),
    json:async()=>path === '/api/facts' ? facts : topics
  });
  const script = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1];
  new Function('document','fetch','navigator',script)(document,request,navigator);
  const settle = () => new Promise(resolve=>setImmediate(resolve));
  await settle();
  const nodes = get('topics').all();
  assert.ok(nodes.some(el=>el.tag === 'strong' && el.textContent.includes(topic.title)));
  assert.ok(nodes.some(el=>el.tag === 'progress' && el.value === 1 && el.max === 1));
  assert.ok(nodes.some(el=>el.textContent === topic.brief));
  const button = text => nodes.find(el=>el.tag === 'button' && el.textContent === text);
  await button('复制续学指令').onclick();
  assert.equal(copied,'请继续学习研究资料库专题 #12。');
  for (const id of [1,7]) {
    get('q').value = '无结果';
    button('定位证据 #'+id).onclick();
    assert.equal(get('list').children.length,1);
    assert.equal(focused,get('list').firstElementChild);
    assert.ok(focused.all().some(el=>el.textContent === facts.find(f=>f.id===id).claim));
  }
  for (const [result,label] of [[[],/暂无专题/],[null,/暂不可用/]]) {
    topics = result;
    await get('refreshTopics').onclick();
    await settle();
    assert.match(get('topicStatus').textContent,label);
    assert.ok(!get('topics').all().some(el=>el.textContent === topic.brief));
  }
});
