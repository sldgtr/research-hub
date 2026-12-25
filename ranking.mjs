const words = new Intl.Segmenter('zh', { granularity: 'word' });
const filler = /能不能|可不可以|有没有|是不是|怎么样|为什么|怎么|如何|什么|多少|哪些|哪个|哪里|请问|麻烦|帮忙|帮我|查一下|一下|看看|想知道|告诉我|我想|关于|这个|那个|这些|那些|现在|目前|之前|之后|以后|到底|具体|是否|可以|需要|应该|还是|已经|还有|进行|相关|情况|问题|信息|资料|内容|最新|大家|我们|你们|一般|以及|或者|如果|的时候|的|了|吗|呢|啊|嘛|吧|我|你|请|在|和|与|能|有|是/gu;
const stop = new Set('a an and are as at be by can could do does for from how i in is it me my of on or please tell that the this to was what when where which will with would you your about any there'.split(' '));

function parse(value) {
  const text = value.normalize('NFKC').toLowerCase();
  const parts = [...text.matchAll(/\p{Script=Han}+|[a-z]+|\d+(?:\.\d+)*/gu)];
  const tokens = parts.map(part => part[0]);
  const numbers = new Set();
  const models = new Set();
  const terms = new Set();
  for (const [i, token] of tokens.entries()) {
    if (/^\d/.test(token)) {
      const prev = tokens[i - 1];
      const prefix = prev && /^[a-z]+$/.test(prev) && !stop.has(prev) ? prev : '';
      // A variant suffix belongs to the model even when separated by spaces.
      let suffix = '';
      for (let j = i + 1; j < tokens.length; j++) {
        const attached = j === i + 1 && parts[j].index === parts[i].index + token.length;
        if (!(attached && /^[a-z]+$/.test(tokens[j])) &&
            !/^(ti|super|pro|max|ultra|plus|xt|xtx|mini|s|x|k|o|b|d|gb|tb)$/u.test(tokens[j])) break;
        suffix += tokens[j];
      }
      numbers.add(token);
      models.add(prefix + token + suffix);
    } else if (/^[a-z]/.test(token)) {
      if (token.length > 1 && !stop.has(token)) terms.add(token);
    } else {
      for (const phrase of token.split(filler)) {
        if (phrase.length < 2) continue;
        terms.add(phrase);
        for (const { segment } of words.segment(phrase)) {
          if (segment.length > 1) terms.add(segment);
        }
      }
    }
  }
  return { tokens, numbers, models, terms, compact: tokens.join('') };
}

// Allow internal spaces ("Open AI") but never match "AI" inside "chair".
function contains(field, term) {
  if (/^\p{Script=Han}+$/u.test(term)) return field.compact.includes(term);
  for (let i = 0; i < field.tokens.length; i++) {
    let part = '';
    for (let j = i; j < field.tokens.length && part.length < term.length; j++) {
      part += field.tokens[j];
      if (part === term) return true;
      if (!term.startsWith(part)) break;
    }
  }
  return false;
}

function identityMatches(q,names,claim) {
  const identity = names.some(f => f.numbers.size) ? names : [claim];
  return [...q.models].every(model=>identity.some(f=>[...f.models].some(candidate=>
    candidate===model || (/^\d/.test(model) && candidate.replace(/^[a-z]+/, '')===model))));
}

export function identityFilter(query) {
  // Explicit measurements in a natural question describe capabilities, not another model.
  const measurements=/(?<![a-z0-9.])(?:\d+(?:\.\d+)?\s*(?:mhz|ghz|hz|gbps|mbps|fps|mah)|[248]k)(?![a-z0-9])/gi
  const normalizedQuery=query.normalize('NFKC').toLowerCase()
  const units=Array.from(normalizedQuery.matchAll(measurements),m=>m[0].replace(/\s/g,''))
  const rest=normalizedQuery.replace(measurements,' ')
  const q=parse(rest)
  if(!q.terms.size && !q.models.size && !units.length)return ()=>false
  return f=>{
    if(units.length){
      const values=[f.key,f.claim,...f.tags].join(' ').normalize('NFKC').toLowerCase()
      const actual=new Set(Array.from(values.matchAll(measurements),m=>m[0].replace(/\s/g,'')))
      if(!units.every(u=>actual.has(u)))return false
    }
    if(!q.models.size)return true
    const scope=f.scope.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
    const normalized=rest.replace(/\s+/g,'')
    const explicit=scope && normalized.startsWith(scope) ? normalized.slice(scope.length).match(/^v?(\d+(?:\.\d+)*)/u) : null
    const version=f.version.normalize('NFKC').toLowerCase().match(/^v?(\d+(?:\.\d+)*)$/u)
    if(explicit && version && explicit[1]!==version[1])return false
    const keys=[f.key,f.scope,f.scope+' '+f.version].map(parse)
    return identityMatches(q,keys.some(k=>k.numbers.size)?keys:[...keys,...f.tags.map(parse)],parse(f.claim))
  }
}

export function rankCandidates(rows, query) {
  const q = parse(query ?? '');
  if (!q.terms.size && !q.numbers.size) return [];
  const results = [];
  for (const fact of rows) {
    const names = [fact.key, ...(fact.tags ?? [])].map(parse);
    const claim = parse(fact.claim);

    // A shared brand or topic cannot compensate for an absent version or model.
    if (!identityMatches(q,names,claim)) continue;

    const hits = new Map();
    for (const [index, name] of names.entries()) {
      if ((name.terms.size || name.numbers.size) && contains(q, name.compact)) {
        const bonus = q.compact === name.compact ? 60 : 0;
        hits.set(name.compact, Math.max(hits.get(name.compact) ?? 0, (index ? 80 : 100) + bonus));
      }
    }
    for (const model of q.models) {
      if (!hits.has(model) && (/[a-z]/.test(model) || (model.length >= 3 && names.some(f => f.numbers.has(model))))) hits.set(model, 50);
    }
    for (const term of q.terms) {
      if (hits.has(term)) continue;
      if (names.some(f => contains(f, term))) hits.set(term, 24);
      else if (contains(claim, term)) hits.set(term, 8);
    }
    if (!hits.size) continue;
    // Nested segments of one Chinese phrase are not independent evidence.
    const matched = [...hits.keys()].filter(t =>
      ![...hits.keys()].some(other => other !== t && other.includes(t) && hits.get(other) >= hits.get(t)));
    if (matched.length === 1 && hits.get(matched[0]) === 8 &&
        matched[0].length < 3 && q.compact !== matched[0]) continue;
    const score = matched.reduce((sum, t) => sum + hits.get(t), 0);
    results.push({ fact, score, matched });
  }
  return results.sort((a, b) => b.score - a.score || b.fact.id - a.fact.id).slice(0, 8);
}
