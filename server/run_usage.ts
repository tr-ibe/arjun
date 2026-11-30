import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { findSessionFile } from "./timeline.js";

// The tokens one run used, per model, read from Claude Code's own session files when the run ends:
// the session itself and any subagents it started (`<session>/subagents/*.jsonl`). A continue resumes
// the same session, so only the calls made between the run's start and end count towards it.
export interface TokenCounts {
  calls: number;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

export interface RunUsage {
  total: TokenCounts;
  models: Record<string, TokenCounts>;
}

const empty = (): TokenCounts => ({ calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0 });

function add(into: TokenCounts, from: TokenCounts): void {
  into.calls += from.calls;
  into.input += from.input;
  into.cache_write += from.cache_write;
  into.cache_read += from.cache_read;
  into.output += from.output;
}

function sessionFiles(sessionId: string): string[] {
  const main = findSessionFile(sessionId);
  if (!main) return [];
  const subagents = join(dirname(main), basename(main, ".jsonl"), "subagents");
  const files = [main];
  if (existsSync(subagents)) {
    for (const name of readdirSync(subagents)) if (name.endsWith(".jsonl")) files.push(join(subagents, name));
  }
  return files;
}

export function readRunUsage(sessionId: string, startedAt: string, endedAt: string): RunUsage | null {
  const files = sessionFiles(sessionId);
  if (!files.length) return null;
  const from = Date.parse(startedAt);
  const to = Date.parse(endedAt);

  // Claude Code writes one line per content block, each carrying its message's usage, so a message
  // counts once, from its last line.
  const messages = new Map<string, { model: string; counts: TokenCounts }>();
  for (const file of files) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.includes('"usage"')) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const usage = row?.message?.usage;
      // "<synthetic>" messages are Claude Code's own (an API error shown as a reply), not model calls.
      if (row?.type !== "assistant" || !usage || row.message.model === "<synthetic>") continue;
      const at = Date.parse(row.timestamp);
      if (!(at >= from && at <= to)) continue;
      const id = row.message.id ?? row.uuid;
      messages.set(`${file}:${id}`, {
        model: row.message.model ?? "unknown",
        counts: {
          calls: 1,
          input: usage.input_tokens ?? 0,
          cache_write: usage.cache_creation_input_tokens ?? 0,
          cache_read: usage.cache_read_input_tokens ?? 0,
          output: usage.output_tokens ?? 0,
        },
      });
    }
  }
  if (!messages.size) return null;

  const result: RunUsage = { total: empty(), models: {} };
  for (const { model, counts } of messages.values()) {
    add((result.models[model] ??= empty()), counts);
    add(result.total, counts);
  }
  return result;
}
