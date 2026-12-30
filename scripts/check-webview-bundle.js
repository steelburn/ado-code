#!/usr/bin/env node
/*
 * Freshness gate for webview-ui-dist/ — is the committed webview bundle still
 * the bundle src/webview-ui/ produces?
 *
 * WHY THIS EXISTS
 * ---------------
 * webview-ui-dist/ is committed (the .vsix ships it as-is) and it is only ever
 * written by `npm run build:webview`, which nobody remembers to run before a PR.
 * The failure is silent: the extension still works, it just runs last month's
 * React code. So CI rebuilds the bundle and compares the result with the bytes
 * that were committed.
 *
 * WHY NOT `git diff --exit-code -- webview-ui-dist`
 * ------------------------------------------------
 * That was the first choice and it is refused here. The comparison would run
 * through git's line-ending handling: the repo has no .gitattributes, the dev
 * host runs core.autocrlf=true and a Linux runner does not, so a CRLF/LF
 * difference — not a stale bundle — could turn the gate red on every PR. This
 * script hashes the content with line endings normalised, and when a file really
 * changed it prints the first differing line instead of a 4 MB diff.
 *
 * What makes the comparison meaningful was measured, not assumed: two
 * consecutive `webpack --mode production` builds on the dev host emitted the
 * same 78 files with identical sha256 for every one of them, and none of them
 * contained a CR.
 *
 * WHAT IT DOES
 * ------------
 *   1. copy webview-ui-dist/ aside,
 *   2. rebuild it with the same command `npm run build` in src/webview-ui runs,
 *   3. compare name -> size + line-ending-normalised sha256,
 *   4. exit 0 when identical, 1 when the committed bundle is stale, 2 when the
 *      build itself failed — that is a different failure and must not be scored
 *      as a staleness verdict.
 *
 * The rebuild leaves the fresh bundle in the working tree, which is exactly the
 * fix for a stale one: `git status` then shows what needs committing.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'webview-ui-dist');
const WEBVIEW_DIR = path.join(ROOT, 'src', 'webview-ui');
const WEBPACK_CLI = path.join(WEBVIEW_DIR, 'node_modules', 'webpack-cli', 'bin', 'cli.js');
const MAX_EXCERPT = 160;

/** @param {string} dir @param {string} [prefix] @param {string[]} [out] */
function listFiles(dir, prefix = '', out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/**
 * name -> { bytes, hash }. Line endings are normalised before hashing: see the
 * header for why the comparison must not depend on git's EOL handling.
 * @param {string} dir
 */
function signature(dir) {
  const map = new Map();
  for (const rel of listFiles(dir).sort()) {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8').replace(/\r\n/g, '\n');
    map.set(rel, {
      bytes: Buffer.byteLength(text, 'utf8'),
      hash: crypto.createHash('sha256').update(text, 'utf8').digest('hex')
    });
  }
  return map;
}

/** @param {string | undefined} line */
function clip(line) {
  if (line === undefined) return '(file ended here)';
  return line.length > MAX_EXCERPT ? `${line.slice(0, MAX_EXCERPT)}…` : line;
}

/**
 * First line that differs between two texts, 1-based, with both sides.
 * @param {string} a @param {string} b
 */
function firstDifference(a, b) {
  const left = a.split('\n');
  const right = b.split('\n');
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i++) {
    if (left[i] !== right[i]) {
      return { line: i + 1, left: clip(left[i]), right: clip(right[i]) };
    }
  }
  return null;
}

function main() {
  if (!fs.existsSync(DIST)) {
    console.error('webview-ui-dist/ does not exist — run npm run build:webview');
    return 2;
  }
  if (!fs.existsSync(WEBPACK_CLI)) {
    console.error('webpack-cli is missing in src/webview-ui — run `npm ci` there first');
    return 2;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-webview-bundle-'));
  const backup = path.join(scratch, 'dist');
  try {
    fs.cpSync(DIST, backup, { recursive: true });
    const before = signature(backup);

    const build = spawnSync(process.execPath, [WEBPACK_CLI, '--mode', 'production'], {
      cwd: WEBVIEW_DIR,
      stdio: 'inherit'
    });
    if (build.error || build.status !== 0) {
      console.error(`webview build failed (${build.error ? build.error.message : `exit ${build.status}`}) — not a staleness verdict`);
      return 2;
    }

    const after = signature(DIST);
    const added = [...after.keys()].filter((f) => !before.has(f));
    const removed = [...before.keys()].filter((f) => !after.has(f));
    const changed = [...after.keys()].filter(
      (f) => before.has(f) && before.get(f).hash !== after.get(f).hash
    );

    if (added.length === 0 && removed.length === 0 && changed.length === 0) {
      console.log(`webview-ui-dist/ is up to date — ${after.size} files match a fresh build.`);
      return 0;
    }

    const differ = changed.length + added.length + removed.length;
    console.error(
      `✗ webview-ui-dist/ is stale — ${changed.length} changed, ${added.length} added, ` +
      `${removed.length} removed of the ${before.size} committed files.`
    );
    for (const f of changed) {
      const old = fs.readFileSync(path.join(backup, f), 'utf8').replace(/\r\n/g, '\n');
      const fresh = fs.readFileSync(path.join(DIST, f), 'utf8').replace(/\r\n/g, '\n');
      const where = firstDifference(old, fresh);
      console.error(
        `  changed ${f}  ${before.get(f).bytes} -> ${after.get(f).bytes} bytes` +
        (where ? `, first difference at line ${where.line}` : '')
      );
      if (where) {
        console.error(`    committed ${where.line}: ${where.left}`);
        console.error(`    rebuilt   ${where.line}: ${where.right}`);
      }
    }
    for (const f of added) console.error(`  added   ${f}  (${after.get(f).bytes} bytes)`);
    for (const f of removed) console.error(`  removed ${f}  (${before.get(f).bytes} bytes)`);

    const advice = 'webview-ui-dist is stale; run npm run build:webview';
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.error(`::error title=Stale webview bundle::${advice} (${differ} file(s) differ from a fresh build)`);
    }
    console.error(advice);
    return 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

process.exitCode = main();
