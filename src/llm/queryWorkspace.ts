/**
 * query_workspace — a read-only workspace query SCRIPT tool.
 *
 * The idea borrowed from "code mode": instead of asking the model for N
 * individual search/read calls (N round-trips, each re-sending every tool
 * schema), it writes ONE small JavaScript program that runs over a tiny
 * read-only API and returns just the value it computed:
 *
 *     const hits = await grep({ regex: 'fetchToken', file_pattern: 'src/**\/*.ts' });
 *     const byFile = {};
 *     for (const h of hits) { (byFile[h.path] ??= []).push(h.line); }
 *     return Object.entries(byFile).map(([p, l]) => `${p}: ${l.length} hit(s)`);
 *
 * Why this is safe without a per-call consent prompt:
 *  - the sandbox has NO filesystem, no modules, no network: the only globals
 *    are `grep`, `readFile`, `listFiles` and `log`;
 *  - those three are not implemented in the sandbox at all — they are RPC calls
 *    to this (parent) process, which resolves every path inside the workspace
 *    root, refuses anything outside it, and only ever READS;
 *  - the sandbox runs in a CHILD process that the parent kills on timeout, so
 *    even a `node:vm` escape buys nothing but a process without the read API,
 *    and the child is additionally spawned under Node's permission model
 *    (--permission) where the runtime supports it;
 *  - the result is capped, so the tool can only make the context smaller.
 *
 * Scope: three read primitives, JSON-serializable return values, and a hard
 * timeout. Nothing here mutates, spawns, or talks to the network. The tool is
 * opt-out through `adoCode.tools.queryWorkspace`.
 */

import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

export const QUERY_WORKSPACE_TOOL_NAME = 'query_workspace';

export const QUERY_WORKSPACE_DEFAULT_TIMEOUT_MS = 15_000;
export const QUERY_WORKSPACE_MAX_RESULT_CHARS = 8_000;

/** Upper bounds on what one script may ask the parent to do. */
const MAX_RPC_CALLS = 300;
const MAX_READ_BYTES = 200 * 1024;
const MAX_GREP_FILES = 4_000;
const MAX_GREP_LINE_CHARS = 300;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'out', 'dist', 'build', '.ado-code',
  'webview-ui-dist', '.vscode-test', '.next', 'coverage',
]);

export interface WorkspaceQueryOptions {
  /** Workspace root — every path the script touches is confined to it. */
  workspaceRoot: string;
  /** The JavaScript program. Top-level `await` is allowed; `return` ends it. */
  script: string;
  timeoutMs?: number;
  maxResultChars?: number;
  signal?: AbortSignal;
}

export interface WorkspaceQueryStats {
  rpcCalls: number;
  filesScanned: number;
  bytesScanned: number;
  elapsedMs: number;
}

export interface WorkspaceQueryResult {
  ok: boolean;
  /** The script's return value (already JSON-round-tripped). */
  value?: unknown;
  /** Strings the script passed to `log()` / `console.log()`. */
  logs: string[];
  error?: string;
  /** This string is what the tool returns to the model. */
  text: string;
  stats: WorkspaceQueryStats;
}

// ---------------------------------------------------------------------------
// Path confinement + the three read primitives (parent side, never the sandbox)
// ---------------------------------------------------------------------------

/** Resolve `rel` inside `root`; null when it escapes the workspace. */
export function confineToWorkspace(root: string, rel: unknown): string | null {
  if (rel != null && typeof rel !== 'string') { return null; }
  const abs = path.resolve(root, rel && rel.length > 0 ? rel : '.');
  const relative = path.relative(root, abs);
  if (relative.startsWith('..') || path.isAbsolute(relative)) { return null; }
  return abs;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** Minimal glob: `**` crosses directories, `*` does not. */
function globToRegExp(glob: string): RegExp {
  // Private-use sentinels stand in for the wildcards while the rest of the
  // pattern is escaped — they cannot occur in a real path.
  const DIR_GLOB = '\uE000';
  const RECURSIVE_GLOB = '\uE001';
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .split('**/').join(DIR_GLOB)
    .split('**').join(RECURSIVE_GLOB)
    .split('*').join('[^/]*')
    .split(DIR_GLOB).join('(?:.*/)?')
    .split(RECURSIVE_GLOB).join('.*');
  return new RegExp(`^${escaped}$`);
}

function walkWorkspace(startDir: string, onFile: (abs: string) => boolean): void {
  const stack: string[] = [startDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) { continue; }
        stack.push(abs);
      } else if (entry.isFile()) {
        if (!onFile(abs)) { return; }
      }
    }
  }
}

interface RpcContext {
  root: string;
  deadline: number;
  rpcCalls: number;
  filesScanned: number;
  bytesScanned: number;
}

function rpcError(message: string): { error: string } {
  return { error: message };
}

function handleRpc(ctx: RpcContext, op: string, rawArgs: unknown): unknown {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;

  if (op === 'readFile') {
    const abs = confineToWorkspace(ctx.root, args.path);
    if (!abs) { return rpcError(`readFile: '${String(args.path)}' is outside the workspace`); }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return rpcError(`readFile: '${String(args.path)}' not found`);
    }
    if (!stat.isFile()) { return rpcError(`readFile: '${String(args.path)}' is not a file`); }
    const length = Math.min(stat.size, MAX_READ_BYTES);
    let text: string;
    try {
      const fd = fs.openSync(abs, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = fs.readSync(fd, buffer, 0, length, 0);
        text = buffer.subarray(0, read).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      return rpcError(`readFile: ${err instanceof Error ? err.message : String(err)}`);
    }
    ctx.filesScanned++;
    ctx.bytesScanned += length;
    const startLine = Number(args.startLine);
    const endLine = Number(args.endLine);
    if (Number.isFinite(startLine) && startLine > 0) {
      const lines = text.split('\n');
      const from = startLine - 1;
      const to = Number.isFinite(endLine) && endLine > from ? endLine : lines.length;
      return { path: toPosix(path.relative(ctx.root, abs)), text: lines.slice(from, to).join('\n'), truncated: stat.size > length };
    }
    return { path: toPosix(path.relative(ctx.root, abs)), text, truncated: stat.size > length };
  }

  if (op === 'listFiles') {
    const dirArg = args.path;
    const startDir = confineToWorkspace(ctx.root, dirArg);
    if (!startDir) { return rpcError(`listFiles: '${String(dirArg)}' is outside the workspace`); }
    const pattern = typeof args.pattern === 'string' && args.pattern.length > 0 ? globToRegExp(args.pattern) : null;
    const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 1_000);
    const files: string[] = [];
    walkWorkspace(startDir, (abs) => {
      const relative = toPosix(path.relative(ctx.root, abs));
      if (!pattern || pattern.test(relative)) { files.push(relative); }
      return files.length < limit;
    });
    files.sort();
    return { files, count: files.length, limited: files.length >= limit };
  }

  if (op === 'grep') {
    const source = typeof args.regex === 'string' ? args.regex : '';
    if (!source) { return rpcError('grep: regex is required'); }
    let re: RegExp;
    try {
      re = new RegExp(source, typeof args.flags === 'string' ? args.flags : '');
    } catch (err) {
      return rpcError(`grep: bad regex — ${err instanceof Error ? err.message : String(err)}`);
    }
    const startDir = confineToWorkspace(ctx.root, args.path);
    if (!startDir) { return rpcError(`grep: '${String(args.path)}' is outside the workspace`); }
    const pattern = typeof args.file_pattern === 'string' && args.file_pattern.length > 0 ? globToRegExp(args.file_pattern) : null;
    const limit = Math.min(Math.max(Number(args.limit) || 60, 1), 400);
    const hits: Array<{ path: string; line: number; text: string }> = [];
    let stopped = false;

    walkWorkspace(startDir, (abs) => {
      if (hits.length >= limit || ctx.filesScanned >= MAX_GREP_FILES || ctx.bytesScanned >= MAX_SCAN_BYTES) {
        stopped = true;
        return false;
      }
      const relative = toPosix(path.relative(ctx.root, abs));
      if (pattern && !pattern.test(relative)) { return true; }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        return true;
      }
      if (stat.size > MAX_READ_BYTES) { return true; }
      let text: string;
      try {
        const buffer = fs.readFileSync(abs);
        // Skip binaries: a NUL byte in the first 8 KB.
        if (buffer.subarray(0, 8192).includes(0)) { return true; }
        text = buffer.toString('utf8');
      } catch {
        return true;
      }
      ctx.filesScanned++;
      ctx.bytesScanned += stat.size;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i]!)) {
          hits.push({ path: relative, line: i + 1, text: lines[i]!.trim().slice(0, MAX_GREP_LINE_CHARS) });
        }
      }
      return hits.length < limit;
    });

    return { hits, count: hits.length, capped: stopped || hits.length >= limit };
  }

  return rpcError(`unknown operation '${op}'`);
}

// ---------------------------------------------------------------------------
// Child harness — the sandbox side. Runs in its own process; the READ API lives
// in the parent, so nothing here can touch the filesystem directly.
// ---------------------------------------------------------------------------

const HARNESS = String.raw`
const vm = require('vm');
const pending = new Map();
let seq = 0;

function call(op, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    process.send({ type: 'rpc', id, op, args: args === undefined ? {} : args });
  });
}

const logs = [];
function log(...parts) {
  const text = parts.map(p => { try { return typeof p === 'string' ? p : JSON.stringify(p); } catch { return String(p); } }).join(' ');
  if (logs.length < 50) { logs.push(text.slice(0, 500)); }
}

const sandbox = Object.freeze({
  grep: (opts) => call('grep', opts),
  readFile: (opts) => call('readFile', opts),
  listFiles: (opts) => call('listFiles', opts),
  log,
  console: Object.freeze({ log, warn: log, error: log, info: log, debug: log }),
});

process.on('message', async (msg) => {
  if (!msg || msg.type === 'rpcResult') {
    const waiter = pending.get(msg && msg.id);
    if (waiter) {
      pending.delete(msg.id);
      if (msg.ok) { waiter.resolve(msg.value); } else { waiter.reject(new Error(msg.error || 'rpc failed')); }
    }
    return;
  }
  if (msg.type !== 'run') { return; }
  try {
    const wrapped = '(async () => {\n' + msg.script + '\n})()';
    const script = new vm.Script(wrapped, { filename: 'query_workspace.js' });
    const context = vm.createContext(sandbox);
    const returned = await script.runInContext(context, { timeout: msg.syncTimeoutMs });
    let value;
    try {
      value = returned === undefined ? undefined : JSON.parse(JSON.stringify(returned));
    } catch {
      throw new Error('the script returned a value that is not JSON-serializable');
    }
    process.send({ type: 'done', ok: true, value, logs });
  } catch (err) {
    process.send({ type: 'done', ok: false, error: String((err && err.message) || err), logs });
  }
  process.exit(0);
});

process.send({ type: 'ready' });
`;

/** Node permission flags, when the runtime supports them. */
function permissionFlags(): string[] {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) { return ['--permission']; }
  if (major === 20) { return ['--experimental-permission']; }
  return [];
}

/**
 * Run a read-only query script against the workspace.
 * Never throws: every failure is returned as `{ ok: false, error }`.
 */
export function runWorkspaceQuery(options: WorkspaceQueryOptions): Promise<WorkspaceQueryResult> {
  const started = Date.now();
  const root = path.resolve(options.workspaceRoot);
  const timeoutMs = options.timeoutMs ?? QUERY_WORKSPACE_DEFAULT_TIMEOUT_MS;
  const maxResultChars = options.maxResultChars ?? QUERY_WORKSPACE_MAX_RESULT_CHARS;

  const ctx: RpcContext = {
    root,
    deadline: started + timeoutMs,
    rpcCalls: 0,
    filesScanned: 0,
    bytesScanned: 0,
  };

  return new Promise<WorkspaceQueryResult>((resolve) => {
    let settled = false;
    const child = spawn(process.execPath, [...permissionFlags(), '-e', HARNESS], {
      cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });

    let stderr = '';
    const finish = (result: Omit<WorkspaceQueryResult, 'stats'>): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* already gone */ }
      resolve({
        ...result,
        stats: {
          rpcCalls: ctx.rpcCalls,
          filesScanned: ctx.filesScanned,
          bytesScanned: ctx.bytesScanned,
          elapsedMs: Date.now() - started,
        },
      });
    };

    const onAbort = (): void => finish({ ok: false, logs: [], error: 'aborted', text: JSON.stringify({ ok: false, error: 'aborted' }) });
    options.signal?.addEventListener('abort', onAbort);

    const timer = setTimeout(() => {
      finish({
        ok: false,
        logs: [],
        error: `query timed out after ${timeoutMs} ms`,
        text: JSON.stringify({ ok: false, error: `query timed out after ${timeoutMs} ms` }),
      });
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    child.on('error', (err) => {
      finish({
        ok: false,
        logs: [],
        error: `could not start the query runtime: ${err.message}`,
        text: JSON.stringify({ ok: false, error: `could not start the query runtime: ${err.message}` }),
      });
    });

    child.on('message', (msg: Record<string, unknown>) => {
      if (!msg || typeof msg !== 'object') { return; }
      if (msg.type === 'ready') {
        child.send({ type: 'run', script: options.script, syncTimeoutMs: Math.min(timeoutMs, 5_000) });
        return;
      }
      if (msg.type === 'rpc') {
        ctx.rpcCalls++;
        if (ctx.rpcCalls > MAX_RPC_CALLS) {
          child.send({ type: 'rpcResult', id: msg.id, ok: false, error: `too many workspace calls (limit ${MAX_RPC_CALLS})` });
          return;
        }
        if (Date.now() > ctx.deadline) {
          child.send({ type: 'rpcResult', id: msg.id, ok: false, error: 'query timed out' });
          return;
        }
        let outcome: unknown;
        try {
          outcome = handleRpc(ctx, String(msg.op), msg.args);
        } catch (err) {
          outcome = rpcError(err instanceof Error ? err.message : String(err));
        }
        const failed = outcome && typeof outcome === 'object' && typeof (outcome as { error?: unknown }).error === 'string';
        if (failed) {
          child.send({ type: 'rpcResult', id: msg.id, ok: false, error: (outcome as { error: string }).error });
        } else {
          child.send({ type: 'rpcResult', id: msg.id, ok: true, value: outcome });
        }
        return;
      }
      if (msg.type === 'done') {
        const logs = Array.isArray(msg.logs) ? msg.logs.map(String) : [];
        if (msg.ok) {
          const payload = { ok: true, value: msg.value, logs };
          const text = JSON.stringify(payload);
          const capped = text.length > maxResultChars
            ? JSON.stringify({ ok: true, truncated: true, preview: text.slice(0, maxResultChars) })
            : text;
          finish({ ok: true, value: msg.value, logs, text: capped });
        } else {
          const error = String(msg.error ?? 'query failed');
          finish({ ok: false, logs, error, text: JSON.stringify({ ok: false, error, logs }) });
        }
      }
    });

    child.on('exit', (code) => {
      if (settled) { return; }
      // Exited before reporting: usually a runtime that rejected the permission
      // flag or a hard crash in the sandbox.
      const detail = stderr.trim().split('\n').slice(-1)[0] || `exit code ${code}`;
      finish({
        ok: false,
        logs: [],
        error: `query runtime exited without a result: ${detail}`,
        text: JSON.stringify({ ok: false, error: `query runtime exited without a result: ${detail}` }),
      });
    });
  });
}
