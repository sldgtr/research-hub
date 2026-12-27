# Research Hub

[简体中文](README.zh-CN.md) · Node.js 24.4+ · MCP over stdio · [ISC](LICENSE)

**Keep the evidence when you switch AI clients.** Research Hub stores sourced facts and open questions in a local SQLite notebook. An assistant can resume a study, check what still holds for a specific version, and give you a short recommendation.

Suppose you are choosing a camera for indoor sports. One session checks autofocus and lens compatibility. A second session picks up the low-light question. If a firmware update invalidates an autofocus claim, the affected answer goes back for review and the old summary is hidden. The lens research stays available.

## Try it locally

```sh
git clone https://github.com/sldgtr/research-hub.git
cd research-hub
npm ci --ignore-scripts
npm run setup:model
npm run verify:mcp
```

The setup command downloads a pinned [Chinese embedding model](https://huggingface.co/Xenova/bge-small-zh-v1.5) and verifies each file against a SHA-256 digest. Inference runs locally on the CPU. The verification command uses four short-lived MCP sessions and a temporary database. It exercises handoff, missing evidence, completion and feedback without touching your notebook.

Run `npm run dashboard` and open [the local dashboard](http://127.0.0.1:7316). A fresh notebook is empty. The interface, bundled skill and ranking heuristics are designed for Chinese. For keyword-only use, skip model setup and set `RESEARCH_SEMANTIC=off` in the server environment. The full test suite and verification command require the model.

When upgrading, run `npm ci --ignore-scripts` again. The first search rebuilds the local vectors it needs while keeping your facts, sources and topic progress. Run `npm run maintenance` to refresh the entire index in advance.

## Connect an assistant

Point a stdio MCP client at `hub.mjs` using an absolute path. For clients that use a JSON server map, merge this entry into your existing configuration.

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

On Windows, use forward slashes inside the JSON path. Use the absolute path to Node if your client has a different PATH. Reconnect the server and check that the client lists `lookup`, `learn_topic`, `topic_status` and `topic_update`. For skill-aware clients, install [SKILL.md](SKILL.md) as `research-hub/SKILL.md` in their skills directory.

Try this request in a connected client.

> Study how to photograph indoor sports on a budget. Check what matters for focus, light and lens choice. Save the sources and give me a short setup checklist.

In a different session, ask it to resume the topic and investigate a missing condition. Use the same checkout or set the same absolute `RESEARCH_HOME` for every client and the dashboard.

## What happens during a study

| Step | Tools | Result |
| --- | --- | --- |
| Find prior work | `lookup`, `catalog`, `knowledge_search`, `semantic_search` | Candidates grouped by scope and version. Use similarity to find leads. Inspect the evidence before using it. |
| Check a claim | `research`, `verify`, `sources` | Evidence to inspect and suggested searches for gaps. |
| Build a topic | `learn_topic`, `record_fact`, `topic_update` | Up to 16 questions per topic, each linked to current evidence or a reason it remains open. |
| Continue | `topic_status` | Progress, a revision number and the next batch of up to three questions. |
| Correct and refresh | `feedback`, `review_queue`, `maintenance` | Review tasks, invalidated answers, refreshed vectors and Markdown exports. |

The **host assistant** chooses questions, opens sources using its own search tools, judges whether they support each claim and writes the result. Research Hub checks references, scope, version and record status. It cannot independently guarantee that a source is correct. The MCP server does not include a web crawler or a paid model API.

## Local use and privacy

- `node hub.mjs topic_status '{}'` lists topics. For a specific topic, pipe JSON into the CLI with `echo '{"topicId":1}' | node hub.mjs topic_status`.
- `npm run maintenance` refreshes the local index, review queue and Wiki. Windows users can optionally inspect [schedule.ps1](schedule.ps1) and run it with PowerShell 7 and `Install` for hourly maintenance while signed in. Use `Check` to inspect it or `Disable` to stop it. The schedule does not browse the web.
- The optional [prompt hook](prompt-hook.mjs) reads a local prompt and returns candidate IDs for supported clients. It is not registered by installation.
- The SQLite notebook, Markdown exports and vector cache default to `data/`. Keep this folder private. Only connect clients you trust. The dashboard binds to loopback and has no account system. A host assistant may send search terms and context to its own providers. See [privacy and reporting](SECURITY.md).
- Run `npm test` after model setup. Tests use isolated data. This repository is distributed as source. The model and dependencies have their own licenses.
