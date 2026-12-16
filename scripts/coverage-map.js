#!/usr/bin/env node
/*
 * Coverage map — which src/ modules no test suite reaches.
 *
 * WHY THIS EXISTS
 * ---------------
 * This repo carries no coverage tool: zero runtime deps, and a c8 report is a
 * large blob of text to paste into a chat. "Tested" is therefore defined by
 * the import graph — a module is exercised when a suite imports it, directly
 * or through another module. That answer was previously known only by hand, so
 * a module could sit unreached indefinitely without anyone noticing
 * (src/llm/context/condenser.ts did).
 *
 * This is the same graph the runner's --changed mapping is built from, reported
 * as counts instead of a selection:
 *
 *   direct      imported by at least one *.test.ts
 *   reachable   direct, or imported by a module that is reachable
 *   orphan      not reachable from any suite at all   <-- the interesting list
 *
 * USAGE
 *   node scripts/coverage-map.js              summary + orphan list
 *   node scripts/coverage-map.js --all        also list reachable-but-not-direct
 *   node scripts/coverage-map.js --strict     exit 1 when any orphan exists
 *   node scripts/coverage-map.js --limit 40   cap each printed list
 *
 * The printed output is capped at MAX_PRINT_CHARS so a large orphan list cannot
 * eat the chat context. Heuristic: relative imports only, type-only imports
 * count (the module must still load), src/webview-ui is out of scope
 * (separate tsconfig, its own build and its own package.json).
 *
 * Zero deps, plain node, read-only.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const TEST_SRC = path.join(SRC, 'test', 'suite');
const MAX_PRINT_CHARS = 12000;

const argv = process.argv.slice(2);
const arg = (name) => argv.includes(name);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : undefined;
};
const LIMIT = Number(argValue('--limit') || 60);

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) { return out; }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') { continue; }
      walk(full, filter, out);
    }
    else if (filter(full)) { out.push(full); }
  }
  return out;
}

// Relative specifiers only — bare specifiers are node_modules or the
// `vscode` module (stubbed in tests, not a source file).
const IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g;

function importedSpecifiers(file) {
  const text = fs.readFileSync(file, 'utf8');
  const specs = [];
  let m;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(text)) !== null) { specs.push(m[1]); }
  return specs;
}

/** Resolve a relative specifier to the .ts file it refers to, or null. */
function resolveSpec(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ''));
  for (const candidate of [base + '.ts', base, path.join(base, 'index.ts')]) {
    if (candidate.endsWith('.ts') && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function buildGraph(files) {
  const edges = new Map();
  for (const file of files) {
    edges.set(file, importedSpecifiers(file).map((s) => resolveSpec(file, s)).filter(Boolean));
  }
  return edges;
}

function main() {
  const suites = walk(TEST_SRC, (f) => f.endsWith('.test.ts'));
  const testRoot = path.join(SRC, 'test') + path.sep;
  const webviewUi = path.join(SRC, 'webview-ui') + path.sep;
  const modules = walk(SRC, (f) => f.endsWith('.ts') && !f.startsWith(testRoot) && !f.startsWith(webviewUi));

  const graph = buildGraph([...suites, ...modules]);

  // Everything a suite imports is direct; then walk the graph for the rest.
  const direct = new Set();
  const reachable = new Set();
  const queue = [];
  const seed = (file) => {
    for (const target of graph.get(file) || []) {
      if (!reachable.has(target)) {
        reachable.add(target);
        direct.add(target);
        queue.push(target);
      }
    }
  };
  suites.forEach(seed);
  while (queue.length > 0) {
    for (const next of graph.get(queue.shift()) || []) {
      if (!reachable.has(next)) { reachable.add(next); queue.push(next); }
    }
  }

  const orphans = modules.filter((f) => !reachable.has(f)).map(rel).sort();
  const indirect = modules.filter((f) => reachable.has(f) && !direct.has(f)).map(rel).sort();
  const directCount = modules.filter((f) => direct.has(f)).length;

  const out = [];
  out.push(`coverage-map: ${modules.length} modules under src/ (src/test excluded), ${suites.length} suites`);
  out.push(`  direct     : ${directCount}`);
  out.push(`  reachable  : ${directCount + indirect.length}`);
  out.push(`  orphan     : ${orphans.length}`);

  if (orphans.length > 0) {
    out.push('');
    out.push(`orphan — no suite reaches these (${orphans.length}):`);
    orphans.slice(0, LIMIT).forEach((f) => out.push('  ' + f));
    if (orphans.length > LIMIT) {
      out.push(`  ... ${orphans.length - LIMIT} more (raise --limit)`);
    }
  }

  if (arg('--all') && indirect.length > 0) {
    out.push('');
    out.push(`reachable but not directly imported (${indirect.length}):`);
    indirect.slice(0, LIMIT).forEach((f) => out.push('  ' + f));
    if (indirect.length > LIMIT) {
      out.push(`  ... ${indirect.length - LIMIT} more (raise --limit)`);
    }
  }

  const text = out.join('\n') + '\n';
  console.log(
    text.length > MAX_PRINT_CHARS
      ? text.slice(0, MAX_PRINT_CHARS) + `\n... output capped at ${MAX_PRINT_CHARS} chars (raise --limit is pointless; use a smaller --limit)\n`
      : text,
  );

  return arg('--strict') && orphans.length > 0 ? 1 : 0;
}

process.exitCode = main();
