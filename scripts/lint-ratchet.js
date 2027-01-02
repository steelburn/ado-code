#!/usr/bin/env node
/**
 * Lint ratchet — `npm run lint:ratchet`.
 *
 * `npm run lint` prints warnings and exits 0, so it cannot fail: 305 warnings
 * are allowed to become 400 without anyone noticing. This gate compares the
 * per-rule counts against the committed baseline (scripts/lint-baseline.json):
 *
 *   count up   -> FAIL, naming the rule, the delta and the worst files
 *   count down -> pass, and print "baseline can be lowered" (nothing rewrites
 *                 itself: the baseline is a reviewed file, not a cache)
 *
 * A per-rule ratchet rather than one total on purpose — a single total lets
 * one rule's warnings be traded for another's.
 *
 * `node scripts/lint-ratchet.js --update` regenerates the baseline. A pull
 * request that raises a count edits that file in the same PR, which makes the
 * increase visible in review.
 *
 * The counts are split the way the config is: `prod` (host + shared code),
 * `webview` (src/webview-ui/src) and `test` (src/test, where no-explicit-any is
 * off so a thousand `as any` fixtures cannot hide progress in real code).
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASELINE_FILE = path.join(__dirname, 'lint-baseline.json');
const ESLINT_BIN = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');

/** Must mirror the `files` globs in eslint.config.mjs. */
const TARGETS = ['src/**/*.ts', 'src/webview-ui/src/**/*.tsx'];

const BUCKETS = ['prod', 'webview', 'test'];

const BASELINE_COMMENT =
  'Per-rule ESLint counts for the ratchet in scripts/lint-ratchet.js. ' +
  'Split three ways: prod = src/ outside webview-ui and test, ' +
  'webview = src/webview-ui/src, test = src/test (where no-explicit-any is ' +
  'turned off in eslint.config.mjs). A rule may only lose counts; lowering ' +
  'the number here is always welcome, raising it needs a review. ' +
  'Regenerate with: npm run lint:ratchet -- --update';

function bucketOf(file) {
  const p = file.replace(/\\/g, '/');
  if (p.includes('/src/test/')) return 'test';
  if (p.includes('/src/webview-ui/')) return 'webview';
  return 'prod';
}

function relPath(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

/** Run eslint over the targets and return its JSON report. */
function runEslint() {
  const out = path.join(os.tmpdir(), `ado-code-lint-ratchet-${process.pid}.json`);
  try {
    execFileSync(process.execPath, [ESLINT_BIN, ...TARGETS, '-f', 'json', '-o', out], {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  } catch (err) {
    // eslint exits 1 when it reports an error — that is data, not a crash. A
    // crash (broken config, missing install) leaves no report behind.
    if (!fs.existsSync(out)) {
      console.error(`lint ratchet: eslint did not produce a report (${err.status ?? err.message})`);
      process.exit(2);
    }
  }
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(out, { force: true });
  return report;
}

/** Tally the report: counts per bucket+rule, plus the files behind each count. */
function tally(report) {
  const counts = {}; // rule -> bucket -> n
  const offenders = {}; // "bucket::rule" -> Map(relFile -> { n, line })
  let warnings = 0;
  let errors = 0;

  for (const file of report) {
    const bucket = bucketOf(file.filePath);
    const rel = relPath(file.filePath);
    for (const message of file.messages) {
      const rule = message.ruleId || 'fatal';
      if (message.severity === 2) errors++;
      else warnings++;

      counts[rule] = counts[rule] || {};
      counts[rule][bucket] = (counts[rule][bucket] || 0) + 1;

      const key = `${bucket}::${rule}`;
      const map = offenders[key] || new Map();
      const entry = map.get(rel) || { n: 0, line: message.line };
      entry.n++;
      map.set(rel, entry);
      offenders[key] = map;
    }
  }
  return { counts, offenders, warnings, errors, fileCount: report.length };
}

/** Baseline shape -> { "bucket::rule": n } for a cheap comparison. */
function flatten(baselineCounts) {
  const flat = {};
  for (const [rule, byBucket] of Object.entries(baselineCounts)) {
    for (const [bucket, n] of Object.entries(byBucket)) {
      if (n > 0) flat[`${bucket}::${rule}`] = n;
    }
  }
  return flat;
}

function readBaseline() {
  if (!fs.existsSync(BASELINE_FILE)) {
    console.error('lint ratchet: scripts/lint-baseline.json is missing — regenerate it with --update');
    process.exit(2);
  }
  const raw = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  return raw.baseline || {};
}

/** The nested per-rule/per-bucket shape written to the baseline file. */
function toBaseline(counts) {
  const out = {};
  for (const rule of Object.keys(counts).sort()) {
    const byBucket = {};
    let any = false;
    for (const bucket of BUCKETS) {
      const n = counts[rule][bucket] || 0;
      if (n > 0) {
        byBucket[bucket] = n;
        any = true;
      }
    }
    if (any) out[rule] = byBucket;
  }
  return out;
}

function writeBaseline(counts) {
  const payload = {
    $comment: BASELINE_COMMENT,
    baseline: toBaseline(counts),
  };
  const text = JSON.stringify(payload, null, 2).replace(/\n/g, '\r\n') + '\r\n';
  fs.writeFileSync(BASELINE_FILE, text, 'utf8');
}

function topFiles(offenders, key, limit) {
  const map = offenders[key];
  if (!map) return [];
  return [...map.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([file, info], i) => `        ${i + 1}. ${file}:${info.line}  (${info.n})`);
}

function main() {
  const update = process.argv.includes('--update');
  const report = runEslint();
  const tallied = tally(report);

  if (update) {
    writeBaseline(tallied.counts);
    console.log(
      `lint ratchet: baseline written — ${tallied.fileCount} files, ` +
        `${tallied.warnings} warnings, ${tallied.errors} errors`,
    );
    for (const [rule, byBucket] of Object.entries(toBaseline(tallied.counts))) {
      const parts = Object.entries(byBucket).map(([b, n]) => `${b} ${n}`);
      console.log(`  ${rule}: ${parts.join(', ')}`);
    }
    if (tallied.errors > 0) {
      console.error('lint ratchet: the baseline was written, but eslint reported errors — fix them.');
      process.exit(1);
    }
    return;
  }

  const baseline = flatten(readBaseline());
  const current = flatten(tallied.counts);

  const raised = [];
  const lowered = [];
  for (const key of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
    const now = current[key] || 0;
    const was = baseline[key] || 0;
    if (now > was) raised.push({ key, now, was });
    else if (now < was) lowered.push({ key, now, was });
  }

  console.log(
    `lint ratchet: ${tallied.fileCount} files, ${tallied.warnings} warnings, ` +
      `${tallied.errors} errors`,
  );

  for (const { key, now, was } of lowered.sort((a, b) => a.key.localeCompare(b.key))) {
    const [bucket, rule] = key.split('::');
    console.log(`  can be lowered: ${rule} [${bucket}] ${was} -> ${now} — edit scripts/lint-baseline.json`);
  }

  if (raised.length === 0) {
    if (lowered.length > 0) console.log('  baseline can be lowered (see above).');
    console.log('lint ratchet: OK');
    return;
  }

  console.error('');
  for (const { key, now, was } of raised.sort((a, b) => a.key.localeCompare(b.key))) {
    const [bucket, rule] = key.split('::');
    console.error(`  FAIL  ${rule} [${bucket}]  ${was} -> ${now}  (+${now - was})`);
    const files = topFiles(tallied.offenders, key, 5);
    if (files.length > 0) {
      console.error('        worst files:');
      for (const line of files) console.error(line);
    }
  }
  console.error('');
  console.error(
    'lint ratchet: FAILED — a rule gained warnings. Fix them, or raise its count in ' +
      'scripts/lint-baseline.json in the same PR so the increase is reviewed.',
  );
  process.exit(1);
}

main();
