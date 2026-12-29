import { expect, it } from "vitest";
import { safeText, toolStatus } from "../src/tui.js";

it.each([
  ["The user declined to run this command.", "Declined"],
  ["done\n\nExit code: 0", "✅ Exit code: 0"],
  ["failed\n\nExit code: 1", "❌ Exit code: 1"],
  ["output\n\nStopped: the command took longer than 1s.", "Stopped: the command took longer than 1s."],
])("shows the shell outcome for %s", (result, expected) => {
  expect(toolStatus("bash", result)).toBe(expected);
});

it("shows terminal control characters in approval prompts", () => {
  expect(safeText("echo test\r\x1b[2K")).toBe("echo test\\x0d\\x1b[2K");
});
