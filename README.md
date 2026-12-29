<div align="center">

# 🤖 agent-core

**A terminal coding agent built from scratch.**<br>
No LangChain. No agent SDKs. Just a loop, four tools, and a healthy fear of `rm -rf`.

![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Node](https://img.shields.io/badge/Node-22+-339933?logo=node.js&logoColor=white)
![Frameworks](https://img.shields.io/badge/agent%20frameworks-0-ff69b4)
![Benchmark](https://img.shields.io/badge/benchmark-29%2F30_passed-brightgreen)

<img src="https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif" width="280" alt="cat typing very fast"/>

<sub><i>the agent, mid-task</i></sub>

</div>

---

## ✨ What it does

Ask it something about your project. It reads files, runs commands, edits code and answers, deciding each step on its own.

```text
you> what version is in package.json? bump the patch number.

🔧 bash({"command":"ls -R","timeout":120}) → ✅ 5 lines
🔧 read({"path":"package.json","offset":1,"limit":200}) → ✅ 6 lines
🔧 edit({"path":"package.json","oldText":"  \"version\": \"0.1.0\",","newText":"  \"version\": \"0.1.1\","}) → ✅ 1 lines
The package version has been bumped from **0.1.0** to **0.1.1** in `package.json`.
[tokens: 4,191 in, 254 out]
```

- 🔁 **Streaming tool-calling loop**, written by hand
- 🛠️ **4 tools**, same as [Pi](https://github.com/badlogic/pi-mono): `read` · `write` · `edit` · `bash`
- 🔌 **Any OpenAI-compatible model**: OpenAI, Ollama (local or cloud), and more
- 🛡️ **Asks before running shell commands**, validates every tool input with zod
- 📄 **`AGENTS.md`** support for per-project instructions

## 🚀 Quick start

```bash
npm install -g @javin1106/agent-core
agent-core --help
```

The installed command is `agent-core`. Run it in the project you want to work on. Set `OPENAI_API_KEY` and `OPENAI_MODEL` in the environment or the project's `.env` file. Set `OPENAI_BASE_URL` for an OpenAI-compatible endpoint. Requires Node.js 22+ and Git Bash on Windows.

Use `/status` to see model and token usage, `/clear` to redraw the terminal, `/help` to list commands and `/exit` to quit. Run `agent-core --continue` to resume a conversation or `agent-core --plain` for plain text. Piped input and output use plain text automatically.

### From source

```bash
git clone https://github.com/javin1106/agent-core.git && cd agent-core
npm install
cp .env.example .env      # pick a model: Ollama works for free
npm run dev               # add "-- --yolo" to skip command approvals
```

<div align="center">
<img src="https://media.giphy.com/media/13HgwGsXF0aiGY/giphy.gif" width="320" alt="calmly typing while the room is on fire"/>

<sub><i>you, using <code>--yolo</code> in a repo you didn't write</i></sub>
</div>

### Saved sessions

Run `npm run dev -- --continue` to resume the most recently saved conversation in the current working directory. Plain `npm run dev` starts fresh. The CLI reloads current project instructions and starts a new usage counter on each launch.

After each turn the CLI saves the full conversation, including tool arguments and results, as plain-text JSONL under `~/.agent-core/sessions/<project-hash>/`. Each launch writes a separate file on its first saved turn, so resuming preserves the previous file. Ctrl+C saves any finished tool steps after cleanup. A force-quit can lose the active turn.

### Context compaction

Set `CONTEXT_WINDOW_TOKENS` in `.env` to your model's configured window. The CLI defaults to 32,000 tokens. Library callers can enable compaction by passing `{ contextWindowTokens: 32000 }` to `runAgent` and reusing the same history array across turns.

At an estimated 70% of the window, the agent summarizes older turns and keeps the system prompt and latest two turns in full. The CLI reports the estimated reduction in input tokens. Summary calls count toward session usage. The estimate uses roughly four characters per token, so a large tool result or two very long turns can still exceed the window.

## 🏗️ Architecture

```mermaid
flowchart LR
    U([you]) <--> CLI["cli.ts<br/>terminal UI"]
    CLI -- your message --> A["agent.ts<br/>the loop"]
    A -. events .-> CLI
    A --> M["call-model.ts<br/>retry · resume · continue"]
    M --> P["ai/openai.ts<br/>LLMProvider"]
    P <--> LLM[(any OpenAI-<br/>compatible model)]
    A --> T["tools/<br/>read · write · edit · bash"]
    T <--> FS[(your project)]
```

The loop, in four lines:

```text
ask the model  →  it wants tools?  →  run them, add the results  →  repeat
                         ↓ no
                   final answer ✅
```

The agent only **emits events**; the CLI just **draws** them. Swapping in a TUI or a web UI means writing a new renderer, not touching the agent.

## 🧯 Built to survive

<img align="right" src="https://media.giphy.com/media/QMHoU66sBXqqLqYvGO/giphy.gif" width="230" alt="this is fine dog"/>

- **Retries** with exponential backoff (1s → 2s → 4s → 8s)
- **Dropped connection mid-reply?** It *resumes* the reply instead of restarting
- **Hit the length limit?** It asks for the rest automatically
- **Ctrl+C** stops the current task, not the app
- **Failed turn?** Finished tool steps are kept, so it never forgets a file it changed
- **Token + cost** tracking per turn and per session

<br clear="right"/>

## 📊 Benchmark

15 small coding tasks (create, edit, search, run), each in a fresh temp folder, checked automatically. Run it yourself with `npm run eval -- --runs 3`.

| Model | Pass rate | Model calls / task | Tokens / task | Time / task |
|---|---|---|---|---|
| `gpt-oss-120b` (Groq, 2026-12-29) | **97%** (29/30, 2 runs) | ~3.1 | ~3.5K (3.3K in, 0.2K out) | ~1.7s |

## 🗺️ Roadmap

- [x] Agent loop, tools, zod validation, `AGENTS.md`
- [x] Retries, resume, auto-continue, Ctrl+C, cost tracking
- [x] Eval suite (`npm run eval`) and importable library (`src/index.ts`)
- [x] Automatic context compaction
- [x] Saved sessions (`--continue`)
- [x] Interactive terminal interface

<div align="center">
<sub>Built to learn how agents really work, one loop at a time.</sub>
</div>
