import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { LlmTool } from './types';
import { SchemaGate, LOAD_TOOL_SCHEMAS, LOAD_TOOL_SCHEMAS_TOOL, CORE_DOMAINS } from './tools/schemaGate';
import { runWorkspaceQuery, QUERY_WORKSPACE_DEFAULT_TIMEOUT_MS, QUERY_WORKSPACE_TOOL_NAME } from './queryWorkspace';
import { interruptedToolResult, shouldInterruptTool } from '../shared/toolInterrupt';
import { isWorkItemEchoComment, splitAcceptanceCriteria } from '../shared/workItemContent';
import { Services } from '../services';
import { getSettings, getActiveOrg } from '../config/settings';
import { isCommandSessionApproved, terminalCommandKey, terminalCommandList } from './tool-approval-ui';
import { matchesToolPattern, matchesCommandPattern, isHarmlessCommand, hasUnquotedShellOperators } from './consent';
import { countTokens } from './context/tokenCounter';
import { renderTodoChecklist } from '../services/todo/TodoStore';
import { logger } from '../services/logger';
import { readMemoryBudget, validateMemoryEntry } from '../memory/memoryBudget';
import { capSkillContent, readSkillBudget } from '../shared/skillBudget';
import { buildDocumentationProject, describeDocTemplates } from '../shared/documentation/docBuild';
import type { AdoWorkItem, AdoComment } from '../ado/types';

// ── Tool-result size guard ────────────────────────────────────────────────
// Token optimization: a tool result is stored in the conversation and
// re-sent with EVERY agentic iteration (agentic.ts). Big results — whole
// file reads, long command output, full work-item threads — are the single
// biggest token driver on long turns. `capToolResult` trims the PAYLOAD to
// a token budget with a head+tail strategy and a truncation marker, so the
// model still sees the start, the end, and that output was cut. Kept O(1)
// budget across all iterations.

/** Default token budget for a single tool result fed back to the model. */
const TOOL_RESULT_TOKEN_BUDGET = 4000;
/** When truncating, how much of the budget goes to the HEAD (rest = tail). */
const TOOL_RESULT_HEAD_RATIO = 0.6;

/**
 * Cap a tool result string to roughly `budgetWidth` (default
 * TOOL_RESULT_TOKEN_BUDGET) tokens. Returns the text unchanged when it fits;
 * otherwise returns head + '\n…[truncated; omitted N chars]…\n' + tail.
 */
export function capToolResult(content: string, budgetWidth: number = TOOL_RESULT_TOKEN_BUDGET): string {
  if (!content) return content;
  const tokens = countTokens(content);
  if (tokens <= budgetWidth) return content;
  const headToks = Math.floor(budgetWidth * TOOL_RESULT_HEAD_RATIO);
  const tailToks = budgetWidth - headToks;
  // Convert token budget back to a char budget using the content's actual chars/token ratio.
  const ratio = Math.max(1, Math.min(4, Math.floor(content.length / Math.max(tokens, 1))));
  const headChars = headToks * ratio;
  const tailChars = tailToks * ratio;
  const head = content.slice(0, headChars);
  const tail = content.length - tailChars > headChars ? content.slice(-tailChars) : '';
  const omitted = content.length - head.length - tail.length;
  return `${head}\n\n…[result truncated: ${omitted.toLocaleString()} chars / ~${(tokens - budgetWidth).toLocaleString()} tokens omitted; use a narrower range or targeted query for the rest]…${tail ? '\n\n' + tail : ''}`;
}

// ── Grep line truncation (pi parity) ───────────────────────────────────────
// Each search_files match line is capped at GREP_MAX_LINE_LENGTH chars with an
// explicit marker — mirrors pi's truncateLine(). Long minified/compiled lines
// are the main context blow-up on searches; capping per line keeps a hit useful
// without flooding the conversation.

/** Max chars returned for a single search_files match line. */
export const GREP_MAX_LINE_LENGTH = 500;
/** Default max matches for search_files. */
export const DEFAULT_SEARCH_RESULTS = 100;
/** Absolute ceiling for search_files matches. */
export const MAX_SEARCH_RESULTS = 200;
/** Max files scanned by one search_files call (bounds read cost). */
export const MAX_SEARCH_FILES = 400;
/** Default exclusion glob for search_files (mirrors list_workspace). */
export const SEARCH_EXCLUDE_GLOB = '**/{node_modules,.git,dist,.vscode,out}/**';
/** Max lines returned by read_file before truncation note is applied. */
export const MAX_READ_FILE_LINES = 400;
/** Max files read in a single batch read_file call. */
export const MAX_BATCH_READ_FILES = 10;

/**
 * Truncate a single match line to fit within `maxChars`, adding an explicit
 * marker so the model knows the line was cut (pi: truncateLine).
 */
export function truncateMatchLine(line: string, maxChars: number = GREP_MAX_LINE_LENGTH): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars)}... [truncated]`;
}

/** A single grep hit: relative path + 1-indexed line number + (truncated) text. */
export interface GrepLineHit {
  path: string;
  line: number;
  text: string;
}

/**
 * Parse and sanitize a regex query string for search_files.
 * Supports inline flags commonly emitted by LLMs (e.g. `(?i)`, `(?m)`, `(?s)`, `(?ims)`),
 * stripping them from the pattern and applying them as JS RegExp flags.
 * Also handles inline flag groups like `(?i:pattern)` by unwrapping the inner pattern.
 */
export function parseSearchRegex(raw: string, explicitFlags?: string): { re: RegExp } | { error: string } {
  let pattern = raw;
  const flagSet = new Set<string>(explicitFlags ? explicitFlags.split('') : []);

  // 1. Detect and strip leading inline flags like (?i), (?im), (?ims), etc.
  const leadingInlineMatch = pattern.match(/^\(\?([-a-zA-Z]+)\)/);
  if (leadingInlineMatch) {
    for (const char of leadingInlineMatch[1]) {
      if ('imsuy'.includes(char)) {
        flagSet.add(char);
      }
    }
    pattern = pattern.slice(leadingInlineMatch[0].length);
  }

  // 2. Unwrap inline flag groups like (?i:pattern) or (?-i:pattern)
  if (pattern.includes('(?')) {
    pattern = pattern.replace(/\(\?([-a-zA-Z]+):([^)]*)\)/g, (_match, flags, inner) => {
      for (const char of flags) {
        if ('imsuy'.includes(char)) {
          flagSet.add(char);
        }
      }
      return inner;
    });
  }

  // 3. Strip any standalone embedded inline flags like (?i) or (?-i)
  if (pattern.includes('(?')) {
    pattern = pattern.replace(/\(\?([-a-zA-Z]+)\)/g, (_match, flags) => {
      for (const char of flags) {
        if ('imsuy'.includes(char)) {
          flagSet.add(char);
        }
      }
      return '';
    });
  }

  // 4. Construct the RegExp
  const flags = Array.from(flagSet).join('');
  try {
    return { re: new RegExp(pattern, flags) };
  } catch (err) {
    return {
      error: `search_files: invalid regex: ${err instanceof Error ? err.message : String(err)}. Note: JS RegExp engine is used.`,
    };
  }
}

/**
 * Scan UTF-8 text line-by-line for regex hits (pure — unit-testable).
 * Safe for global/sticky regexes: resets lastIndex per line so `g`-flagged
 * patterns can't skip lines.
 */
export function grepLines(
  text: string,
  re: RegExp,
  truncate: number = GREP_MAX_LINE_LENGTH,
): Array<{ line: number; text: string }> {
  const hits: Array<{ line: number; text: string }> = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    re.lastIndex = 0;
    if (re.test(lines[i]!)) {
      hits.push({ line: i + 1, text: truncateMatchLine(lines[i]!, truncate) });
    }
  }
  return hits;
}

/**
 * Grep over workspace files as URIs: reads each file, sniffs binary, scans
 * with grepLines, stops once `limit` hits are collected. Failures on
 * individual files (deleted mid-scan, permission) are skipped, never fatal.
 */
async function collectGrepMatches(
  uris: readonly vscode.Uri[],
  re: RegExp,
  limit: number,
  toRel: (uri: vscode.Uri) => string,
): Promise<GrepLineHit[]> {
  const out: GrepLineHit[] = [];
  for (const uri of uris) {
    if (out.length >= limit) break;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(await vscode.workspace.fs.readFile(uri));
    } catch {
      continue; // disappeared / unreadable — skip, don't kill the search
    }
    // Null byte in the sample ⇒ binary ⇒ skip (regex on binary is garbage).
    const sample = buffer.subarray(0, Math.min(buffer.length, 512));
    if (sample.includes(0)) continue;
    const hits = grepLines(buffer.toString('utf8'), re);
    const rel = toRel(uri);
    for (const h of hits) {
      if (out.length >= limit) break;
      out.push({ path: rel, line: h.line, text: h.text });
    }
  }
  return out;
}


export interface ToolExecutor {
  tools: LlmTool[];
  /** Q8: current tool-use mode — inline (approval on mutating), plan (read-only), act (auto-approve), yolo (auto-approve everything). */
  mode: 'inline' | 'plan' | 'act' | 'yolo';
  setMode(mode: 'inline' | 'plan' | 'act' | 'yolo'): void;
  /** Reset per-turn state (e.g. consent-denied flag) at the start of a turn. */
  beginTurn(): void;
  execute(name: string, args: Record<string, any>, signal?: AbortSignal): Promise<string>;
  /**
   * Predict whether execute(name, args) would run WITHOUT prompting the user
   * (read-only, yolo/auto-approved, allowlisted, or blocked-without-consent).
   * The agentic loop uses this to choose parallel batch execution vs
   * sequential: a batch containing a consent-requiring call runs sequentially
   * so approval cards appear one at a time (pi parity).
   */
  canAutoExecute(name: string, args: Record<string, any>): boolean;
}

// Q8: read-only tools are always allowed (inline/plan/act).
// search_files = pure grep (no mutation); execute_skill loads skill
// instructions for the model to follow (no side effects of its own).
const READ_ONLY_TOOLS = new Set(['get_work_items', 'get_work_item', 'read_file', 'search_files', 'get_selection', 'list_workspace', 'read_workspace_memory', 'list_workspace_memory', 'execute_skill', 'resolve_pr_conflicts', 'list_doc_templates', 'explore_codebase', 'query_workspace', 'load_tool_schemas']);
// Q8: mutating tools need approval in inline mode; auto-approved in act mode;
// BLOCKED in plan mode (plan must never change state).
const MUTATING_TOOLS = new Set(['update_work_item_state', 'add_comment', 'create_work_item', 'delegate_to_agent', 'apply_diff', 'edit_file', 'delete_file', 'run_terminal_command', 'write_to_file', 'restore_checkpoint', 'write_workspace_memory', 'set_memory', 'delete_memory', 'commit_worktree', 'push_worktree', 'create_pull_request', 'build_documentation', 'add_service']);
// The session goal + to-do list are the MODEL'S OWN task ledger, persisted
// under `.ado-code/todos/` — they never touch workspace source. They are
// therefore allowed in EVERY mode (plan included: the goal and its plan are
// what planning produces) and never raise a consent prompt; gating every
// status tick would make the ledger useless. Not listed in MUTATING_TOOLS, so
// gateTool() runs them untouched.
const TODO_TOOLS = new Set(['set_goal', 'update_todo_list', 'read_todo_list']);

// Consent classification as plain arrays. gateTool() falls through to
// { action: 'run' } for any name outside MUTATING_TOOLS, so a mutating tool
// classified NOWHERE executes with no approval prompt at all. The registry
// guard (lazySchemas.test.ts → "every registered tool is classified exactly
// once") pins that each tool lands in exactly one of these three sets.
export const TOOL_CLASSIFICATION: {
  readonly readOnly: readonly string[];
  readonly mutating: readonly string[];
  readonly todo: readonly string[];
} = {
  readOnly: [...READ_ONLY_TOOLS],
  mutating: [...MUTATING_TOOLS],
  todo: [...TODO_TOOLS],
};

/** Builtin commands in cmd.exe on Windows that have no standalone executable in PATH. */
export const WIN_CMD_BUILTINS = new Set(['del', 'erase', 'dir', 'rmdir', 'rd', 'copy', 'move', 'type', 'cls']);

/**
 * Tokenize a command line string into argv tokens respecting single and double quotes.
 * Quoted substrings are preserved without outer quotes and with escaped quotes resolved.
 */
export function tokenizeCommandLine(cmd: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cmd)) !== null) {
    if (match[1] !== undefined) {
      tokens.push(match[1].replace(/\\"/g, '"'));
    } else if (match[2] !== undefined) {
      tokens.push(match[2].replace(/\\'/g, "'"));
    } else if (match[3] !== undefined) {
      tokens.push(match[3]);
    }
  }
  return tokens;
}

// ── Consent gate (pi parity: split gating from execution) ──────────────────
// The mode/consent decision is shared between execute() (which prompts on
// 'prompt') and canAutoExecute() (which only tests). Keeping it in ONE place
// guarantees the parallel/sequential decision can never disagree with an
// actual execution.

/** Result of the mode/consent gate for a single tool call. */
type GateAction =
  | { action: 'run' }                       // executes now, no user interaction
  | { action: 'prompt' }                    // needs the approval hook
  | { action: 'block'; error: string };     // rejected without prompting

/**
 * Mode + consent gating WITHOUT executing. Side-effect-free apart from
 * reading settings and session-approval cache.
 */
function gateTool(
  name: string,
  args: Record<string, any>,
  state: { allowedTools?: readonly string[];  mode: 'inline' | 'plan' | 'act' | 'yolo'; deniedKeys: Set<string> },
  hooks: { onApprove?: (name: string, args: Record<string, any>) => Promise<boolean> },
): GateAction {
  // ── executor narrowing ──────────────────────────────────────────────
  // First rule, so a narrowed executor reports the narrowing instead of a
  // confusing mode error. A model that calls a tool it was not offered gets an
  // error here, never an execution.
  if (state.allowedTools && !state.allowedTools.includes(name)) {
    return { action: 'block', error: `tool '${name}' is not available in this scope` };
  }

  // ── Q8 mode gating ────────────────────────────────────────────────
  if (state.mode === 'plan' && !READ_ONLY_TOOLS.has(name) && !TODO_TOOLS.has(name)) {
    return { action: 'block', error: `tool '${name}' is not read-only and not allowed in plan mode` };
  }
  if (!MUTATING_TOOLS.has(name)) {
    return { action: 'run' };
  }
  if (state.mode === 'plan') {
    return { action: 'block', error: `tool '${name}' is mutating and not allowed in plan mode` };
  }
  // YOLO mode: skip ALL consent — auto-approve every tool including
  // terminal commands. No allowlist, no prompt. User chose full autonomy.
  if (state.mode === 'yolo') {
    // …EXCEPT pushing code to a remote repo, which is hard to undo and
    // reaches other people. adoCode.yolo.pushApproval (default true) routes
    // push_worktree / `git push` through the approval hook even in YOLO;
    // set it to false for full autonomy.
    if (pushRequiresApproval(name, args)) {
      if (!hooks?.onApprove) {
        return { action: 'block', error: `'${name}' pushes to the remote repository and requires approval, but no approval hook is wired` };
      }
      const denyKey = name === 'run_terminal_command'
        ? `run_terminal_command:${terminalCommandKey(args)}`
        : 'push_worktree';
      if (state.deniedKeys.has(denyKey)) {
        return { action: 'block', error: `remote push rejected by user (denied earlier this turn)` };
      }
      return { action: 'prompt' };
    }
    return { action: 'run' };
  }
  // Wildcard permission: tools matching adoCode.consent.autoApproveTools
  // patterns (e.g. "read_*", "get_*") skip ALL consent — no prompt,
  // no terminal allowlist. Read fresh so edits apply without a restart.
  const autoApproveTools = vscode.workspace.getConfiguration('adoCode').get<string[]>('consent.autoApproveTools', []);
  const toolAutoApproved = matchesToolPattern(name, autoApproveTools);
  // consent.harmlessAutoApprove: enabled ⇒ harmless (read-only) terminal
  // commands skip the approval gate entirely and run IMMEDIATELY — no consent
  // card, no countdown timer (0.6.5: the old timed auto-approve was too many
  // gates). Applies wherever a terminal command would otherwise prompt:
  // inline (mutating gate) and act (non-allowlisted commands). Plan mode
  // still blocks mutating tools outright above; YOLO never reaches this
  // branch (auto-runs everything — harmless commands included).
  if (name === 'run_terminal_command' && !toolAutoApproved) {
    const harmlessEnabled = vscode.workspace.getConfiguration('adoCode').get<boolean>('consent.harmlessAutoApprove', false);
    if (harmlessEnabled) {
      const cmds = terminalCommandList(args);
      if (cmds.length > 0 && cmds.every(c => isHarmlessCommand(c))) {
        return { action: 'run' };
      }
    }
  }
  // C3 fix: inline mode REQUIRES an approval hook. If none is wired, DENY —
  // never silently execute a mutating tool.
  if (state.mode === 'inline' && !toolAutoApproved) {
    if (!hooks?.onApprove) {
      return { action: 'block', error: `tool '${name}' requires approval, but no approval hook is wired` };
    }
    // After one denial, re-prompting the SAME command/tool is pointless —
    // deny it silently for the rest of the turn. A NEW command or tool still
    // pops a consent card (the user may allow it). Terminal commands key by
    // the exact command string (single or batch-joined) so a NEW command in
    // a batch still prompts.
    const denyKey = name === 'run_terminal_command'
      ? `run_terminal_command:${terminalCommandKey(args)}`
      : name;
    if (state.deniedKeys.has(denyKey)) {
      return { action: 'block', error: `tool '${name}' rejected by user (denied earlier this turn)` };
    }
    return { action: 'prompt' };
  }
  // C3 fix: act mode still enforces the terminal allowlist on
  // run_terminal_command (tokenized, operator-free — see helper below).
  // Commands not in the allowlist are routed through the approval hook so
  // the user can allow once, per-session, or permanently. Allowlist entries
  // support wildcards: "git *" permits any git subcommand.
  if (name === 'run_terminal_command' && state.mode === 'act' && !toolAutoApproved) {
    const allowlist = vscode.workspace.getConfiguration('adoCode').get<string[]>('act.terminalAllowlist', ['npm test', 'npm run lint', 'git diff', 'git status']);
    // Single OR batch: EVERY command must pass the allowlist / session cache.
    const commands = terminalCommandList(args);
    if (!commands.every(c => matchesCommandPattern(c, allowlist))) {
      // Check session cache first (user chose "Allow for Session" earlier)
      if (!commands.every(c => isCommandSessionApproved(c))) {
        // Not in allowlist and not session-approved — ask user
        if (!hooks?.onApprove) {
          return { action: 'block', error: `command not allowed in act mode (allowlist + no shell operators): ${commands.join('; ')}` };
        }
        if (state.deniedKeys.has(`run_terminal_command:${terminalCommandKey(args)}`)) {
          return { action: 'block', error: `command rejected by user: ${commands.join('; ')} (denied earlier this turn)` };
        }
        return { action: 'prompt' };
      }
    }
  }
  return { action: 'run' };
}

// ── Per-file mutation serialization (pi parity) ────────────────────────────
// Parallel agentic batches may contain several mutations to the SAME file.
// Read-modify-write on one file must never interleave; mutations to
// DIFFERENT files still run concurrently.
const fileMutationQueues = new Map<string, Promise<unknown>>();
function withFileMutationQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileMutationQueues.get(key) ?? Promise.resolve();
  const run = prev.then(() => fn());
  // Store a never-rejecting tail so a failed op doesn't poison the chain.
  fileMutationQueues.set(key, run.catch(() => undefined));
  return run;
}

/**
 * True when a call would PUSH code to a remote repository — the one operation
 * YOLO mode still guards (adoCode.yolo.pushApproval, default on):
 *   - the push_worktree tool (agent run branch → origin)
 *   - terminal commands whose first token is `git` and second `push`
 *     (e.g. "git push", "git push origin main"). Batch `commands` arrays
 *     count when ANY member is a push.
 */
function pushRequiresApproval(name: string, args: Record<string, any>): boolean {
  if (name === 'push_worktree') {
    const enabled = vscode.workspace.getConfiguration('adoCode').get<boolean>('yolo.pushApproval', true);
    return enabled;
  }
  if (name === 'run_terminal_command') {
    const enabled = vscode.workspace.getConfiguration('adoCode').get<boolean>('yolo.pushApproval', true);
    if (!enabled) return false;
    const commands = terminalCommandList(args);
    return commands.some(cmd => {
      const tokens = tokenizeCommandLine(cmd);
      return tokens.length >= 2 && tokens[0]!.toLowerCase() === 'git' && tokens[1]!.toLowerCase() === 'push';
    });
  }
  return false;
}

/**
 * Apply ordered edits to file text (pi parity: one `edit_file` call for
 * several disjoint changes). Each entry's oldText must be present at the
 * time it is applied — later edits match against progressively updated
 * text. Throws loudly on the first miss so a partial application never
 * silently succeeds (C5).
 */
export function applyOrderedEdits(text: string, edits: Array<{ oldText?: string; newText?: string }>): string {
  let updated = text;
  for (const e of edits) {
    if (!e.oldText || !updated.includes(e.oldText)) {
      throw new Error(`oldText not found: ${String(e.oldText ?? '').slice(0, 120)}`);
    }
    updated = updated.replace(e.oldText, e.newText ?? '');
  }
  return updated;
}
/**
 * The complete, mode-independent tool schema catalogue.
 *
 * Split out of createToolExecutor() so the schemas can be inspected without
 * building an executor — the token-budget measurement script and the lazy
 * schema gate both need the full list. createToolExecutor() narrows this list
 * per mode (and, with lazy schemas on, per session activation).
 */
export function createToolSchemas(): LlmTool[] {
  return [
    {
      name: 'get_work_items',
      description: 'List open work items assigned to the current user in Azure DevOps',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'get_work_item',
      description: 'Get details (description, acceptance criteria, comments) of one or more work items. For SEVERAL items, pass ALL ids in the `ids` array — ONE call instead of repeated ones (max 20 per call).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'number', description: 'Work item ID (single fetch)' },
          ids: { type: 'array', items: { type: 'number' }, description: 'Batch fetch: multiple work item IDs to fetch in this one call' },
        },
      },
    },
    {
      name: 'update_work_item_state',
      description: "Change a work item's state (e.g. Active, Resolved, Done, Closed)",
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'number' },
          state: { type: 'string', description: 'New state' },
        },
        required: ['id', 'state'],
      },
    },
    {
      name: 'add_comment',
      description: "Add a comment to a work item discussion thread. Use it for information that is NOT already on the item — never restate the description, acceptance criteria or the title back into the discussion; an identical comment is silently dropped.",
      parameters: {
        type: 'object',
        properties: { id: { type: 'number' }, text: { type: 'string' } },
        required: ['id', 'text'],
      },
    },
    {
      name: 'create_work_item',
      description: 'Create a new Azure DevOps work item (Task, Bug, Test Case, etc.) under a parent',
      parameters: {
        type: 'object',
        properties: {
          workItemType: { type: 'string', description: 'Work item type (Task, Bug, Test Case, etc.)' },
          title: { type: 'string', description: 'Work item title' },
          description: { type: 'string', description: 'Description or details' },
          acceptanceCriteria: { type: 'string', description: 'Acceptance criteria' },
          parentWorkItemId: { type: 'number', description: 'Parent work item ID (to create under)' },
          assignedTo: { type: 'string', description: 'Assign to (email or display name)' },
          tags: { type: 'string', description: 'Tags (comma-separated)' },
        },
        required: ['workItemType', 'title'],
      },
    },
    {
      name: 'delegate_to_agent',
      description: 'Hand a coding task to an installed external agent CLI; returns the agent output',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Full task instructions for the agent' },
          agent: { type: 'string', description: 'Agent name (claude, codex, opencode, hermes, pi, openclaw, aider, gemini, cursor-agent, dsh); omit for auto-pick' },
        },
        required: ['prompt'],
      },
    },
    // ── Merge flow: commit / push / PR for a finished agent run's worktree ──
    {
      name: 'commit_worktree',
      description: "Commit ALL changes in a finished agent run's worktree. After the agent finishes, so its work is preserved. Never touches main. Set allowFailed to commit a failed-verification run deliberately.",
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run id of the finished agent run (from the agent output)' },
          message: { type: 'string', description: 'Commit message; omit to default to ADO <id> + work item title, or just the run title when the run has no work item' },
          allowFailed: { type: 'boolean', description: 'Set true to commit a run whose verification FAILED (e.g. adapter crashed with no code changes). Omit for succeeded runs.' },
        },
        required: ['runId'],
      },
    },
    {
      name: 'push_worktree',
      description: 'Push an agent run\'s worktree branch to origin (never force-pushes, never pushes main/master). Call AFTER commit_worktree.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run id of the finished agent run' },
        },
        required: ['runId'],
      },
    },
    {
      name: 'create_pull_request',
      description: 'Create an ADO pull request from an agent run branch into the base branch. Call AFTER push_worktree. Refuses protected branches.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run id of the finished agent run' },
          title: { type: 'string', description: 'PR title; omit to default to ADO <id> + work item title, or just the run title when the run has no work item' },
          description: { type: 'string', description: 'PR description (summary of the changes)' },
        },
        required: ['runId'],
      },
    },
    {
      name: 'resolve_pr_conflicts',
      description: 'List conflicted files (base/our/their) for a run whose PR reports conflicts. READ-ONLY; resolve via edit_file/apply_diff on the worktreePath, then commit_worktree + push_worktree again.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'Run id of the finished agent run whose PR conflicts' },
        },
        required: ['runId'],
      },
    },
    // ── Q3 resolution: code tools ─────────────────────────────────────────
    {
      name: 'read_file',
      description: 'Read a workspace file or batch of files (up to 10 via paths). Without a range, files up to 400 lines return in full; longer files return their first 400 lines with a truncation note. Pass startLine/endLine to read a specific range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path (single file)' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Batch read: multiple file paths to read in one call (up to 10 files)' },
          startLine: { type: 'number', description: '1-based line number to start reading from' },
          endLine: { type: 'number', description: '1-based line number to stop reading at (inclusive)' },
        },
      },
    },
    {
      name: 'search_files',
      description: 'Grep a workspace file/directory for a regex; returns up to `limit` matches as path:line text (per-line truncated to 500 chars). READ-ONLY. Prefer this over reading whole files when locating code.',
      parameters: {
        type: 'object',
        properties: {
          regex: { type: 'string', description: 'Regular expression to search for (supports standard JS regex and inline flags like (?i) for case-insensitivity)' },
          flags: { type: 'string', description: 'Optional RegExp flags (e.g. "i" for case-insensitive search)' },
          path: { type: 'string', description: 'Workspace-relative file or directory to restrict the search to (optional; default: whole workspace)' },
          file_pattern: { type: 'string', description: 'Glob to restrict files, e.g. "src/**/*.ts", "*.test.ts" (takes precedence over path)' },
          limit: { type: 'number', description: 'Max matches to return (default 100, max 200)' },
        },
        required: ['regex'],
      },
    },
    {
      name: 'get_selection',
      description: 'Return the text currently selected in the active editor',
      parameters: { type: 'object', properties: {} },
    },
    {
      // Roadmap #8: a nested read-only search loop. Cheap to call, bounded by its
      // own iteration budget, and it returns a report instead of a transcript.
      name: 'explore_codebase',
      description:
        'Run a focused, read-only search subagent over the workspace and return its report. ' +
        'Use it for questions that need several searches before anything can be concluded ' +
        '("where is X decided?", "which callers break if Y changes?"). It cannot edit, run ' +
        'commands or touch work items. Cite-check its findings before acting on them.',
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description:
              'The single question the subagent should answer, plus any scope hints ' +
              '(directories, symbols, file patterns). Be specific: it cannot ask you back.',
          },
        },
        required: ['task'],
      },
    },
    {
      name: 'list_workspace',
      description: 'Map the workspace structure: list files (optionally filtered by a glob like `src/**/*.ts`; capped at 500 entries). Pass details: true to return file sizes in bytes. Use this to see directory layout before reading files.',
      parameters: {
        type: 'object',
        properties: {
          glob: { type: 'string', description: 'e.g. src/**/*.ts' },
          details: { type: 'boolean', description: 'Set true to return array of { path, bytes } objects (up to 150 files)' },
        },
      },
    },
    {
      name: 'apply_diff',
      description: 'Apply a unified diff to a workspace file (mutating)',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          diff: { type: 'string', description: 'Unified diff text' },
        },
        required: ['path', 'diff'],
      },
    },
    {
      name: 'edit_file',
      description: 'Replace text in a workspace file (mutating). For several disjoint changes to the SAME file, pass them as one call with the edits array instead of separate calls.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string', description: 'Exact text to replace (required when edits is omitted)' },
          newText: { type: 'string', description: 'Replacement text (required when edits is omitted)' },
          edits: {
            type: 'array',
            description: 'Batch of independent replacements in one call; applied in order. Use this for multiple disjoint edits to the same file.',
            items: {
              type: 'object',
              properties: {
                oldText: { type: 'string', description: 'Exact text to find' },
                newText: { type: 'string', description: 'Replacement text' },
              },
              required: ['oldText', 'newText'],
            },
          },
        },
        required: ['path'],
      },
    },
    {
      name: 'run_terminal_command',
      description: 'Run a shell command in the workspace (mutating; restricted in act mode). For several quick commands, pass the `commands` array — ONE call runs them all in order (outputs concatenated) instead of repeated calls.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Single command to run' },
          commands: { type: 'array', items: { type: 'string' }, description: 'Batch: commands to run in this one call (each is still checked for shell operators)' },
        },
      },
    },
    {
      name: 'write_to_file',
      description: 'Create or overwrite a file in the workspace',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          content: { type: 'string', description: 'File content to write' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'delete_file',
      description: 'Delete a file or directory in the workspace (mutating)',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file or directory path to delete' },
          recursive: { type: 'boolean', description: 'If true and path is a directory, delete recursively (default false)' },
        },
        required: ['path'],
      },
    },
    {
      name: 'restore_checkpoint',
      description: 'Restore workspace files to a previously saved checkpoint state (undo AI edits)',
      parameters: {
        type: 'object',
        properties: {
          checkpointId: { type: 'string', description: 'Checkpoint ID to restore' },
          taskId: { type: 'string', description: 'Task ID the checkpoint belongs to' },
        },
        required: ['checkpointId', 'taskId'],
      },
    },
    {
      name: 'delete_memory',
      description: 'Delete a stored memory entry by key — the only way to retire one. Use it the moment a memory becomes wrong, is superseded, or the user retracts it; overwriting is not enough when the fact no longer applies. Returns { ok, deleted } where deleted=false means the key did not exist.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Memory key to delete' },
          scope: { type: 'string', enum: ['user', 'workspace'], description: 'Which store: "user" (set_memory) or "workspace" (write_workspace_memory). Default: workspace' },
        },
        required: ['key'],
      },
    },
    {
      name: 'set_memory',
      description: 'Store a user memory (preference, instruction, correction, or context) that persists across sessions and is injected into future conversations. Keep it short — entries over the adoCode.memory.maxCharsPerEntry budget (default 400 chars) are rejected; keep it to one or two sentences, or split it into several entries.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Unique key for this memory (e.g. "code_style", "no_semicolons")' },
          category: { type: 'string', enum: ['preference', 'instruction', 'correction', 'context'], description: 'Memory category' },
          content: { type: 'string', description: 'The memory content to store' },
        },
        required: ['key', 'category', 'content'],
      },
    },
    {
      name: 'execute_skill',
      description: 'Load a skill\'s instructions (prompt/knowledge) plus your input so you can carry them out. READ-ONLY — returns the skill content for you to follow, it does not run anything itself.',
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'string', description: 'Skill ID (see Available Skills in the system prompt)' },
          input: { type: 'string', description: 'Task input/context to combine with the skill instructions' },
        },
        required: ['skillId', 'input'],
      },
    },
    // ── Workspace memory tools ──────────────────────────────────────
    {
      name: 'read_workspace_memory',
      description: 'Read a workspace-scoped memory entry by key',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string', description: 'Memory key to read' } },
        required: ['key'],
      },
    },
    {
      name: 'write_workspace_memory',
      description: 'Write or overwrite a workspace-scoped memory entry (key-value store under .ado-code/memory/). Keep it short — entries over the adoCode.memory.maxCharsPerEntry budget (default 400 chars) are rejected; keep it to one or two sentences, or split it into several entries.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Memory key' },
          value: { type: 'string', description: 'Content to store' },
        },
        required: ['key', 'value'],
      },
    },
    {
      name: 'list_workspace_memory',
      description: 'List all workspace memory keys',
      parameters: { type: 'object', properties: {} },
    },
    // ── Session goal + to-do list ───────────────────────────────────
    {
      name: 'set_goal',
      description: 'Record the GOAL of this chat session — the objective the work is meant to achieve, shown at the top of the ADO Code "To-do" view. Set it once, as soon as the objective is clear (a user request that implies more than a trivial edit, or an active work item). Keep it short and outcome-shaped (one line). Do NOT rewrite it to restate progress: the to-do list tracks progress, the goal stays stable. Setting a DIFFERENT objective archives the previous goal together with its steps and starts a clean to-do list (a mere rewording of the same objective keeps the list); the result reports what was archived and which steps were still open. Pass an empty string only if the goal genuinely no longer applies.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'The one-line objective for this session (empty string clears it)' },
        },
        required: ['goal'],
      },
    },
    {
      name: 'update_todo_list',
      description: 'Create or update the to-do list for THIS chat session (shown in the ADO Code "To-do" view). The list is MERGED, not replaced: items you leave out keep their status, so you may send only the steps you are touching. Sending the full list is still preferred: include finished items with status "completed" so progress stays visible. Keep exactly ONE item "in_progress" while you work on it and flip it to "completed" the moment it is actually done; never batch completions to the end of the turn. Pass mode "replace" only when the plan itself is being rewritten and the old steps are obsolete. Use it for any task with 3+ distinct steps.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: 'The to-do list, in execution order (merged into the existing list)',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string', description: 'Imperative one-line task (e.g. "Add the TodoStore service")' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Current state of this item' },
                activeForm: { type: 'string', description: 'Present-participle label shown while the item is in progress (e.g. "Adding the TodoStore service")' },
              },
              required: ['content', 'status'],
            },
          },
          mode: {
            type: 'string',
            enum: ['merge', 'replace'],
            description:
              'How to apply the list. "merge" (default) keeps items you omitted, with their status - so an abandoned step stays on the list forever. When a NEW objective arrives, call set_goal with it instead of appending to the old plan. The result reports `truncated` when the item cap had to evict steps. "replace" discards every existing item first — use it only when rewriting the plan.',
          },
        },
        required: ['todos'],
      },
    },
    {
      name: 'read_todo_list',
      description: 'Read the current to-do list for THIS chat session. Returns an empty list when no to-do list has been created yet.',
      parameters: { type: 'object', properties: {} },
    },
    // ── Documentation building ──────────────────────────────────────
    {
      name: 'list_doc_templates',
      description: "List the built-in documentation-project templates (Business Analysis doc-ba, IT Documentation doc-writer, Test & UAT doc-tester) and how many files each emits. Pass templateId to get that template's full file list plus the option keys build_documentation accepts. Read-only — call it before a build when you need to know what the document set contains.",
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string', description: "Template id to detail (e.g. 'doc-ba'). Omit for a summary of every template." },
        },
      },
    },
    {
      name: 'build_documentation',
      description: 'Build a documentation project into the workspace from a built-in template. Runs the SAME scaffolder as the New Project wizard, so it creates the complete document set: Markdown sources with YAML front matter (doc id, version, owner, approver), registers as both .md and .csv from one column contract, project-control files and inputs/ folders. Markdown is the source of truth; Word/XLSX/PNG are generated later by the Documentation Export command. Do NOT hand-write these files — build the skeleton here, then fill it in with edit_file/write_to_file. Refuses an unknown template, a folder outside the workspace, or a non-empty folder without overwrite: true.',
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string', description: "Template id: 'doc-ba', 'doc-writer' or 'doc-tester' (see list_doc_templates)." },
          projectName: { type: 'string', description: 'Project name — becomes the target folder (unless directory is given) and the document-id prefix (<PROJ>-<ROLE>-<TYPE>-001)' },
          directory: { type: 'string', description: 'Target folder relative to the workspace root (defaults to projectName)' },
          version: { type: 'string', description: 'Document version stamped into the front matter (default 0.1.0)' },
          description: { type: 'string', description: 'One-line project description used in the generated registers' },
          options: {
            type: 'object',
            description: 'Template options, same keys as the New Project wizard: governance, docLanguage, docControl, traceability, krisaCompliance, wordExport, xlsxExport, screenshots, diagramTool, captureInputs, includeStakeholders, includeProcess, includeNfr, includeDesign, includeUserDocs, includeRunbooks, includeApiDocs, includeTestCases, includeUat, includeSecurity, includePerformance, defectManagement',
          },
          overwrite: { type: 'boolean', description: 'Allow writing into a folder that already contains files (default false — the tool refuses instead of mixing document sets)' },
        },
        required: ['templateId', 'projectName'],
      },
    },
    {
      name: 'add_service',
      description:
        'Add ONE service to an existing microservices repo (services/ + compose + .env.example + README/docs/CI when they have a block to extend). Append-only: refuses a non-kebab-case or duplicate name, never rewrites an existing file wholesale. Use dryRun to preview the files and the compose block first.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'kebab-case service name, e.g. "orders-api" — must not already exist' },
          kind: {
            type: 'string',
            enum: ['api', 'worker'],
            description: 'api (default) serves HTTP and publishes a port; worker consumes the broker and publishes none',
          },
          description: { type: 'string', description: 'One-line purpose, used for the README row and the service manifest' },
          dryRun: { type: 'boolean', description: 'Preview the files and compose block without writing anything (default false)' },
        },
        required: ['name'],
      },
    },
    {
      name: 'query_workspace',
      description:
        'Run ONE short read-only JavaScript program over the workspace and get back only the value it returns — use it instead of many '
        + 'search_files/read_file round-trips when you need a fan-out (count callers grouped by file, list every TODO in a folder, find the '
        + 'files that mention X and print the matching lines). The program body may use top-level await and must return a JSON value. '
        + 'Read-only API: await grep({ regex, flags?, path?, file_pattern?, limit? }) -> { hits: [{ path, line, text }], count, capped }; '
        + 'await readFile({ path, startLine?, endLine? }) -> { path, text, truncated }; '
        + 'await listFiles({ path?, pattern?, limit? }) -> { files, count, limited }; plus log(...) for a few lines of output. '
        + 'No filesystem, no modules, no network; paths are confined to the workspace; the program is killed after the timeout. '
        + 'Example: const { hits } = await grep({ regex: "TODO", file_pattern: "src/**/*.ts" }); '
        + 'return hits.reduce((m, h) => ({ ...m, [h.path]: (m[h.path] || 0) + 1 }), {});',
      parameters: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: 'JavaScript program body. Top-level await is allowed; end with `return <value>` — only that value comes back.',
          },
          timeout_ms: {
            type: 'number',
            description: 'Optional timeout in milliseconds (default ' + QUERY_WORKSPACE_DEFAULT_TIMEOUT_MS + ')',
          },
        },
        required: ['script'],
      },
    },
  ];
}


export function createToolExecutor(
  services: Services,
  context: vscode.ExtensionContext, // M4: for getActiveOrg (workspaceState)
  hooks?: {
    onDelegate?: (prompt: string, agent?: string) => Promise<string>;
    /** Nested read-only search subagent (roadmap #8). Wired by the host. */
    onSubagent?: (task: string, signal?: AbortSignal) => Promise<string>;
    /** Restrict this executor to a named tool subset — advertised AND enforced. */
    allowedTools?: readonly string[];
    onUpdateState?: (id: number, state: string) => Promise<void>;
    onApprove?: (name: string, args: Record<string, any>) => Promise<boolean>;
    // Merge flow for finished agent runs (wired by ChatViewProvider).
    onCommitWorktree?: (runId: string, message: string, allowFailed?: boolean) => Promise<{ committed: boolean; reason?: string; hash?: string }>;
    onPushWorktree?: (runId: string) => Promise<{ pushed: boolean; branch?: string; reason?: string }>;
    onCreatePullRequest?: (runId: string, title?: string, description?: string) => Promise<{ pullRequestId: number; url: string; mergeStatus?: string }>;
    /** Conflict surfacing: fetch conflicted files (base/our/their) for a run's PR. */
    onResolvePrConflicts?: (runId: string) => Promise<Array<{ path: string; worktreePath: string; base?: string; ours?: string; theirs?: string; truncated?: boolean }>>;
    /**
     * Draft a work item. Three outcomes: created inline, QUEUED for the user's
     * review (draft queue panel), or cancelled by the user (null).
     */
    onCreateWorkItem?: (args: { workItemType: string; title: string; description?: string; acceptanceCriteria?: string; assignedTo?: string; tags?: string; parentWorkItemId?: number }) => Promise<
      | { id: number; url: string; warning?: string; tagsApplied?: string; droppedTags?: string[] }
      | { queued: true; draftId: string }
      | null
    >;
    /**
     * Chat session that owns the to-do list. Read lazily per call so the tool
     * always writes the CURRENT session's list, even after the user switches.
     */
    getSessionId?: () => string | null;
    /** Display name of the current chat session (shown in the To-do view). */
    getSessionName?: () => string | undefined;
  }
): ToolExecutor {
  // M-6 fix: mode lives on `state` (mutated by setMode) — no closure var.
  // `deniedKeys` = per-turn set of consent denials, keyed so a NEW command or
  // tool still prompts: terminal commands by exact command string, other
  // mutating tools by tool name.
  const state = {
    mode: 'inline' as 'inline' | 'plan' | 'act' | 'yolo',
    deniedKeys: new Set<string>(),
    // Set only for narrowed executors (the search subagent's). Enforced in
    // gateTool, so it binds execute() and the auto-run decision alike.
    allowedTools: hooks?.allowedTools,
  };
  // In-turn file read cache: repeated reads of the same file within a single turn
  // are served from memory to eliminate redundant disk I/O and re-reads.
  const turnFileCache = new Map<string, string>();
  const settings = getSettings();
  // query_workspace executes model-written code, so it is opt-out
  // (adoCode.tools.queryWorkspace): dropping it from the catalogue removes the
  // schema, any load_tool_schemas promotion and the executor branch at once.
  const allTools: LlmTool[] = createToolSchemas()
    .filter(t => settings.queryWorkspace || t.name !== QUERY_WORKSPACE_TOOL_NAME);
  // Lazy tool schemas (adoCode.tools.lazySchemas): advertise the core domains
  // in full and everything else by NAME ONLY, then let `load_tool_schemas`
  // promote what the turn actually needs. A narrowed executor starts with its
  // own allowlist promoted, so restricting a subagent still works.
  const schemaGate = settings.lazyToolSchemas
    ? new SchemaGate(CORE_DOMAINS, hooks?.allowedTools ?? [])
    : undefined;
  // M4 fix: don't capture `project` once — resolve the ACTIVE project per
  // execute() so an org switch (Q1) takes effect without recreating the executor.
  const activeProject = () => getActiveOrg(context, settings).project;

  /**
   * Return the tool schemas relevant to the current mode. Plan mode is
   * read-only, so sending ONLY read-only tools saves per-request tokens and
   * reduces the chance of the model attempting a blocked tool. Other modes
   * send the full set.
   *
   * With lazy schemas on, the result is narrowed further to the core domains
   * plus whatever the session has promoted — see tools/schemaGate.ts. The gate
   * only changes what is ADVERTISED; gateTool() still decides what may run.
   */
  const filteredTools = (): LlmTool[] => {
    // A narrowed executor advertises only its own surface; the same list is
    // enforced in gateTool, so this is convenience, not the boundary.
    const scoped = state.allowedTools
      ? allTools.filter(t => state.allowedTools!.includes(t.name))
      : allTools;
    const modeScoped = state.mode === 'plan'
      ? scoped.filter(t => READ_ONLY_TOOLS.has(t.name) || TODO_TOOLS.has(t.name))
      : scoped;
    // A narrowed executor advertises exactly its own allowlist — there is
    // nothing else it could load, so the meta-tool would be noise.
    if (!schemaGate || state.allowedTools) {
      return modeScoped;
    }
    return [...modeScoped.filter(t => schemaGate.isAdvertised(t.name)), LOAD_TOOL_SCHEMAS_TOOL];
  };

  const normalizePath = (p: string) => p.replace(/\\/g, '/').toLowerCase();

  const readFileCached = async (relPath: string): Promise<string> => {
    const key = normalizePath(relPath);
    const cached = turnFileCache.get(key);
    if (cached !== undefined) return cached;
    const uri = resolveWorkspacePath(relPath);
    const doc = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(doc).toString('utf8');
    turnFileCache.set(key, text);
    return text;
  };

  return {
    get tools() { return filteredTools(); },
    // M-6 fix: mode lives on a mutable `state` object — the closure var would
    // leave the exported property stale after setMode. Reads/writes go through
    // `state.mode`.
    get mode() { return state.mode; },
    setMode(m: 'inline' | 'plan' | 'act') { state.mode = m; },
    // New turn → the user can be asked again (a previous turn's denials must
    // not lock this turn out of consent prompts) and in-turn read cache resets.
    beginTurn() {
      state.deniedKeys.clear();
      turnFileCache.clear();
    },
    canAutoExecute(name, args) {
      // Read-only, yolo/auto-approved, allowlisted, or block-without-consent
      // calls run without user interaction → safe to parallelize. Calls that
      // would pop a consent card must stay sequential (one card at a time).
      return gateTool(name, args, state, { onApprove: hooks?.onApprove }).action !== 'prompt';
    },
    async execute(name, args, signal) {
      // ── Q8 mode + consent gate ─────────────────────────────────────
      // Runs FIRST — before any project/ADO resolution — so blocked tools are
      // rejected even without a workspace (and security checks can't crash).
      // Gating logic lives in gateTool() and is shared with canAutoExecute()
      // so the parallel/sequential decision can never disagree with execution.
      const gate = gateTool(name, args, state, { onApprove: hooks?.onApprove });
      if (gate.action === 'block') {
        return JSON.stringify({ error: gate.error });
      }
      if (gate.action === 'prompt') {
        // Gate guarantees onApprove exists for 'prompt', but re-check so a
        // vanished hook degrades to a crisp error instead of a crash (C3).
        const approve = hooks?.onApprove;
        if (!approve) {
          return JSON.stringify({ error: `tool '${name}' requires approval, but no approval hook is wired` });
        }
        const denyKey = name === 'run_terminal_command'
          ? `run_terminal_command:${terminalCommandKey(args)}`
          : name;
        const ok = await approve(name, args);
        if (!ok) {
          state.deniedKeys.add(denyKey);
          return JSON.stringify({ error: `tool '${name}' rejected by user` });
        }
      }
      // M4 fix: resolve the ACTIVE project lazily — only ADO-bound tools need
      // it, and org switches (Q1) take effect per-execute without recreating
      // the executor.
      // Auto-checkpoint before file mutations
      if (['edit_file', 'write_to_file', 'apply_diff', 'delete_file'].includes(name) && args.path) {
        try {
          services.checkpoints.save('__auto__', [args.path]);
        } catch { /* best-effort */ }
      }
      const project = activeProject();
      try {
        switch (name) {
        case LOAD_TOOL_SCHEMAS: {
          if (!schemaGate) {
            return JSON.stringify({ error: 'lazy tool schemas are off (adoCode.tools.lazySchemas = false) — every tool is already advertised in full' });
          }
          const domains = Array.isArray(args.domains) ? args.domains.map(String) : [];
          const tools = Array.isArray(args.tools) ? args.tools.map(String) : [];
          const entries = [...domains, ...tools];
          if (entries.length === 0) {
            return capToolResult(JSON.stringify({
              note: 'pass domains and/or tools to promote their parameter schemas',
              deferred: schemaGate.deferredCatalogue(allTools),
              promoted: schemaGate.loadedNames(),
            }));
          }
          const outcome = schemaGate.load(entries);
          return capToolResult(JSON.stringify({
            loaded: outcome.loaded,
            alreadyLoaded: outcome.alreadyLoaded,
            unknown: outcome.unknown,
            next: outcome.loaded.length > 0
              ? 'these tools are advertised in full from the NEXT request on — call them then'
              : 'nothing new to load',
          }));
        }
        case 'query_workspace': {
          if (!settings.queryWorkspace) {
            return JSON.stringify({ error: 'query_workspace is disabled (adoCode.tools.queryWorkspace = false)' });
          }
          // Read-only script over the workspace (see queryWorkspace.ts). Every
          // file access happens HERE, confined to the workspace root and
          // read-only; the sandbox can only ask.
          const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!workspaceRoot) {
            return JSON.stringify({ error: 'no workspace folder is open' });
          }
          const script = typeof args.script === 'string' ? args.script : '';
          if (!script.trim()) {
            return JSON.stringify({ error: 'script is required' });
          }
          const timeout = Number(args.timeout_ms);
          const result = await runWorkspaceQuery({
            workspaceRoot,
            script,
            timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 60_000) : QUERY_WORKSPACE_DEFAULT_TIMEOUT_MS,
            signal,
          });
          return capToolResult(result.text);
        }
        case 'get_work_items': {
          const items = await services.ado.getWorkItemsAssignedTo(project);
          return JSON.stringify(items.map(i => ({ id: i.id, title: i.fields['System.Title'], state: i.fields['System.State'], type: i.fields['System.WorkItemType'] })));
        }
        case 'get_work_item': {
          // Single (`id`) OR batch (`ids`) — the batch path replaces N
          // repeated calls with one: details via the by-ids endpoint (chunked
          // internally), comments fetched per item in parallel.
          const ids: number[] = [];
          if (Array.isArray(args.ids)) {
            for (const raw of args.ids) {
              const n = Number(raw);
              if (Number.isFinite(n) && n > 0) ids.push(n);
            }
          }
          if (args.id != null && Number.isFinite(Number(args.id))) ids.unshift(Number(args.id));
          const batch = Array.isArray(args.ids);
          if (ids.length === 0) {
            return JSON.stringify({ error: 'get_work_item: provide id or ids' });
          }
          const wanted = ids.slice(0, 20);
          const byId = new Map<number, AdoWorkItem>();
          for (const wi of await services.ado.getWorkItemsByIds(wanted)) {
            byId.set(wi.id, wi);
          }
          const items = await Promise.all(wanted.map(async (id): Promise<Record<string, unknown>> => {
            const detail = byId.get(id);
            if (!detail) return { id, error: `work item ${id} not found` };
            let comments: AdoComment[] = [];
            try {
              comments = await services.ado.getComments(project, id);
            } catch {
              // Comments are a nice-to-have; one failing thread must not sink
              // the whole batch.
            }
            return {
              id: detail.id,
              title: detail.fields['System.Title'],
              state: detail.fields['System.State'],
              description: capToolResult(String(detail.fields['System.Description'] ?? ''), 1500),
              acceptanceCriteria: capToolResult(String(detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? ''), 800),
              tags: detail.fields['System.Tags'],
              thread: (comments ?? []).slice(0, 20).map(c => ({ author: c.createdBy?.displayName ?? '?', text: capToolResult(String(c.text ?? ''), 400) })),
            };
          }));
          // `id` alone → the same single-object shape as before; `ids` → array.
          const payload = batch ? items : items[0];
          return capToolResult(JSON.stringify(payload));
        }
        case 'update_work_item_state':
          // Route through the ChatViewProvider hook so the changelog completion
          // flow (Task 11) fires on Done/Closed. Fallback: direct ADO PATCH.
          if (hooks?.onUpdateState) {
            await hooks.onUpdateState(args.id, args.state);
          } else {
            await services.ado.updateWorkItem(project, args.id, [
              { op: 'add', path: '/fields/System.State', value: args.state },
            ]);
          }
          return JSON.stringify({ ok: true, id: args.id, state: args.state });
        case 'add_comment': {
          const commentText = String(args.text ?? '');
          // Agents like to "record" a freshly written item by posting its body
          // again as a discussion comment — that just duplicates the item. Read
          // the item back and drop the echo (best effort: an unreadable item
          // still gets its comment).
          const readDetail = (services.ado as any)?.getWorkItemDetail;
          if (typeof readDetail === 'function') {
            try {
              const detail = await readDetail.call(services.ado, project, args.id);
              const fields = (detail?.fields ?? {}) as Record<string, unknown>;
              const str = (key: string) => (typeof fields[key] === 'string' ? fields[key] as string : undefined);
              const echo = isWorkItemEchoComment(commentText, {
                description: str('System.Description'),
                acceptanceCriteria: str('Microsoft.VSTS.Common.AcceptanceCriteria'),
              });
              if (echo) {
                return JSON.stringify({
                  ok: true,
                  skipped: true,
                  reason: 'comment duplicates the work item body (description/acceptance criteria) — nothing was posted',
                });
              }
            } catch { /* best effort: post the comment as before */ }
          }
          const c = await services.ado.addComment(project, args.id, commentText);
          return JSON.stringify({ ok: true, commentId: c.id });
        }
        case 'create_work_item': {
          // A description that carries its own "Acceptance Criteria" section is
          // split so the AC text lands in the AC field — never twice.
          const createdContent = splitAcceptanceCriteria(args.description, args.acceptanceCriteria);
          const acMoved = createdContent.description !== String(args.description ?? '').trim()
            || createdContent.acceptanceCriteria !== String(args.acceptanceCriteria ?? '').trim();
          // Route through the editor-tab preview + confirmation hook so the
          // user can review/edit details before the work item is created in ADO.
          if (hooks?.onCreateWorkItem) {
            const result = await hooks.onCreateWorkItem({
              workItemType: args.workItemType,
              title: args.title,
              description: createdContent.description,
              acceptanceCriteria: createdContent.acceptanceCriteria || undefined,
              assignedTo: args.assignedTo,
              tags: args.tags,
              parentWorkItemId: args.parentWorkItemId ? Number(args.parentWorkItemId) : undefined,
            });
            if (!result) {
              return JSON.stringify({ cancelled: true, message: 'Work item creation cancelled by user' });
            }
            if ('queued' in result) {
              // The row is NOT created yet: the user accepts or rejects it in the
              // draft queue panel, in any order. Saying so explicitly keeps the
              // model from "helpfully" calling create_work_item again.
              return JSON.stringify({
                ok: true,
                queued: true,
                draftId: result.draftId,
                status: 'pending user review',
                message: 'Drafted and added to the work item review queue. The user accepts or rejects it (possibly later, possibly in bulk) — do NOT call create_work_item again for this item, and do not report an ADO id yet.',
                acceptanceCriteriaField: createdContent.acceptanceCriteria ? 'filled' : 'empty',
                acceptanceCriteriaMovedOutOfDescription: acMoved,
              });
            }
            return JSON.stringify({
              ok: true,
              id: result.id,
              url: result.url,
              // Confirm what landed where: the model otherwise tends to post the body
              // again as a comment because it assumes the fields were lost.
              acceptanceCriteriaField: createdContent.acceptanceCriteria ? 'filled' : 'empty',
              acceptanceCriteriaMovedOutOfDescription: acMoved,
              // A tag downgrade (no "Create tag definition" permission) is not a
              // failure — surface it so the model can mention the skipped tags.
              ...(result.warning ? { tagsWarning: result.warning, tagsApplied: result.tagsApplied, droppedTags: result.droppedTags } : {}),
            });
          }
          // Fallback: direct creation if no hook is wired (e.g. headless).
          const result = await services.ado.createWorkItem(project, args.workItemType, {
            title: args.title,
            description: createdContent.description,
            acceptanceCriteria: createdContent.acceptanceCriteria || undefined,
            assignedTo: args.assignedTo,
            tags: args.tags,
          }, args.parentWorkItemId ? Number(args.parentWorkItemId) : undefined);
          return JSON.stringify({
            ok: true,
            id: result.id,
            url: result.url,
            // Confirm what landed where: the model otherwise tends to post the body
            // again as a comment because it assumes the fields were lost.
            acceptanceCriteriaField: createdContent.acceptanceCriteria ? 'filled' : 'empty',
            acceptanceCriteriaMovedOutOfDescription: acMoved,
            ...(result.warning ? { tagsWarning: result.warning, tagsApplied: result.tagsApplied, droppedTags: result.droppedTags } : {}),
          });
        }
        case 'delegate_to_agent':
          return hooks?.onDelegate
            ? await hooks.onDelegate(args.prompt, args.agent)
            : JSON.stringify({ error: 'agent delegation not wired' });
        case 'commit_worktree':
          return hooks?.onCommitWorktree
            ? JSON.stringify(await hooks.onCommitWorktree(String(args.runId ?? ''), String(args.message ?? ''), Boolean(args.allowFailed)))
            : JSON.stringify({ error: 'worktree commit not wired' });
        case 'push_worktree':
          return hooks?.onPushWorktree
            ? JSON.stringify(await hooks.onPushWorktree(String(args.runId ?? '')))
            : JSON.stringify({ error: 'worktree push not wired' });
        case 'create_pull_request':
          return hooks?.onCreatePullRequest
            ? JSON.stringify(await hooks.onCreatePullRequest(String(args.runId ?? ''), args.title ? String(args.title) : undefined, args.description ? String(args.description) : undefined))
            : JSON.stringify({ error: 'pull request creation not wired' });
        case 'resolve_pr_conflicts':
          return hooks?.onResolvePrConflicts
            ? JSON.stringify(await hooks.onResolvePrConflicts(String(args.runId ?? '')))
            : JSON.stringify({ error: 'conflict resolution not wired' });
        // ── Q3 code tools (implemented via VS Code APIs) ─────────────
        case 'read_file': {
          // Batch read support (up to 10 files) via `paths`
          if (Array.isArray(args.paths) && args.paths.length > 0) {
            const pathsToRead = (args.paths as unknown[])
              .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
              .slice(0, MAX_BATCH_READ_FILES);
            if (pathsToRead.length === 0) {
              return JSON.stringify({ error: 'read_file: paths array contained no valid string paths' });
            }
            const sections: string[] = [];
            for (const filePath of pathsToRead) {
              try {
                const text = await readFileCached(filePath);
                const lines = text.split('\n');
                let body: string;
                if (lines.length > MAX_READ_FILE_LINES) {
                  body = lines.slice(0, MAX_READ_FILE_LINES).join('\n')
                    + `\n\n…[truncated: showing first ${MAX_READ_FILE_LINES} of ${lines.length} lines; read with startLine/endLine for specific range]`;
                } else {
                  body = text;
                }
                sections.push(`=== ${filePath} (${lines.length} lines) ===\n${body}`);
              } catch (err) {
                sections.push(`=== ${filePath} ===\nError reading file: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            return capToolResult(sections.join('\n\n'));
          }

          if (!args.path || typeof args.path !== 'string') {
            return JSON.stringify({ error: 'read_file: provide path or paths' });
          }

          const text = await readFileCached(args.path);
          const lines = text.split('\n');
          // Token optimization: reading a WHOLE file unbounded returns
          // thousands of tokens that persist across every loop iteration.
          // Files <= 400 lines are returned in full without truncation.
          // Files > 400 lines without a range return the first 400 lines with a truncation note.
          const hasStart = args.startLine != null;
          const hasEnd = args.endLine != null;
          const start = hasStart ? Math.max(0, (args.startLine - 1)) : 0;
          let end = hasEnd ? args.endLine : lines.length;
          let note = '';
          if (!hasStart && !hasEnd && lines.length > MAX_READ_FILE_LINES) {
            end = MAX_READ_FILE_LINES;
            note = `\n\n…[read_file truncated: showing first ${end} of ${lines.length} lines; pass startLine/endLine to read a specific range]`;
          }
          return capToolResult(lines.slice(start, end).join('\n') + note);
        }
        case 'search_files': {
          // pi-parity grep with per-line truncation: locate code by regex
          // without dumping whole files into context.
          const query = String(args.regex ?? '');
          if (!query) {
            return JSON.stringify({ error: 'search_files: missing required parameter: regex' });
          }
          const explicitFlags = typeof args.flags === 'string' ? args.flags : undefined;
          const parsed = parseSearchRegex(query, explicitFlags);
          if ('error' in parsed) {
            return JSON.stringify({ error: parsed.error });
          }
          const re = parsed.re;
          const limit = typeof args.limit === 'number'
            ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_SEARCH_RESULTS)
            : DEFAULT_SEARCH_RESULTS;
          // One include glob: file_pattern wins; else path (confinement-checked)
          // is narrowed to a file or directory glob; else the whole workspace.
          const filePattern = args.file_pattern ? String(args.file_pattern) : undefined;
          const searchPath = args.path ? String(args.path) : undefined;
          let include: string;
          if (filePattern) {
            // '*.ts' in findFiles globs means root-only; treat bare patterns as
            // recursive (pi/ripgrep semantics) unless they already carry a path.
            include = filePattern.includes('/') || filePattern.includes('**')
              ? filePattern
              : `**/${filePattern}`;
          } else if (searchPath) {
            const uri = resolveWorkspacePath(searchPath); // C4: path confinement
            include = vscode.workspace.asRelativePath(uri).replace(/\\/g, '/');
            const lastSegment = include.split('/').pop() ?? '';
            // No extension in the last segment → treat as a directory prefix.
            if (!lastSegment.includes('.')) include += '/**';
          } else {
            include = '**/*';
          }

          const uris = await vscode.workspace.findFiles(include, SEARCH_EXCLUDE_GLOB, MAX_SEARCH_FILES);
          const matches = await collectGrepMatches(
            uris,
            re,
            limit,
            (uri) => vscode.workspace.asRelativePath(uri),
          );

          if (matches.length === 0) {
            return 'No matches found';
          }
          const body = matches
            .map((m) => `${m.path}:${m.line}  ${m.text}`)
            .join('\n');
          const header = `${matches.length} match(es) for /${query}/`;
          return capToolResult(`${header}\n${body}`);
        }
        case 'get_selection': {
          const editor = vscode.window.activeTextEditor;
          return editor ? editor.document.getText(editor.selection) : '';
        }
        case 'explore_codebase': {
          const subagent = hooks?.onSubagent;
          // Nested read-only loop. Wired through a hook so this module never
          // imports the loop that runs it (that loop imports this module).
          if (!subagent) {
            return JSON.stringify({ error: 'no search subagent is wired in this host' });
          }
          const task = typeof args.task === 'string' ? args.task.trim() : '';
          if (!task) {
            return JSON.stringify({ error: 'explore_codebase requires a non-empty task' });
          }
          // The child caps its own report; do not cap it twice here.
          return await subagent(task, signal);
        }
        case 'list_workspace': {
          // C4/M18: exclude .git, node_modules, dist, and common secret dirs
          const files = await vscode.workspace.findFiles(args.glob ?? '**/*', '**/{node_modules,.git,dist,.vscode}/**', 500);
          if (args.details) {
            const detailed = await Promise.all(files.slice(0, 150).map(async f => {
              try {
                const stat = await vscode.workspace.fs.stat(f);
                return { path: vscode.workspace.asRelativePath(f), bytes: stat.size };
              } catch {
                return { path: vscode.workspace.asRelativePath(f), bytes: -1 };
              }
            }));
            return capToolResult(JSON.stringify(detailed), 4000);
          }
          return capToolResult(JSON.stringify(files.map(f => vscode.workspace.asRelativePath(f))), 2000);
        }
        case 'write_to_file': {
          const uri = resolveWorkspacePath(args.path); // C4: path confinement
          const content = Buffer.from(args.content, 'utf8');
          await vscode.workspace.fs.writeFile(uri, content);
          turnFileCache.delete(normalizePath(args.path));
          return JSON.stringify({ ok: true, path: args.path, bytes: content.length });
        }
        case 'apply_diff':
        case 'edit_file': {
          const uri = resolveWorkspacePath(args.path); // C4: path confinement
          // pi-parity: mutations to the SAME file must serialize while
          // mutations to DIFFERENT files still run in parallel (batches).
          return withFileMutationQueue(uri.fsPath, async () => {
            const doc = await vscode.workspace.fs.readFile(uri);
            const text = Buffer.from(doc).toString('utf8');
            let updated: string;
            if (name === 'edit_file') {
              // pi-parity: `edits` batches several disjoint changes into ONE
              // call (fewer round-trips + fewer tokens). C5: each replacement
              // must actually match — no silent no-op, fail loudly on the
              // first miss so a partial application never succeeds.
              const edits = Array.isArray(args.edits) && args.edits.length > 0
                ? (args.edits as Array<{ oldText?: string; newText?: string }>)
                : [{ oldText: args.oldText, newText: args.newText }];
              try {
                updated = applyOrderedEdits(text, edits);
              } catch (err) {
                return JSON.stringify({ error: `edit_file: ${err instanceof Error ? err.message : String(err)} (in ${args.path})` });
              }
            } else {
              updated = applyUnifiedDiff(text, args.diff);
            }
            await vscode.workspace.fs.writeFile(uri, Buffer.from(updated, 'utf8'));
            turnFileCache.delete(normalizePath(args.path));
            return JSON.stringify({ ok: true, path: args.path });
          });
        }
        case 'delete_file': {
          if (!args.path || typeof args.path !== 'string') {
            return JSON.stringify({ error: 'delete_file: path is required' });
          }
          const uri = resolveWorkspacePath(args.path);
          await vscode.workspace.fs.delete(uri, { recursive: Boolean(args.recursive), useTrash: false });
          turnFileCache.delete(normalizePath(args.path));
          return JSON.stringify({ ok: true, path: args.path });
        }
        case 'restore_checkpoint': {
          const restored = services.checkpoints.restore(args.checkpointId, args.taskId);
          turnFileCache.clear();
          return JSON.stringify({ ok: true, restored });
        }
        case 'run_terminal_command': {
          // C3 fix: execFile with arg array and NO shell — `sh -c` would give
          // full shell semantics and nullify the allowlist. Tokenize the
          // command and reject unquoted shell operators (quoted literals e.g.
          // in commit messages are permitted).
          // Batch (`commands` array) runs each command in order — same
          // checks, one call, concatenated outputs.
          const commands = terminalCommandList(args);
          if (commands.length === 0) {
            return JSON.stringify({ error: 'run_terminal_command: empty command' });
          }
          for (const cmd of commands) {
            if (hasUnquotedShellOperators(cmd)) {
              return JSON.stringify({ error: `run_terminal_command: shell operators not allowed: ${cmd}` });
            }
          }
          const outputs: string[] = [];
          for (const cmd of commands) {
            const argv = tokenizeCommandLine(cmd);
            if (!argv[0]) {
              return JSON.stringify({ error: 'run_terminal_command: no command to run' });
            }
            const isWinBuiltin = process.platform === 'win32' && WIN_CMD_BUILTINS.has(argv[0].toLowerCase());
            let file: string;
            let fileArgs: string[];
            const spawnOpts: { cwd?: string; timeout?: number; windowsVerbatimArguments?: boolean } = {
              cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
              timeout: 120000,
            };
            if (isWinBuiltin) {
              file = process.env.ComSpec || 'cmd.exe';
              const inner = argv.length > 1
                ? `${argv[0]} ${argv.slice(1).map(a => `"${a.replace(/"/g, '""')}"`).join(' ')}`
                : argv[0];
              fileArgs = ['/d', '/s', '/c', `"${inner}"`];
              spawnOpts.windowsVerbatimArguments = true;
            } else {
              file = argv[0];
              fileArgs = argv.slice(1);
            }
            const result = await new Promise<string>((resolve) => {
              const child = execFile(file, fileArgs, spawnOpts, (err: any, stdout: any, stderr: any) => {
                resolve(stdout || stderr || (err?.message ?? ''));
              });
              // Interrupt-on-message: a new user message cancels the in-flight
              // command instead of blocking the turn until it completes (or the
              // 2-minute timeout expires). The promise settles once - whichever
              // of the callback / abort fires first wins.
              if (signal) {
                const onAbort = () => {
                  try { child.kill(); } catch { /* best-effort kill */ }
                  resolve(interruptedToolResult());
                };
                if (signal.aborted) {
                  onAbort();
                } else {
                  signal.addEventListener('abort', onAbort, { once: true });
                  child.once('close', () => signal.removeEventListener('abort', onAbort));
                }
              }
            });
            outputs.push(result);
            // A cancelled command stops the rest of the batch.
            if (shouldInterruptTool(signal)) break;
          }
          const joined = commands.length > 1
            ? outputs.map((o, i) => `$ ${commands[i]}\n${o}`).join('\n\n')
            : (outputs[0] ?? '');
          return capToolResult(joined.slice(0, 8000));
        }
        case 'set_memory': {
          const content = String(args.content ?? '');
          const entryCheck = validateMemoryEntry(content, readMemoryBudget());
          if (!entryCheck.ok) {
            return JSON.stringify({ error: entryCheck.error });
          }
          services.memory.set(args.key, args.category, content);
          return JSON.stringify({ ok: true, key: args.key, category: args.category });
        }
        case 'delete_memory': {
          const memoryKey = String(args.key ?? '').trim();
          if (!memoryKey) {
            return JSON.stringify({ error: 'delete_memory requires a key' });
          }
          const scope = args.scope === 'user' ? 'user' : 'workspace';
          const deleted = scope === 'user'
            ? services.memory.delete(memoryKey)
            : services.workspaceMemory.delete(memoryKey);
          return JSON.stringify({ ok: true, key: memoryKey, scope, deleted });
        }
        case 'execute_skill': {
          // Pure loader: returns the skill's prompt/knowledge combined with the
          // model's input so the model can follow it (see SkillManager.executeSkill).
          const result = await services.skills.executeSkill({
            skillId: String(args.skillId ?? ''),
            input: String(args.input ?? ''),
          });
          return result.success
            ? capSkillContent(String(result.output ?? ''), { maxChars: readSkillBudget() }).content
            : JSON.stringify({ error: result.error ?? 'skill execution failed' });
        }
        case 'read_workspace_memory': {
          const val = services.workspaceMemory.read(args.key);
          if (val === null) {
            return JSON.stringify({ error: `key '${args.key}' not found in workspace memory` });
          }
          return JSON.stringify({ key: args.key, value: val });
        }
        case 'write_workspace_memory': {
          const value = String(args.value ?? '');
          const entryCheck = validateMemoryEntry(value, readMemoryBudget());
          if (!entryCheck.ok) {
            return JSON.stringify({ error: entryCheck.error });
          }
          services.workspaceMemory.write(args.key, value);
          return JSON.stringify({ ok: true, key: args.key });
        }
        case 'list_workspace_memory': {
          const keys = services.workspaceMemory.list();
          return JSON.stringify(keys);
        }
        // ── Session goal + to-do list ─────────────────────────────────
        case 'set_goal': {
          const goalSession = hooks?.getSessionId?.() ?? null;
          if (!goalSession) {
            return JSON.stringify({ error: 'no active chat session — the goal is scoped to a session' });
          }
          const goalWrite = services.todos.applyGoal(
            goalSession,
            args.goal,
            'ai',
            hooks?.getSessionName?.()
          );
          const updated = goalWrite.list;
          if (!updated?.goal) {
            logger.info('Todos: session goal cleared');
            return JSON.stringify({ ok: true, goal: null, cleared: true });
          }
          logger.info(`Todos: session goal set (${updated.goal.text})`);
          if (!goalWrite.superseded) {
            return JSON.stringify({ ok: true, goal: updated.goal.text });
          }
          // A NEW objective archived the previous goal AND its steps: say so, so
          // the model does not assume its old checklist is still in the view.
          logger.info(
            `Todos: goal superseded (${goalWrite.reason}) - ${goalWrite.archivedItems} step(s) archived`
          );
          return JSON.stringify({
            ok: true,
            goal: updated.goal.text,
            superseded: {
              reason: goalWrite.reason,
              archivedItems: goalWrite.archivedItems,
              openItems: goalWrite.archivedPending,
            },
            todoList: 'cleared - plan this objective with update_todo_list',
          });
        }
        case 'update_todo_list': {
          const todoSession = hooks?.getSessionId?.() ?? null;
          // The ledger is per chat session; without one there is nowhere to
          // write, and silently using a global list would leak tasks between
          // unrelated chats.
          if (!todoSession) {
            return JSON.stringify({ error: 'no active chat session — the to-do list is scoped to a session' });
          }
          if (!Array.isArray(args.todos)) {
            return JSON.stringify({ error: "parameter 'todos' must be an array of { content, status } objects" });
          }
          const mode = args.mode === 'replace' ? 'replace' : 'merge';
          const write = services.todos.applyItems(todoSession, args.todos, hooks?.getSessionName?.(), mode);
          const list = write.list;
          const done = list.items.filter(i => i.status === 'completed').length;
          const running = list.items.filter(i => i.status === 'in_progress').length;
          logger.info(`Todos: session list updated (${done}/${list.items.length} completed, ${running} in progress)`);
          return JSON.stringify({
            ok: true,
            // The goal rides along so the model re-anchors on the objective on
            // every list rewrite instead of drifting into busywork.
            goal: list.goal?.text ?? null,
            mode,
            items: list.items.length,
            ...(write.truncated > 0 ? { truncated: write.truncated } : {}),
            completed: done,
            inProgress: running,
            remaining: list.items.length - done,
            checklist: renderTodoChecklist(list),
          });
        }
        case 'read_todo_list': {
          const readSession = hooks?.getSessionId?.() ?? null;
          if (!readSession) {
            return JSON.stringify({ error: 'no active chat session — the to-do list is scoped to a session' });
          }
          const list = services.todos.read(readSession);
          if (!list || (list.items.length === 0 && !list.goal)) {
            return JSON.stringify({ goal: null, items: [], checklist: '(the to-do list is empty)' });
          }
          const done = list.items.filter(i => i.status === 'completed').length;
          return JSON.stringify({
            goal: list.goal?.text ?? null,
            items: list.items.map(i => ({ content: i.content, status: i.status })),
            completed: done,
            remaining: list.items.length - done,
            checklist: renderTodoChecklist(list),
          });
        }
        case 'add_service': {
          const root = vscode.workspace.workspaceFolders?.[0];
          if (!root) {
            return JSON.stringify({ error: 'no workspace folder is open — /new-service needs an existing repo to grow' });
          }
          return capToolResult(
            JSON.stringify(
              services.projectCreation.addService({
                workspaceRoot: root.uri.fsPath,
                name: args.name,
                kind: args.kind,
                description: args.description,
                dryRun: args.dryRun === true,
              })
            )
          );
        }
        case 'list_doc_templates': {
          return JSON.stringify(describeDocTemplates(args.templateId));
        }
        case 'build_documentation': {
          const root = vscode.workspace.workspaceFolders?.[0];
          if (!root) {
            return JSON.stringify({ error: 'no workspace folder is open — a documentation project needs somewhere to live' });
          }
          return capToolResult(
            JSON.stringify(
              buildDocumentationProject({
                workspaceRoot: root.uri.fsPath,
                templateId: args.templateId,
                projectName: args.projectName,
                directory: args.directory,
                version: args.version,
                description: args.description,
                options: args.options,
                overwrite: args.overwrite === true,
              })
            )
          );
        }
        default:
          // MCP tools use the mcp__<server>__<tool> prefix convention
          if (name.startsWith('mcp__')) {
            return await services.mcp.callTool(name, args);
          }
          return JSON.stringify({ error: `unknown tool: ${name}` });
        }
      } catch (err) {
        // Agentic-loop safety: tool errors must come back as JSON text, not
        // unhandled rejections (a throw would kill the whole loop).
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}

/** C4: resolve a workspace-relative path and refuse anything escaping the root. */
function resolveWorkspacePath(relativePath: string): vscode.Uri {
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) throw new Error('no workspace folder open');
  // M-8 fix: Uri.joinPath NORMALIZES `../` segments instead of leaving them
  // for the check — resolve the fsPath explicitly so escapes are detectable.
  const rootFs = path.resolve(root.uri.fsPath);
  const targetFs = path.resolve(path.join(rootFs, relativePath));
  const sep = path.sep;
  if (!(targetFs === rootFs || targetFs.startsWith(rootFs + sep))) {
    throw new Error(`path escapes workspace: ${relativePath}`);
  }
  return vscode.Uri.file(targetFs);
}

/** C5: minimal unified-diff application — hunk-line-aware, verified against source. */
function applyUnifiedDiff(source: string, diff: string): string {
  // Real production implementations should use the `diff` npm package; this
  // inline version handles the common case (single hunk with line numbers)
  // and FAILS LOUDLY instead of corrupting:
  const lines = source.split('\n');
  const hunks = diff.split(/(?=^@@)/m).filter(h => h.startsWith('@@'));
  if (hunks.length === 0) throw new Error('apply_diff: no hunks in diff');
  const result = [...lines];
  let offset = 0; // H-7: cumulative line shift from previously applied hunks
  for (const hunk of hunks) {
    const header = hunk.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!header) throw new Error('apply_diff: malformed hunk header');
    const body = hunk.split('\n').slice(1);
    const removed: string[] = [];
    const added: string[] = [];
    for (const line of body) {
      if (line.startsWith('-')) removed.push(line.slice(1));
      else if (line.startsWith('+')) { added.push(line.slice(1)); }
      else if (line.startsWith(' ')) { removed.push(line.slice(1)); added.push(line.slice(1)); }
      else if (line.trim() === '') continue; // trailing blank
    }
    // H-7 fix: verify removed lines against the OLD-file position, and track a
    // running offset so MULTIPLE hunks apply cumulatively (each hunk's `-`
    // line numbers refer to the ORIGINAL file; result is mutated as we go).
    const oldStart = parseInt(header[1], 10) - 1;
    const applied = oldStart + offset;
    for (let i = 0; i < removed.length; i++) {
      if (result[applied + i] !== removed[i]) {
        throw new Error(`apply_diff: context mismatch at line ${applied + i + 1}`);
      }
    }
    result.splice(applied, removed.length, ...added);
    offset += added.length - removed.length;
  }
  return result.join('\n');
}
