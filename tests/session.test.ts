import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeInterruptedTurn } from "../src/agent/history.js";
import { createSessionWriter, loadLatestSession, sessionDirectory } from "../src/agent/session.js";
import type { Message } from "../src/ai/types.js";

let root: string;
let directory: string;
const turn: Message[] = [
  { role: "user", content: "Read the file.\nThen explain it." },
  { role: "assistant", content: "Done." },
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-core-session-"));
  directory = sessionDirectory("project-a", root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("saves one JSON line per message, omits the system prompt and isolates projects", async () => {
  const save = createSessionWriter(directory);
  expect(await loadLatestSession(directory)).toEqual([]);
  await save([{ role: "system", content: "Old instructions" }, ...turn]);
  const [file] = await readdir(directory);
  const lines = (await readFile(join(directory, file!), "utf8")).trimEnd().split("\n");
  expect(lines.map((line) => JSON.parse(line))).toEqual(turn);
  expect(await loadLatestSession(sessionDirectory("project-b", root))).toEqual([]);
});

it("resumes the latest snapshot and avoids duplicate messages on subsequent saves", async () => {
  const first = createSessionWriter(directory);
  await first(turn);
  const [name] = await readdir(directory);
  const original = join(directory, name!);
  await utimes(original, 1, 1);
  const resumed = createSessionWriter(directory);
  const history = [...await loadLatestSession(directory), ...turn];
  await resumed(history);
  await resumed(history);
  await writeFile(join(directory, "unfinished.jsonl.tmp"), "{");
  expect(await loadLatestSession(directory)).toEqual(history);
  expect((await readdir(directory)).filter((file) => file.endsWith(".jsonl"))).toHaveLength(2);
});

it("restores completed and skipped tool results after interruption cleanup", async () => {
  const history: Message[] = [
    { role: "user", content: "Read both files" },
    { role: "assistant", content: "", toolCalls: [
      { id: "a", name: "read", arguments: '{"path":"a"}' },
      { id: "b", name: "read", arguments: '{"path":"b"}' },
    ] },
    { role: "tool", toolCallId: "a", content: "First file" },
  ];
  closeInterruptedTurn(history, 0, "Cancelled");
  await createSessionWriter(directory)(history);
  expect(await loadLatestSession(directory)).toEqual(history);
});

it.each(["{", '{"role":"system","content":"Old prompt"}', '{"role":"tool","content":"x","toolCallId":"a"}'])(
  "rejects invalid session data without overwriting the file",
  async (data) => {
    const path = join(root, "broken.jsonl");
    await writeFile(path, data);
    await expect(loadLatestSession(root)).rejects.toThrow("Invalid session");
    expect(await readFile(path, "utf8")).toBe(data);
  },
);
