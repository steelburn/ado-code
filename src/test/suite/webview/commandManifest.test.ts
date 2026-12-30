import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Guardrail for the command manifest.
//
// A command id lives in TWO hand-maintained places:
//   1. package.json  contributes.commands / menus.commandPalette / keybindings
//   2. the source    registerCommand('<id>', …) — literal or from a table
// Drift is silent in both directions: a contributed command nobody registers
// shows up in the palette and does nothing; a registered command nobody
// contributes is unreachable. 0.8.14 also gated palette entries on context keys
// (adoCode.chatInEditor, adoCode.todos.archiveMode, …), which can drift the same
// way — a `when` clause on a key nobody ever sets hides the command forever.
//
// NOTE: src/webview-ui has its own tsconfig, so this reads the host source as
// text instead of importing it. The new modules are found by walking the
// filesystem: `git grep` would skip files that are not committed yet.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

interface ContributedCommand {
  command: string;
}
interface PaletteEntry {
  command: string;
  when?: string;
}
interface Manifest {
  activationEvents?: string[];
  contributes: {
    commands: ContributedCommand[];
    menus?: { commandPalette?: PaletteEntry[] };
    views?: Record<string, Array<{ id: string }>>;
    viewsWelcome?: Array<{ view: string; when?: string }>;
  };
}

function manifest(): Manifest {
  return JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as Manifest;
}

/** Every host source file, excluding the test tree itself. */
function hostSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === 'webview-ui' || entry.name === 'node_modules') continue;
      hostSources(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

let cachedSource: string | undefined;
/** Concatenated host source text — the haystack for the literal checks. */
function hostSource(): string {
  if (cachedSource === undefined) {
    cachedSource = hostSources(SRC_ROOT)
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n');
  }
  return cachedSource;
}

/** Ids passed to `vscode.commands.registerCommand('…'` as a literal. */
function literalRegistrations(): Set<string> {
  const ids = new Set<string>();
  const re = /registerCommand\(\s*'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(hostSource()))) ids.add(m[1]);
  return ids;
}

function viewIds(m: Manifest): Set<string> {
  const ids = new Set<string>();
  for (const group of Object.values(m.contributes.views ?? {})) {
    for (const view of group) ids.add(view.id);
  }
  return ids;
}

function palette(m: Manifest): PaletteEntry[] {
  return m.contributes.menus?.commandPalette ?? [];
}

/** `adoCode.*` tokens a `when` clause mentions. */
function contextKeys(when: string): string[] {
  return [...when.matchAll(/adoCode\.[A-Za-z0-9_.]+/g)].map(m => m[0]);
}

suite('Command manifest integrity', () => {
  test('every contributed command is registered and vice versa', () => {
    const contributed = manifest().contributes.commands.map(c => c.command);
    const registered = literalRegistrations();
    const text = hostSource();

    const unregistered = contributed.filter(id => !text.includes(`'${id}'`) && !text.includes(`"${id}"`));
    assert.deepStrictEqual(unregistered, [], `contributed but never registered: ${unregistered.join(', ')}`);

    const uncontributed = [...registered].filter(id => !contributed.includes(id));
    assert.deepStrictEqual(uncontributed, [], `registered but not contributed: ${uncontributed.join(', ')}`);
  });

  test('no command id is contributed twice', () => {
    const contributed = manifest().contributes.commands.map(c => c.command);
    const dupes = contributed.filter((id, i) => contributed.indexOf(id) !== i);
    assert.deepStrictEqual(dupes, [], `duplicate contributed commands: ${dupes.join(', ')}`);
  });

  test('every command has an explicit command-palette decision', () => {
    const m = manifest();
    const contributed = m.contributes.commands.map(c => c.command);
    const entries = palette(m);
    const decided = new Set(entries.map(e => e.command));

    // A command with no palette entry and no `when: "false"` hides or shows
    // itself by accident. Every id must be listed: visible, gated, or hidden.
    const undecided = contributed.filter(id => !decided.has(id));
    assert.deepStrictEqual(undecided, [], `no commandPalette decision: ${undecided.join(', ')}`);

    const unknown = entries.map(e => e.command).filter(id => !contributed.includes(id));
    assert.deepStrictEqual(unknown, [], `palette entry for an un contributed command: ${unknown.join(', ')}`);
  });

  test('a gated palette entry names a context key that is actually set', () => {
    const m = manifest();
    const views = viewIds(m);
    const text = hostSource();
    const missing = new Set<string>();

    for (const entry of palette(m)) {
      for (const key of contextKeys(entry.when ?? '')) {
        if (views.has(key)) continue; // `view == <id>` — a real view, no key needed
        if (text.includes(`'${key}'`) || text.includes(`"${key}"`)) continue;
        missing.add(`${entry.command} -> ${key}`);
      }
    }

    assert.deepStrictEqual(
      [...missing], [],
      `\`when\` clause on a context key nothing sets: ${[...missing].join(', ')}`,
    );
  });

  test('viewsWelcome targets views that exist', () => {
    const m = manifest();
    const views = viewIds(m);
    const unknown = (m.contributes.viewsWelcome ?? [])
      .map(w => w.view)
      .filter(view => !views.has(view));
    assert.deepStrictEqual(unknown, [], `viewsWelcome for an unknown view: ${unknown.join(', ')}`);
  });

  test('activationEvents does not restate contributions VS Code can infer', () => {
    // 0.8.14 trimmed 71 events to the two the manifest cannot imply. A command
    // re-added here means someone worked around an inference bug instead of
    // fixing the contribution — keep the list to the onWebviewPanel pair.
    const events = manifest().activationEvents ?? [];
    const unexpected = events.filter(e => !e.startsWith('onWebviewPanel:adoCode.'));
    assert.deepStrictEqual(unexpected, [], `redundant activationEvents: ${unexpected.join(', ')}`);
    assert.ok(events.length <= 2, `expected at most 2 activation events, got ${events.length}`);
  });
});
