const skip=/不(?:要|用|许|必)(?:再)?(?:查|搜|调研|联网|上网|调用|用工具)|禁(?:止|用)(?:搜索|调研|联网|工具)|只(?:用|根据|看)(?:我|给定|以下|下文|提供)|仅(?:翻译|润色|改写)|^(?:帮我|请)?(?:翻译|润色|改写|写一|续写|总结这|概括这|生成一|整理这|修复|修改代码)|do not (?:search|browse)|offline only/i
const factual=/型号|选型|版本|兼容|支持.{0,10}吗|能否|能不能|能.{0,20}吗|实测|规格|性价比|值不值|划算|推荐|选什么|怎么选|买哪|哪个好|哪种|区别|对比|限制|原理|机制|研究|调研|查证|求证|核实|真假|靠谱吗|攻略|技巧|怎么用|教程|如何使用|系统学习|what is|which .{0,50}(?:better|buy)|does .{1,80}support/i
const volatile=/最新|今天|现价|实时|库存|政策|汇率|药物|药品|剂量|法律|安全漏洞|当前价格|行情|天气|报价|多少钱|today|latest|current price/i
export function route(prompt){
 if(typeof prompt!=='string'||!prompt.trim()||prompt.length>3000||skip.test(prompt)) return 'skip'
 if(/(?:别|无需|不许|不能|不准|不用|不要|禁止|勿|切勿|不想).{0,10}(?:查|搜|调研|联网|上网|浏览|访问|工具|网络)|只看本地|仅限本地|不联网|离线回答|do(?:n['’]t| not) (?:use|go online|look up)/iu.test(prompt))return 'skip'
 if(/^(?:请问|请|能不能|能|可以|帮我|麻烦|你|给我|一下|\s){0,8}(?:改(?:一下|改|写|进|动)?|修复|重构|编写|写封|写个|写篇|翻译|续写|润色|总结|删掉|删除|重启|生成|整理|排版)/u.test(prompt))return 'skip'
 if(/(?:续学|继续学习|接着学|接着研究|继续研究|续上|恢复).{0,16}(?:专题|上次)|专题\s*[#＃]\s*\d+|(?:学习|专题).{0,6}进度|resume (?:the )?(?:study|topic)/iu.test(prompt))return 'topic_status'
 if(/系统(?:地)?(?:学习|研究|了解|梳理)|全面(?:研究|学习)|深入(?:研究|学习)|专题(?:调研|(?:自主)?学习|研究)|建立.{0,8}专题|学透|研究透|弄懂.{1,24}并|study .{1,60}in depth|research .{1,60}in depth/iu.test(prompt))return 'learn_topic'
 if(volatile.test(prompt)||/说法|不一致|矛盾|过期|核实|求证|真假/.test(prompt)) return 'verify'
 return factual.test(prompt)?'research':'skip'
}
export function isFresh(q){return volatile.test(q)}
export const guidance='具体选型、兼容性、规则、型号和版本问题，先用 research-hub 的 lookup 查本地线索，再按范围核对来源，缺项用宿主联网工具查原文。回答前用 record_fact 保存可复用的公开事实及出处。系统学习或专题研究须用 learn_topic 提交具体问题，续学用 topic_status。按 work 自主查证并用 topic_update 绑定事实，直至得到 brief 或明确缺证，默认只给结论和用法。只存脱敏的公开知识，用户禁用联网或保存时遵从用户。'
