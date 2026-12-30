// Host-side diff collection for the review gate (AI-engineering roadmap #3).
//
// The gate itself (src/llm/reviewGate.ts) is pure and knows nothing about git:
// the agentic loop asks for "the diff of these files" through an injected
// function, so its tests hand it a string and the extension host decides how a
// diff is produced. This module is that production implementation — deliberately
// free of `vscode`, so the caller passes the repository root and the tests can
// point it at a throwaway repo.
//
// Three properties matter more than completeness:
//
//  1. IT IS SCOPED TO THE TURN. Only the paths the turn itself mutated are
//     diffed, so unrelated uncommitted work in the same repo never reaches the
//     review (and is never blamed on the model). "This turn" is decided by the
//     paths a file tool named PLUS the delta against a snapshot taken at turn
//     start, because a shell command writes files without naming them. The one
//     leak left is a foreign edit inside a file the turn also touched.
//  2. IT NEVER THROWS. Not a git repo, no commits yet, git not installed, a
//     binary or unreadable new file — every one of those yields "no diff", and
//     the gate then accepts the finish. A review is an optimisation, so its
//     input collection must not be able to fail a turn.
//  3. IT IS BOUNDED. Path count, per-file size and git runtime all have caps, so
//     a huge turn cannot turn the review into an unbounded read.

import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';

/** At most this many mutated paths are diffed. */
export const MAX_DIFF_PATHS = 20;

/** New (untracked) files are inlined up to this many lines. */
export const MAX_UNTRACKED_LINES = 200;

/** Larger untracked files are skipped rather than inlined. */
const MAX_UNTRACKED_BYTES = 512 * 1024;

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

function runGit(rootPath: string, args: string[], input?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-C', rootPath, ...args],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' });
      },
    );
    if (input !== undefined) {
      // A command that reads its arguments from stdin waits for EOF, so the
      // stream has to be closed or git hangs until the timeout.
      child.stdin?.end(input);
    }
  });
}

/**
 * Reduce the turn's touched paths to workspace-relative POSIX paths that are
 * genuinely inside the root (the path confinement rule applies here too — a
 * `../` path is dropped, not resolved).
 */
export function normalizeDiffPaths(rootPath: string, paths: readonly string[]): string[] {
  const root = path.resolve(rootPath);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const abs = path.resolve(root, trimmed);
    const rel = path.relative(root, abs);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    const posix = rel.split(path.sep).join('/');
    if (seen.has(posix)) {
      continue;
    }
    seen.add(posix);
    out.push(posix);
    if (out.length >= MAX_DIFF_PATHS) {
      break;
    }
  }
  return out;
}

/** `git diff` of tracked changes against HEAD, or '' when git says no. */
async function trackedDiff(rootPath: string, paths: string[]): Promise<string> {
  const diff = await runGit(rootPath, ['diff', '--no-color', '--unified=3', 'HEAD', '--', ...paths]);
  if (diff.ok) {
    return diff.stdout;
  }
  // A repo with no commits has no HEAD; fall back to the working-tree diff so a
  // brand-new project still gets reviewed.
  const fallback = await runGit(rootPath, ['diff', '--no-color', '--unified=3', '--', ...paths]);
  return fallback.ok ? fallback.stdout : '';
}

/** Untracked files among the touched paths (a new file never shows in `git diff`). */
async function untrackedPaths(rootPath: string, paths: string[]): Promise<string[]> {
  const res = await runGit(rootPath, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]);
  if (!res.ok || res.stdout.length === 0) {
    return [];
  }
  return res.stdout.split('\0').filter((p) => p.trim().length > 0);
}

/**
 * Render a new file as an all-added diff.
 *
 * `git diff` cannot see untracked files, and `--no-index` against /dev/null is
 * not portable, so the block is built by hand. It is the shape the reviewer is
 * told to expect (a `diff --git` header plus `+` lines), which is all that
 * matters here.
 */
export async function newFileDiff(rootPath: string, relPath: string): Promise<string> {
  const abs = path.resolve(rootPath, relPath);
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile() || stat.size > MAX_UNTRACKED_BYTES) {
      return '';
    }
    const content = await fs.readFile(abs, 'utf8');
    if (content.includes('\0')) {
      return '';
    }
    const lines = content.split(/\r?\n/);
    const capped = lines.slice(0, MAX_UNTRACKED_LINES);
    const more = lines.length > capped.length ? `\n…[${lines.length - capped.length} more lines not shown]…` : '';
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${capped.length} @@`,
      ...capped.map((line) => `+${line}`),
    ].join('\n') + more;
  } catch {
    return '';
  }
}

/**
 * The diff of everything this turn changed, as a single patch-shaped string:
 * the touched paths plus, when a turn-start `snapshot` is given, every path the
 * worktree changed since (the shell-command half of the turn).
 *
 * Returns '' when there is nothing to review — the caller treats that as "no
 * review needed" (see `reviewChange` in src/llm/agentic.ts).
 */
export async function collectTurnDiff(
  rootPath: string,
  touchedPaths: readonly string[],
  snapshot?: WorktreeSnapshot
): Promise<string> {
  const paths = await resolveReviewPaths(rootPath, touchedPaths, snapshot);
  if (paths.length === 0) {
    return '';
  }
  const [tracked, untracked] = await Promise.all([trackedDiff(rootPath, paths), untrackedPaths(rootPath, paths)]);
  const blocks: string[] = [];
  if (tracked.trim().length > 0) {
    blocks.push(tracked.trimEnd());
  }
  for (const rel of untracked) {
    const block = await newFileDiff(rootPath, rel);
    if (block.trim().length > 0) {
      blocks.push(block);
    }
  }
  return blocks.join('\n');
}

// ── Turn-start worktree snapshot ─────────────────────────────────────────────
//
// The diff used to cover exactly the paths the file tools named. A turn that
// edits through `run_terminal_command` (a node script, a formatter, a codegen
// step) names nothing, so the reviewer saw an empty diff and the gate did not
// even fire. Snapshotting the dirty paths at turn start fixes that: whatever
// git reports as changed AFTER the turn began is what the turn changed, no
// matter which tool wrote it.
//
// The stamp is the file's git blob id, not its mtime: a command that rewrites a
// file with identical content leaves the stamp alone, so pre-existing
// uncommitted work in that file is not dragged into the review.

/** At most this many dirty paths are stamped; beyond it the snapshot is unusable. */
const MAX_SNAPSHOT_PATHS = 2000;

/**
 * The working tree as it stood when the turn started: every path git reports as
 * dirty, mapped to a content stamp.
 */
export interface WorktreeSnapshot {
  /** repo-relative POSIX path → blob id, 'deleted', or 'other' (directory/symlink). */
  readonly stamps: ReadonlyMap<string, string>;
  /**
   * False when git could not be read or the tree had more dirty paths than
   * MAX_SNAPSHOT_PATHS. The delta is then unknowable and callers fall back to
   * the paths they already have.
   */
  readonly complete: boolean;
}

/** Paths out of `git status --porcelain -z` (a rename/copy source chunk is skipped). */
function statusPaths(stdout: string): string[] {
  const chunks = stdout.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const entry = chunks[i];
    if (entry.length < 4) {
      continue;
    }
    const code = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (code.includes('R') || code.includes('C')) {
      // The source path is the NEXT NUL-terminated chunk.
      i++;
    }
  }
  return paths;
}

/** Content stamps for the given repo-relative paths — one git call for all of them. */
async function stampPaths(rootPath: string, rels: readonly string[]): Promise<Map<string, string>> {
  const stamps = new Map<string, string>();
  const existing: string[] = [];
  for (const rel of rels) {
    try {
      const st = await fs.stat(path.join(rootPath, rel));
      if (st.isFile()) {
        existing.push(rel);
        continue;
      }
      stamps.set(rel, 'other');
    } catch {
      stamps.set(rel, 'deleted');
    }
  }
  if (existing.length === 0) {
    return stamps;
  }
  const hashed = await runGit(rootPath, ['hash-object', '--stdin-paths'], existing.join('\n') + '\n');
  const ids = hashed.ok ? hashed.stdout.split(/\r?\n/) : [];
  if (ids.length >= existing.length) {
    existing.forEach((rel, i) => stamps.set(rel, ids[i].trim()));
    return stamps;
  }
  // The batch hash failed (a file vanished mid-way, an old git): fall back to
  // size + mtime, which is weaker but still notices a rewrite.
  for (const rel of existing) {
    try {
      const st = await fs.stat(path.join(rootPath, rel));
      stamps.set(rel, `stat:${st.size}:${st.mtimeMs}`);
    } catch {
      stamps.set(rel, 'deleted');
    }
  }
  return stamps;
}

/**
 * Snapshot the dirty paths of the working tree. Call at TURN START: whatever
 * differs at review time is then what the turn changed.
 */
export async function captureWorktreeSnapshot(rootPath: string): Promise<WorktreeSnapshot> {
  const status = await runGit(rootPath, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!status.ok) {
    return { stamps: new Map(), complete: false };
  }
  const dirty = Array.from(new Set(statusPaths(status.stdout)));
  if (dirty.length > MAX_SNAPSHOT_PATHS) {
    return { stamps: new Map(), complete: false };
  }
  return { stamps: await stampPaths(rootPath, dirty), complete: true };
}

/**
 * Paths whose content changed since `snapshot` — the shell-command half of a
 * turn's mutations. Unrelated uncommitted work keeps its stamp and is therefore
 * absent, and so is a file a command rewrote with identical content.
 */
async function changedPathsSince(
  rootPath: string,
  snapshot: WorktreeSnapshot | undefined
): Promise<string[]> {
  if (!snapshot?.complete) {
    return [];
  }
  const current = await captureWorktreeSnapshot(rootPath);
  if (!current.complete) {
    return [];
  }
  const changed: string[] = [];
  for (const [rel, stamp] of current.stamps) {
    if (snapshot.stamps.get(rel) !== stamp) {
      changed.push(rel);
    }
  }
  return changed.sort();
}

/**
 * Every path the review should look at: the file tools' `touchedPaths` unioned
 * with what the worktree changed since `snapshot`, confined to the root and
 * deduped. Without a snapshot this is exactly the touched list.
 */
export async function resolveReviewPaths(
  rootPath: string,
  touchedPaths: readonly string[],
  snapshot?: WorktreeSnapshot
): Promise<string[]> {
  const changed = await changedPathsSince(rootPath, snapshot);
  if (changed.length === 0) {
    return normalizeDiffPaths(rootPath, touchedPaths);
  }
  return normalizeDiffPaths(rootPath, [...touchedPaths, ...changed]);
}
