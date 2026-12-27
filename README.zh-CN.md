# Research Hub · 本地调研助手

[English](README.md) · Node.js 24.4+ · MCP 标准输入输出 · [ISC 许可](LICENSE)

**换一个 AI 客户端，之前查过的资料和没解决的问题还能接着用。** Research Hub 把事实、出处、适用版本和专题进度存在本地，日常回答只需给出建议、用法和重要例外。

例如，研究室内运动摄影时，第一轮先查清追焦和镜头兼容性，第二轮接着补弱光表现。如果固件更新推翻了追焦结论，系统会隐藏旧总结，把受影响的问题退回复核，已核实的镜头资料仍可复用。

## 快速体验

在仓库目录运行下列命令。Windows PowerShell 如果限制执行脚本，可以把 `npm` 换成 `npm.cmd`。

```sh
git clone https://github.com/sldgtr/research-hub.git
cd research-hub
npm ci --ignore-scripts
npm run setup:model
npm run verify:mcp
```

首次安装会下载固定版本的 [BGE 中文向量模型](https://huggingface.co/Xenova/bge-small-zh-v1.5)，逐个核对四份文件的 SHA-256 摘要。日常语义检索由本机 CPU 完成。验证命令用四次独立的 MCP 连接演示开题、缺证、补答和纠错，临时库与个人资料分开。

运行 `npm run dashboard`，打开[本地管理面板](http://127.0.0.1:7316)。新资料库为空。只用关键词搜索时可以跳过模型下载，并在服务环境中设置 `RESEARCH_SEMANTIC=off`。完整测试和跨会话验证需要模型文件。

从旧版本升级时请重新运行 `npm ci --ignore-scripts`。新版会在首次检索时按需重建本地向量缓存，保留事实、出处和专题进度。也可先运行 `npm run maintenance` 一次性重建。

## 接入 AI 客户端

在支持 stdio 的 MCP 客户端中注册 `hub.mjs`。使用 JSON 服务器列表的客户端可以合并以下条目，保留原有配置。替换为仓库绝对路径，Windows 路径建议用正斜杠。如果客户端找不到 Node，也请使用它的绝对路径。

```json
{
  "mcpServers": {
    "research-hub": {
      "command": "node",
      "args": ["/absolute/path/to/research-hub/hub.mjs"]
    }
  }
}
```

重新连接后确认工具列表包含 `lookup`、`learn_topic`、`topic_status` 和 `topic_update`。支持 Skill 的客户端可将 [SKILL.md](SKILL.md) 放到技能目录下的 `research-hub/SKILL.md`。

先试着问一句。

> 系统研究一下预算有限时怎么拍室内运动，重点看追焦、光线和镜头。把依据留好，只给我一份简短的现场设置建议。

换个对话，继续追问。

> 接着上次的室内运动摄影专题，补一下不能用闪光灯时该怎么调。

多个客户端使用同一份仓库，或给所有客户端和面板指定同一个绝对路径 `RESEARCH_HOME`，就能共用资料。

## 学习和维护

| 你想做的事 | 系统怎么处理 |
| --- | --- |
| 找以前的资料 | 合并关键词、别名和语义候选，再核对范围、版本及来源。相似度只用来找线索。 |
| 系统研究一个方向 | 模型拆出具体问题，每次最多返回 3 个待办，每个专题最多 16 题。已答问题必须关联有效事实。 |
| 资料不足 | 记录缺口及原因。新资料出现后，续学时提示可能相关的证据。 |
| 换模型继续 | 读取专题编号和进度。版本冲突时先读取最新进度，避免两个会话相互覆盖。 |
| 纠错 | 过期、冲突、反馈、来源记录被替换或依赖失效时，隐藏受影响的答案和总结，保留其他已核实内容。 |

**联网由当前对话里的模型执行。** 客户端需要有搜索和阅读原文的能力。Research Hub 检查资料状态、引用关系和版本，原文是否真正支持某条结论仍需模型判断。项目本身不调用付费模型接口。

## 本地命令和数据边界

- `node hub.mjs topic_status '{}'` 列出专题。用 `'{"topicId":1}' | node hub.mjs topic_status` 查看指定专题。通过标准输入传 JSON 可以避免旧版 PowerShell 丢失双引号。
- `npm run maintenance` 刷新索引、待办和 Markdown。Windows 用户可选用 PowerShell 7 运行 `./schedule.ps1 Install`，登录期间每小时执行本地维护。用 `Check` 查看状态，用 `Disable` 停用。定时维护不联网。
- [提示钩子](prompt-hook.mjs)可以在兼容客户端提交问题时提供本地线索编号，安装依赖不会自动启用。
- `data/research.sqlite` 保存事实和专题进度，`data/wiki/index.md` 是离线入口，`data/review.md` 列出待复查资料。导出的 Markdown 是快照，直接修改会被后续导出覆盖。
- 面板只监听本机回环地址，没有多用户权限隔离。资料目录应保密。客户端可能把问题和检索结果发给自己的模型或搜索服务。详见[隐私与问题反馈](SECURITY.md)。
- 完整测试命令为 `npm test`。模型和依赖项使用各自的许可。
