/**
 * Which agent a ticket asks for: one `Agent:` line in its body, like `Check:`
 * and `After:`.
 *
 *   Agent: codex
 *   Agent: claude sonnet
 *
 * A harness name, then an optional model, and nothing else. agent_launch reads
 * the line when the call names no `harness` (launch/tool.ts `harnessForTicket`).
 * A ticket with no line runs in the repo's `agent` setting (TDM-130), else claude.
 * The line NAMES a harness. It cannot define one: a name is looked up among the
 * built-ins and the owner's harnesses.json, and anything that is not a harness
 * name and an optional model makes the line invalid. Nothing here guesses.
 *
 * How a body is read:
 *   - Line by line. The word `agent` in any case, at the start of the line
 *     after any indentation, quote, list or emphasis marks (the `[\s>*_-]*`
 *     prefix order.ts reads `After:` with), then a colon. So `- Agent: codex`,
 *     `**Agent:** codex`, `> agent: codex` and `_Agent: codex_` are the line.
 *     A line that starts with a backtick is prose about the line, not the line.
 *   - Lines inside a fenced block (``` or ~~~) are not read. That is stricter
 *     than `After:`, on purpose: a ticket that documents the line shows one.
 *   - The FIRST such line is the ticket's line, valid or not. Later ones are
 *     counted (`later`) and never read. A line with nothing after the colon is
 *     a heading, not the line.
 *   - Backticks and `*` are dropped from the value, and `_` where it wraps a
 *     word. What is left is split at spaces: one word is the harness, two are
 *     the harness and the model, more is invalid. Nothing else is trimmed, so
 *     `Agent: codex.` names the harness "codex.".
 *   - The harness is lower-cased and must be in a harness name's alphabet
 *     (harness.ts: letters, digits, `.`, `_`, `-`, starting with a letter or a
 *     digit). The model is kept as written. Whether it is a model name is
 *     checked by `isModelName` where it is used, so the refusal can say so.
 *   - `Agent: human` is not a harness. A human's ticket is marked by its
 *     assignee; the line is only recognised so that it is never launched.
 *
 * Pure: no IO.
 */
import { isModelName } from "./harness.js";

/** What every found line carries, for the answer that quotes it. */
type AgentLineAt = {
  /** The line as written: trimmed, and cut when it is long. */
  line: string;
  /** Its 1-based line number in the body. */
  lineNo: number;
  /** How many `Agent:` lines follow it. They are not read. */
  later: number;
};

export type AgentLine =
  | (AgentLineAt & { kind: "agent"; harness: string; model?: string })
  /** `Agent: human`: the ticket is meant for a person. */
  | (AgentLineAt & { kind: "human" })
  /** Not a harness name and an optional model. `problem` says what is wrong, as a clause. */
  | (AgentLineAt & { kind: "invalid"; problem: string });

/** What an `Agent:` line says in place of a harness when the ticket is for a person. */
export const AGENT_LINE_HUMAN = "human";

const AGENT_LINE = /^([\s>*_-]*)agent[*_]*\s*:(.*)$/i;
const FENCE = /^\s*(```|~~~)/;
/** harness.ts `HARNESS_NAME`: the names readHarnesses keeps. */
const HARNESS_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_LINE = 120;

const short = (s: string) => {
  const t = s.trim();
  return t.length > MAX_LINE ? `${t.slice(0, MAX_LINE - 3)}...` : t;
};

/** The words after the colon, with markdown's marks taken off. */
function wordsOf(prefix: string, value: string): string[] {
  const words = value
    .replace(/[`*]/g, "")
    .trim()
    .split(/\s+/)
    // A word that starts with `_` is wrapped in emphasis: no name starts with one.
    .map((w) => (w.startsWith("_") ? w.replace(/^_+|_+$/g, "") : w))
    .filter(Boolean);
  // Emphasis opened before `Agent` closes after the last word.
  if (prefix.includes("_") && words.length) {
    const last = words[words.length - 1].replace(/_+$/, "");
    if (last) words[words.length - 1] = last;
    else words.pop();
  }
  return words;
}

/** The ticket's `Agent:` line: the first one outside a fenced block. Undefined when the body has none. */
export function parseAgentLine(body: unknown): AgentLine | undefined {
  if (typeof body !== "string" || !/agent/i.test(body)) return undefined;
  let fenced = false;
  let found: AgentLine | undefined;
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = AGENT_LINE.exec(lines[i]);
    if (!m) continue;
    const words = wordsOf(m[1], m[2]);
    if (!words.length) continue;
    if (found) {
      found.later += 1;
      continue;
    }
    const at: AgentLineAt = { line: short(lines[i]), lineNo: i + 1, later: 0 };
    const harness = words[0].toLowerCase();
    if (harness === AGENT_LINE_HUMAN) found = { ...at, kind: "human" };
    else if (!HARNESS_NAME.test(harness)) {
      found = { ...at, kind: "invalid", problem: `${JSON.stringify(words[0])} is not a harness name (letters, digits, '.', '_' and '-')` };
    } else if (words.length > 2) {
      found = { ...at, kind: "invalid", problem: `it has ${words.length} words, and the line takes a harness name and at most a model` };
    } else found = { ...at, kind: "agent", harness, ...(words[1] ? { model: words[1] } : {}) };
  }
  return found;
}

/**
 * A harness and an optional model written as plain words, the way an `Agent:`
 * line's value reads: `claude opus`, `codex`. The repo setting `agent`
 * (reposettings.ts, TDM-130) is read with it. No markdown is taken off. The
 * harness is lower-cased; the model must be a model name. Whether the harness
 * exists is not checked here. A string is the problem, as a clause.
 */
export function parseAgentWords(value: string): { harness: string; model?: string } | string {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "it names no harness";
  if (words.length > 2) return `it has ${words.length} words, and it takes a harness name and at most a model`;
  const harness = words[0].toLowerCase();
  if (harness === AGENT_LINE_HUMAN) return `"human" is not a harness`;
  if (!HARNESS_NAME.test(harness)) return `${JSON.stringify(words[0])} is not a harness name (letters, digits, '.', '_' and '-')`;
  if (words[1] !== undefined && !isModelName(words[1])) return `${JSON.stringify(words[1])} is not a model name`;
  return { harness, ...(words[1] ? { model: words[1] } : {}) };
}

/** The harness and model a ticket's line asks for, as a queue row shows them. Undefined without a line that could be launched as written. */
export function agentOf(body: unknown): { harness: string; model?: string } | undefined {
  const line = parseAgentLine(body);
  if (line?.kind !== "agent") return undefined;
  if (line.model !== undefined && !isModelName(line.model)) return undefined;
  return { harness: line.harness, ...(line.model ? { model: line.model } : {}) };
}

/** A proposed ticket, for the warnings at proposal. */
export type ProposedAgent = { ticketId?: string; title: string; body?: unknown };

/**
 * Warnings for `Agent:` lines in proposed tickets: a line that is not a
 * harness and an optional model, a harness that does not exist here
 * (`harnesses` is every name that does), a model that is not a model name,
 * `Agent: human`, and a second line. One plain line each, naming the ticket.
 */
export function agentLineWarnings(proposed: ProposedAgent[], harnesses: string[]): string[] {
  const out: string[] = [];
  const names = [...harnesses].sort().join(", ");
  for (const p of proposed) {
    const line = parseAgentLine(p.body);
    if (!line) continue;
    const who = p.ticketId ?? `"${p.title}"`;
    const quoted = JSON.stringify(line.line);
    if (line.kind === "invalid") {
      out.push(`${who} has an Agent: line that is not a harness name and an optional model: ${quoted} (${line.problem}). agent_launch refuses the ticket unless the call names a harness.`);
    } else if (line.kind === "human") {
      out.push(`${who} says ${quoted}. "human" is not a harness, and agent_launch refuses the ticket. A human's ticket is marked with assignee "human", not with this line.`);
    } else if (!harnesses.includes(line.harness)) {
      out.push(`${who} says ${quoted}, and no harness here is named ${JSON.stringify(line.harness)}. The harnesses: ${names}. agent_launch refuses the ticket unless the call names one.`);
    } else if (line.model !== undefined && !isModelName(line.model)) {
      out.push(`${who} says ${quoted}, and ${JSON.stringify(line.model)} is not a model name. agent_launch refuses the ticket unless the call names a model.`);
    }
    if (line.later) out.push(`${who} has ${line.later + 1} Agent: lines. Only the first is read: ${quoted}.`);
  }
  return out;
}
