import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Message } from "../ai/types.js";

const text = z.string();
const savedMessage = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: text }),
  z.object({
    role: z.literal("assistant"),
    content: text,
    toolCalls: z.array(z.object({ id: text, name: text, arguments: text })).optional(),
  }),
  z.object({ role: z.literal("tool"), toolCallId: text, content: text }),
]);

export function sessionDirectory(cwd: string, root = join(homedir(), ".agent-core", "sessions")) {
  const project = createHash("sha256").update(cwd).digest("hex");
  return join(root, project);
}

export async function loadLatestSession(directory: string): Promise<Message[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"));
  let latest: string | undefined;
  let latestTime = -Infinity;
  for (const file of files) {
    const path = join(directory, file.name);
    const { mtimeMs } = await stat(path);
    if (mtimeMs > latestTime) {
      latest = path;
      latestTime = mtimeMs;
    }
  }
  if (!latest) return [];

  const lines = (await readFile(latest, "utf8")).trimEnd().split(/\r?\n/);
  const pending = new Set<string>();
  const messages: Message[] = [];
  for (const [index, line] of lines.entries()) {
    const invalid = new Error(`Invalid session at ${latest}, line ${index + 1}.`);
    let message: Message;
    try {
      message = savedMessage.parse(JSON.parse(line));
    } catch {
      throw invalid;
    }
    if (message.role === "tool") {
      if (!pending.delete(message.toolCallId)) throw invalid;
    } else {
      if (pending.size) throw invalid;
      if (message.role === "assistant") {
        for (const call of message.toolCalls ?? []) pending.add(call.id);
      }
    }
    messages.push(message);
  }
  if (pending.size || messages.at(-1)?.role === "user") {
    throw new Error(`Incomplete turn in session ${latest}.`);
  }
  return messages;
}

// Each CLI instance owns its snapshot, even when two resume the same session.
// Publish only complete turns so a failed write leaves the last snapshot usable.
export function createSessionWriter(directory: string) {
  const path = join(directory, randomUUID() + ".jsonl");
  return async (history: readonly Message[]) => {
    // The CLI rebuilds the system prompt from today's project instructions.
    const lines = history.filter((message) => message.role !== "system").map((message) => JSON.stringify(message));
    if (!lines.length) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path + ".tmp";
    try {
      await writeFile(temporary, lines.join("\n") + "\n", { mode: 0o600 });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  };
}
