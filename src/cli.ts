#!/usr/bin/env node
import "dotenv/config"; // loads .env into process.env
import * as readline from "node:readline/promises";
import { OpenAIProvider } from "./ai/openai.js";
import type { Message, Usage } from "./ai/types.js";
import { costOf, formatCost, loadPrices, type Prices } from "./utils/cost.js";
import { runAgent } from "./agent/agent.js";
import { closeInterruptedTurn } from "./agent/history.js";
import { createSessionWriter, loadLatestSession, sessionDirectory } from "./agent/session.js";
import type { Tool } from "./tools/tool.js";
import { buildSystemPrompt, loadAgentsFile, MAX_AGENTS_CHARS } from "./agent/system-prompt.js";
import { readTool } from "./tools/read.js";
import { writeTool } from "./tools/write.js";
import { editTool } from "./tools/edit.js";
import { createBashTool } from "./tools/bash.js";
import { createTui, safeText, toolStatus } from "./tui.js";

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(`Usage: agent-core [--continue] [--yolo] [--plain]

  --continue  Resume the latest session for this directory
  --yolo      Run shell commands without asking for approval
  --plain     Use the plain text interface
  -h, --help  Show this help

Set OPENAI_MODEL and OPENAI_API_KEY in the environment or a local .env file.
Set OPENAI_BASE_URL for an OpenAI-compatible endpoint.`);
    return;
  }
  const model = process.env.OPENAI_MODEL;
  if (!process.env.OPENAI_API_KEY || !model) {
    console.error(
      "Set OPENAI_API_KEY and OPENAI_MODEL in .env (see .env.example).",
    );
    process.exit(1);
  }

  const contextWindowTokens = Number(process.env.CONTEXT_WINDOW_TOKENS ?? 32_000);
  if (!Number.isSafeInteger(contextWindowTokens) || contextWindowTokens <= 0) {
    throw new Error("CONTEXT_WINDOW_TOKENS must be a positive integer.");
  }
  const prices = loadPrices(); // undefined = no prices set, so no cost is shown

  const provider = new OpenAIProvider(model);
  const ui = createTui(process.argv.includes("--plain"));
  const directory = sessionDirectory(process.cwd());
  const saveSession = createSessionWriter(directory);
  const resume = process.argv.includes("--continue");
  const previous = resume ? await loadLatestSession(directory) : [];
  const history: Message[] = [{ role: "system", content: buildSystemPrompt() }, ...previous];
  if (resume) {
    console.log(previous.length
      ? `Resumed ${previous.length} messages from the last session in this directory.`
      : "No saved session in this directory. Starting a new one.");
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  let turnAbort: AbortController | undefined; // set while the agent is working
  let questionAbort = new AbortController(); // the question waiting for input
  let closed = false;
  let lastPromptCtrlC = 0;

  // Ctrl+D. A waiting question never settles on its own when input closes, so cancel it.
  rl.on("close", () => {
    closed = true;
    questionAbort.abort();
  });

  rl.on("SIGINT", () => {
    if (turnAbort) {
      ui.stop();
      if (!turnAbort.signal.aborted) process.stdout.write("\n⏹  Stopping...\n");
      turnAbort.abort();
      questionAbort.abort(); // e.g. a pending y/n prompt
      return;
    }
    // At the prompt: a second Ctrl+C within 2s exits, so one stray press doesn't.
    if (Date.now() - lastPromptCtrlC < 2000) {
      rl.close();
      return;
    }
    lastPromptCtrlC = Date.now();
    process.stdout.write("\n(Press Ctrl+C again to exit)\n");
    questionAbort.abort(); // shows a fresh prompt
  });

  // Returns undefined if the question was cancelled (Ctrl+C) or input closed (Ctrl+D).
  const ask = async (query: string): Promise<string | undefined> => {
    questionAbort = new AbortController();
    try {
      return await rl.question(query, { signal: questionAbort.signal });
    } catch {
      return undefined;
    }
  };

  // `npm run dev -- --yolo` runs commands without asking (Pi's default).
  const yolo = process.argv.includes("--yolo");
  const confirmCommand = async (command: string): Promise<boolean> => {
    if (yolo) return true;
    const answer = await ask(`\n⚠️  Run: ${safeText(command)}\n   Allow? (y/n) `);
    return answer?.trim().toLowerCase() === "y";
  };

  const tools: Tool[] = [readTool, writeTool, editTool, createBashTool(confirmCommand)];

  if (ui.enabled) {
    ui.header(safeText(model), yolo);
  } else {
    console.log(
      `agent-core (${model})${yolo ? " [yolo: commands run without asking]" : ""}. ` +
        `Ctrl+C stops the current task; "exit", Ctrl+D or Ctrl+C twice quits.`,
    );
  }

  // Always say when AGENTS.md is in use: it steers the agent, and in a repo
  // someone else wrote, the user should know it's there.
  const agentsFile = loadAgentsFile(process.cwd());
  if (agentsFile) {
    console.log(`📄 Using AGENTS.md (${agentsFile.originalLength} characters)`);
    if (agentsFile.truncated) {
      console.log(`⚠️  AGENTS.md is too long: only the first ${MAX_AGENTS_CHARS} characters are used.`);
    }
  }
  console.log();

  // Running totals for the whole session, printed when you exit.
  const session = { turns: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0 };

  while (true) {
    const line = await ask(ui.prompt);
    if (closed) break;
    if (line === undefined) continue; // Ctrl+C at the prompt
    const input = line.trim();
    if (input === "exit" || input === "/exit") break;
    if (input === "") continue;
    if (input === "/help") {
      console.log("/status  Show model, token usage and session totals");
      console.log("/clear   Clear the screen and keep the conversation");
      console.log("/exit    Quit agent-core");
      continue;
    }
    if (input === "/clear") {
      if (ui.enabled) {
        console.clear();
        ui.header(safeText(model), yolo);
      }
      continue;
    }
    if (input === "/status") {
      console.log(`${safeText(model)} · ${contextWindowTokens.toLocaleString("en-US")} token window`);
      console.log(`${session.turns} turns · ${session.modelCalls} calls · ${describeUsage(session, prices)}`);
      continue;
    }
    session.turns++;

    // Remember where this turn starts, so a failed turn can be undone cleanly.
    const historyLengthBefore = history.length;
    history.push({ role: "user", content: input });
    process.stdout.write(ui.assistant);
    ui.busy("Thinking");

    // Tokens for this turn only (one turn can be several model calls).
    const turn: Usage = { inputTokens: 0, outputTokens: 0 };
    // True right after a "resuming" notice, until the continuation's first text arrives.
    let resumedReply = false;

    turnAbort = new AbortController();
    try {
      const options = { signal: turnAbort.signal, contextWindowTokens };
      for await (const event of runAgent(provider, history, tools, options)) {
        if (event.type !== "usage") ui.stop();
        switch (event.type) {
          case "compacted":
            console.log(`\nCompacted history (about ${event.estimatedTokensSaved} fewer input tokens).`);
            break;
          case "compaction_skipped":
            console.log(`\nSkipped compaction: ${event.reason}`);
            break;
          case "text":
            // Mark where a resumed reply picks up again, e.g. "…lo, world".
            if (resumedReply) {
              process.stdout.write("…");
              resumedReply = false;
            }
            process.stdout.write(safeText(event.text));
            break;
          case "tool_start":
            process.stdout.write(ui.tool(event.call));
            break;
          case "tool_end": {
            const status = toolStatus(event.call.name, event.result);
            process.stdout.write(` → ${safeText(status)}\n`);
            ui.busy("Thinking");
            break;
          }
          case "usage":
            // Added to the session right away, so tokens spent on a turn that
            // later fails are still counted: they were used (and billed).
            turn.inputTokens += event.usage.inputTokens;
            turn.outputTokens += event.usage.outputTokens;
            session.modelCalls++;
            session.inputTokens += event.usage.inputTokens;
            session.outputTokens += event.usage.outputTokens;
            break;
          case "continue":
            // Same visual marker as a resumed reply: the text picks up after "…".
            process.stdout.write(
              `\n↪ The reply hit the length limit. Asking for the rest (${event.count} of ${event.max})...\n`,
            );
            resumedReply = true;
            break;
          case "retry": {
            const seconds = (event.delayMs / 1000).toFixed(1);
            const attempt = `(attempt ${event.attempt} of ${event.maxRetries})`;
            if (event.resuming) {
              // The reply will carry on from where it stopped: nothing gets repeated.
              process.stdout.write(`\n⏳ ${event.error}\n   Resuming the reply in ${seconds}s ${attempt}...\n`);
              resumedReply = true;
            } else {
              // Nothing usable to continue from, so the reply starts over.
              process.stdout.write(`\n⏳ ${event.error}\n   Retrying in ${seconds}s ${attempt}...\n`);
            }
            break;
          }
          case "done":
            // A normal answer was already streamed as text; only explain the other endings.
            if (event.reason === "empty") {
              console.log("\n⚠️  The model ended its turn without an answer.");
            } else if (event.reason === "max_steps") {
              console.log(`\n⚠️  ${event.text} Ask it to continue, or give it a smaller task.`);
            } else if (event.reason === "cut_off") {
              console.log(
                "\n⚠️  The reply was cut off by the length limit, even after continuing. " +
                  "Any unfinished tool call was not run. Try asking for a shorter answer, or split the task.",
              );
            } else if (event.reason === "refused") {
              console.log("\n⚠️  The model or provider refused to answer this request.");
            }
            console.log(ui.muted(`\n[${describeUsage(turn, prices)}]`));
            console.log(ui.enabled ? ui.rule() : "");
            break;
        }
      }
    } catch (err) {
      ui.stop();
      // The turn was stopped (Ctrl+C) or failed for good. Tidy the history and keep going.
      const stopped = turnAbort.signal.aborted;
      const message = stopped
        ? "Stopped by the user (Ctrl+C)"
        : err instanceof Error ? err.message : String(err);
      const keptSteps = closeInterruptedTurn(history, historyLengthBefore, message);

      const headline = stopped ? "⏹  Stopped." : `❌ ${message}`;
      if (keptSteps === 0) {
        console.log(`\n${headline}\n   Your message wasn't kept. Send it again to retry.\n`);
      } else {
        console.log(
          `\n${headline}\n   The ${keptSteps} finished tool step(s) were kept, so the agent ` +
            `remembers what it already did. Ask it to continue.\n`,
        );
      }
    } finally {
      ui.stop();
      turnAbort = undefined;
    }

    // Save after interruption cleanup. A disk error must never undo a completed turn.
    if (history.length > historyLengthBefore) {
      try {
        await saveSession(history);
      } catch (error) {
        console.error("Could not save session:", error instanceof Error ? error.message : String(error));
      }
    }
  }

  if (!closed) rl.close();

  console.log("\nSession summary");
  console.log(`  turns: ${session.turns}, model calls: ${session.modelCalls}`);
  console.log(`  ${describeUsage(session, prices)}`);
  if (!prices) {
    console.log("  cost: not shown (set PRICE_INPUT_PER_M and PRICE_OUTPUT_PER_M in .env)");
  }
}

// "tokens: 1,234 in, 56 out, cost $0.0031" (cost only when prices are set).
function describeUsage(usage: Usage, prices: Prices | undefined): string {
  const n = (count: number) => count.toLocaleString("en-US"); // 12345 -> "12,345"
  const tokens = `tokens: ${n(usage.inputTokens)} in, ${n(usage.outputTokens)} out`;
  return prices ? `${tokens}, cost ${formatCost(costOf(usage, prices))}` : tokens;
}

main().catch((err) => {
  console.error("\nError:", err instanceof Error ? err.message : err);
  process.exit(1);
});
