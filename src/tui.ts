import { basename } from "node:path";
import type { ToolCall } from "./ai/types.js";

export function toolStatus(name: string, result: string) {
  if (result.startsWith("Error:")) return "❌ " + result;
  if (name === "bash") {
    if (result === "The user declined to run this command.") return "Declined";
    const status = result.slice(result.lastIndexOf("\n") + 1);
    if (status.startsWith("Stopped:")) return status;
    if (status.startsWith("Exit code: ")) return (status === "Exit code: 0" ? "✅ " : "❌ ") + status;
  }
  const lines = result.split("\n").length;
  return `✅ ${lines} ${lines === 1 ? "line" : "lines"}`;
}

// Keep the transcript in terminal scrollback. Only the temporary activity line
// is redrawn, and only while readline is idle.
export function createTui(plain: boolean) {
  const out = process.stdout;
  const enabled = !plain && Boolean(process.stdin.isTTY && out.isTTY) && process.env.TERM !== "dumb";
  const color = enabled && !process.env.NO_COLOR && out.hasColors();
  const paint = (code: string, text: string) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const accent = (text: string) => paint("1;36", text);
  const muted = (text: string) => paint("90", text);
  const rule = () => muted("─".repeat(Math.max(1, Math.min(out.columns - 1, 80))));
  let timer: NodeJS.Timeout | undefined;

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    out.cursorTo(0);
    out.clearLine(0);
  }

  function busy(label: string) {
    if (!enabled) return;
    stop();
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let frame = 0;
    const draw = () => {
      out.cursorTo(0);
      out.write(accent(frames[frame++ % frames.length]!) + muted(" " + label));
    };
    draw();
    timer = setInterval(draw, 100).unref();
  }

  function header(model: string, yolo: boolean) {
    console.log(accent("◆ agent-core") + muted("  /  ") + basename(process.cwd()));
    console.log(`${model}  ·  ${yolo ? paint("1;33", "Auto-approve shell") : "Ask before shell commands"}`);
    console.log(muted("/help  commands    Ctrl+C  stop    /exit  quit"));
    console.log(rule());
  }

  function tool(call: ToolCall) {
    if (!enabled) return `\n🔧 ${call.name}(${call.arguments})`;
    let detail = call.arguments;
    try {
      const args = JSON.parse(call.arguments);
      detail = String(args?.path ?? args?.command ?? detail);
    } catch {
      // Invalid arguments still appear in the transcript for diagnosis.
    }
    const width = Math.max(8, out.columns - call.name.length - 8);
    const preview = safeText(detail).replace(/\s+/g, " ");
    const clipped = preview.length > width ? preview.slice(0, width - 1) + "…" : preview;
    return "\n" + accent("  ↳ " + safeText(call.name)) + "  " + muted(clipped);
  }

  return {
    enabled, header, tool, busy, stop, rule, muted,
    prompt: enabled ? accent("❯ ") : "you> ",
    assistant: enabled ? "\n" + accent("◆ agent") + "\n" : "\nassistant> ",
  };
}

// Make terminal controls visible without executing them, including in approvals.
export function safeText(text: string) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (char) =>
    "\\x" + char.charCodeAt(0).toString(16).padStart(2, "0"));
}
