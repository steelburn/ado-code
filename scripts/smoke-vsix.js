#!/usr/bin/env node
/*
 * Smoke-tests a packaged .vsix: does the artifact *contain* the right bytes, and
 * do those bytes *run* in a real Extension Development Host?
 *
 * WHY THIS EXISTS
 * ---------------
 * `npm run package:vsix` proves a file was produced. It does not prove the file
 * is usable, and the two failure modes that actually bite are invisible from
 * package.json:
 *
 *   1. A stale payload — `dist/extension.js` or `webview-ui-dist/webview.js`
 *      packaged before the last edit. The VSIX installs happily and the feature
 *      is simply absent.
 *   2. A bundle that cannot activate — a dependency left out of the bundle, a
 *      command that never registers, an asset the runtime reads from disk that
 *      .vscodeignore swallowed. Only an extension host can tell you.
 *
 * So this harness does both halves: payload assertions on the extracted tree,
 * then the host probe in scripts/smoke-vsix-host.js with the *extracted payload*
 * as the extension under development — never the repo folder, which would hide
 * exactly the packaging defects we are looking for.
 *
 *   npm run smoke:vsix                     # newest *.vsix in the repo root
 *   npm run smoke:vsix -- --vsix <file>    # a specific artifact
 *   npm run smoke:vsix -- --no-host        # payload only, ~1s, no Electron
 *
 * The host run takes ~2.5 minutes on this repo (it is the same cost as
 * `npm run test:host`), so --no-host is the cheap inner loop.
 *
 * Leave ELECTRON_RUN_AS_NODE alone here, but know that it must NOT reach the
 * child: when it is set, Code.exe runs as plain Node, --version prints the Node
 * version and every switch fails with "bad option: ...". sanitizeLaunchEnv() in
 * src/test/launchConfig.ts exists for exactly this and is reused below (it
 * mutates the process env in place, so the child inherits the cleaned copy).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

const DEFAULT_HOST_TIMEOUT_MS = 300000;
const WEBVIEW_MIN_BYTES = 500 * 1024;
const BUNDLE_MIN_BYTES = 100 * 1024;

/** @type {{name: string, ok: boolean, detail: string}[]} */
const results = [];

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} [detail]
 */
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  return !!ok;
}

function section(title) {
  results.push({ name: `\u0000${title}`, ok: true, detail: '' });
}

// ---------------------------------------------------------------- arguments

const argv = process.argv.slice(2);

function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const options = {
  vsix: argValue('--vsix'),
  keep: argv.includes('--keep'),
  host: !argv.includes('--no-host'),
  timeout: Number(argValue('--timeout') || DEFAULT_HOST_TIMEOUT_MS),
  help: argv.includes('--help') || argv.includes('-h'),
};

if (options.help) {
  console.log(
    [
      'Usage: node scripts/smoke-vsix.js [options]',
      '',
      '  --vsix <file>    artifact to smoke (default: newest *.vsix in the repo root)',
      '  --no-host        payload assertions only; skips the ~2.5 min Electron host run',
      '  --timeout <ms>   host timeout (default ' + DEFAULT_HOST_TIMEOUT_MS + ')',
      '  --keep           keep the temp extraction folder',
      '  --help           this text',
    ].join('\n')
  );
  process.exit(0);
}

// ------------------------------------------------------------------ helpers

/** @param {number} bytes */
function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** @param {string} file */
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Recursive file listing; skips nothing, so the caller decides what is a
 * violation. The payload is ~110 files, so an eager walk is cheap.
 * @param {string} dir
 * @returns {string[]} paths relative to `dir`, forward-slashed
 */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    if (rel === undefined) break;
    const abs = path.join(dir, rel);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  }
  return out.sort();
}

/** @param {string} cmd @param {string[]} args */
function tryCommand(cmd, args) {
  try {
    const out = spawnSync(cmd, args, { encoding: 'utf8' });
    return { ok: out.status === 0, detail: (out.error && out.error.message) || (out.stderr || '').trim() || `exit ${out.status}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Unpacks the .vsix (a zip) without adding a dependency. `tar` is bsdtar on
 * Windows 10+ and macOS and reads zip by magic bytes; the fallbacks cover GNU
 * tar on Linux, which does not.
 * @param {string} vsixAbs
 * @param {string} tmpRoot
 * @param {string} dest
 */
function extract(vsixAbs, tmpRoot, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const hasPayload = () => fs.existsSync(path.join(dest, 'extension', 'package.json'));

  const tar = tryCommand('tar', ['-xf', vsixAbs, '-C', dest]);
  if (tar.ok && hasPayload()) return 'tar';

  /** @type {string[]} */
  const failures = [`tar: ${tar.detail}`];

  if (process.platform === 'win32') {
    const zip = path.join(tmpRoot, 'payload.zip');
    fs.copyFileSync(vsixAbs, zip);
    const ps = tryCommand('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`,
    ]);
    if (ps.ok && hasPayload()) return 'powershell Expand-Archive';
    failures.push(`powershell: ${ps.detail}`);
  } else {
    const unzip = tryCommand('unzip', ['-q', '-o', vsixAbs, '-d', dest]);
    if (unzip.ok && hasPayload()) return 'unzip';
    failures.push(`unzip: ${unzip.detail}`);
  }

  throw new Error(`could not extract the .vsix (${failures.join('; ')})`);
}

/**
 * Locates an installed VS Code. The .vscode-test downloads in this repo are
 * partial (a 1.145 archive with no resources/app, a 1.144 archive that rejects
 * every switch), so an installed build is preferred and a download is only the
 * last resort.
 * @returns {{executable: string, source: string} | null}
 */
function findCodeExecutable() {
  if (process.env.VSCODE_EXECUTABLE_PATH) {
    return { executable: process.env.VSCODE_EXECUTABLE_PATH, source: 'VSCODE_EXECUTABLE_PATH' };
  }
  /** @type {string[]} */
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    if (local) {
      candidates.push(path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'));
      candidates.push(path.join(local, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'));
    }
    candidates.push(path.join(programFiles, 'Microsoft VS Code', 'Code.exe'));
    candidates.push(path.join(programFilesX86, 'Microsoft VS Code', 'Code.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Visual Studio Code.app/Contents/MacOS/Electron');
    candidates.push('/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron');
  } else {
    candidates.push('/usr/share/code/code', '/usr/bin/code', '/snap/bin/code');
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { executable: candidate, source: 'installed' };
  }
  return null;
}

/**
 * The launch contract lives in src/test/launchConfig.ts so the host harness and
 * the regular test tiers cannot drift. It ships as compiled JS in out/, which
 * only exists after `npm run compile` — fall back to the same values inline
 * rather than failing a smoke run over a missing build artifact.
 */
function launchContract() {
  try {
    const mod = require(path.join(ROOT, 'out', 'test', 'launchConfig.js'));
    return {
      base: mod.BASE_LAUNCH_ARGS,
      build: (workspace) => mod.buildLaunchArgs(workspace),
      sanitize: (env) => mod.sanitizeLaunchEnv(env),
      source: 'out/test/launchConfig.js',
    };
  } catch {
    return {
      base: ['--disable-extensions'],
      build: (workspace) => ['--disable-extensions', workspace],
      sanitize: (env) => {
        delete env.ELECTRON_RUN_AS_NODE;
        return env;
      },
      source: 'inline fallback (out/test/launchConfig.js missing — run npm run compile)',
    };
  }
}

/** @param {string} dir */
function resolveVsix(dir) {
  const candidates = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.vsix'))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0];
}

// -------------------------------------------------------- payload assertions

/**
 * @param {string} root the extracted `extension/` folder
 * @param {string} extraction how the archive was unpacked
 * @param {string} vsixAbs
 */
function assertPayload(root, extraction, vsixAbs) {
  const files = walk(root);
  const size = files.reduce((total, rel) => total + fs.statSync(path.join(root, rel)).size, 0);

  section(`payload — ${files.length} files, ${mb(size)}, extracted with ${extraction}`);

  const required = [
    'package.json',
    'dist/extension.js',
    'webview-ui-dist/webview.js',
    'docs/enter-portal.md',
    'README.md',
    'CHANGELOG.md',
    'LICENSE.txt', // vsce renames LICENSE on the way into the archive; see SHIP_FILES in scripts/package.js
  ];
  // vsce owns the case of the docs it copies in: 2.x kept README.md / CHANGELOG.md,
  // 4.x lowercases them to readme.md / changelog.md. Compare case-insensitively so
  // the gate does not depend on which vsce packaged the archive.
  const present = new Set(files.map((rel) => rel.toLowerCase()));
  const missing = required.filter((rel) => {
    const lower = rel.toLowerCase();
    if (present.has(lower)) return false;
    return !(lower === 'license.txt' && present.has('license'));
  });
  check('required files are present', missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : required.join(', '));

  // Anything listed here either ships a dependency tree, exposes sources, or
  // bloats the artifact — .vscodeignore is supposed to remove all of it.
  const forbidden = [
    { test: (f) => f.startsWith('node_modules/'), label: 'node_modules/' },
    { test: (f) => f.startsWith('out/'), label: 'out/' },
    { test: (f) => f.startsWith('src/'), label: 'src/' },
    { test: (f) => f.startsWith('scripts/'), label: 'scripts/' },
    { test: (f) => f.startsWith('.vscode-test/'), label: '.vscode-test/' },
    { test: (f) => f.startsWith('.ado-code/'), label: '.ado-code/' },
    { test: (f) => f.startsWith('.github/'), label: '.github/' },
    { test: (f) => f.endsWith('.map'), label: 'source maps' },
    { test: (f) => f.endsWith('.ts'), label: 'TypeScript sources' },
    { test: (f) => f === '.env' || f.startsWith('.env.'), label: '.env' },
  ];
  for (const rule of forbidden) {
    const hits = files.filter(rule.test);
    check(`${rule.label} is not shipped`, hits.length === 0, hits.length ? `${hits.length} file(s), e.g. ${hits.slice(0, 3).join(', ')}` : '');
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  check('manifest identity matches package.json', manifest.name === pkg.name && manifest.publisher === pkg.publisher,
    `${manifest.publisher}.${manifest.name} @ ${manifest.version}`);
  check('manifest version matches package.json', manifest.version === pkg.version, `${manifest.version} (package.json ${pkg.version})`);
  check('manifest declares the bundled entry point', manifest.main === './dist/extension.js', String(manifest.main));
  check('manifest declares engines.vscode', !!manifest.engines && !!manifest.engines.vscode, manifest.engines && manifest.engines.vscode);

  const commands = new Set(
    (((manifest.contributes || {}).commands) || []).map((c) => c.command)
  );
  const portalCommands = ['adoCode.enter.signIn', 'adoCode.enter.showUsage', 'adoCode.enter.regenerateKey', 'adoCode.enter.signOut'];
  const missingCommands = portalCommands.filter((id) => !commands.has(id));
  check('manifest contributes the portal commands', missingCommands.length === 0,
    missingCommands.length ? `missing: ${missingCommands.join(', ')}` : portalCommands.join(', '));

  const portalUrl = ((((manifest.contributes || {}).configuration) || {}).properties || {})['adoCode.enter.portalUrl'];
  check('manifest contributes adoCode.enter.portalUrl', !!portalUrl && portalUrl.default === 'https://enter.ne1.dev',
    portalUrl ? String(portalUrl.default) : 'not contributed');

  // Freshness: the packaged bundles must be byte-identical to the repo build.
  // This is the check that catches "packaged before the last edit".
  for (const rel of ['dist/extension.js', 'webview-ui-dist/webview.js']) {
    const packaged = path.join(root, rel);
    const local = path.join(ROOT, rel);
    if (!fs.existsSync(local)) {
      check(`${rel} matches the repo build`, false, 'repo build missing — run npm run compile && npm run bundle');
    } else {
      const same = sha256(packaged) === sha256(local);
      check(`${rel} matches the repo build`, same,
        same ? `${mb(fs.statSync(packaged).size)}` : 'DIFFERS — the artifact is stale, re-run npm run package:vsix');
    }
  }

  // The portal code is in the bundle, not merely in the source tree.
  const bundle = fs.readFileSync(path.join(root, 'dist/extension.js'), 'utf8');
  const markers = ['/api/login-key', '/api/session', '/api/session/regenerate', '/api/me/usage', 'EnterPortalService'];
  const absent = markers.filter((m) => !bundle.includes(m));
  check('bundle carries the enter.ne1.dev integration', absent.length === 0, absent.length ? `missing: ${absent.join(', ')}` : markers.join(', '));

  const webviewSize = fs.statSync(path.join(root, 'webview-ui-dist', 'webview.js')).size;
  check('webview bundle is not truncated', webviewSize > WEBVIEW_MIN_BYTES, mb(webviewSize));

  const bundleSize = fs.statSync(path.join(root, 'dist', 'extension.js')).size;
  check('extension bundle is not truncated', bundleSize > BUNDLE_MIN_BYTES, mb(bundleSize));

  check('artifact is readable', fs.statSync(vsixAbs).size > 0, mb(fs.statSync(vsixAbs).size));
}

// ------------------------------------------------------- host probe (Electron)

/**
 * @param {string} extensionRoot extracted `extension/` folder
 * @param {string} tmpRoot
 */
async function runHost(extensionRoot, tmpRoot) {
  const contract = launchContract();
  // Must happen before the spawn: see the ELECTRON_RUN_AS_NODE note above.
  const hadRunAsNode = !!process.env.ELECTRON_RUN_AS_NODE;
  contract.sanitize(process.env);

  const target = findCodeExecutable();
  const workspace = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const launchArgs = contract.build(workspace).concat([
    `--user-data-dir=${path.join(tmpRoot, 'user-data')}`,
    `--extensions-dir=${path.join(tmpRoot, 'extensions')}`,
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
  ]);

  const reportPath = path.join(tmpRoot, 'host-report.json');
  const logPath = path.join(tmpRoot, 'host.log');
  const log = fs.createWriteStream(logPath);
  const { runTests } = require('@vscode/test-electron');

  const label = target ? `${target.source}: ${target.executable}` : 'downloading VS Code (no local install found)';
  section(`host — ${label}${hadRunAsNode ? ' [ELECTRON_RUN_AS_NODE stripped]' : ''}`);

  let exitCode;
  try {
    const launches = runTests({
      vscodeExecutablePath: target ? target.executable : undefined,
      extensionDevelopmentPath: extensionRoot,
      extensionTestsPath: path.join(__dirname, 'smoke-vsix-host.js'),
      extensionTestsEnv: {
        SMOKE_VSIX_EXTENSION_PATH: extensionRoot,
        SMOKE_VSIX_EXTENSION_VERSION: pkg.version,
        SMOKE_VSIX_EXTENSION_ID: `${pkg.publisher}.${pkg.name}`,
        SMOKE_VSIX_REPORT: reportPath,
      },
      launchArgs,
      stdout: log,
      stderr: log,
    });
    exitCode = await Promise.race([
      launches,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), options.timeout)),
    ]);
    if (exitCode === 'timeout') {
      check('host run finished', false,
        `no exit within ${options.timeout} ms — a Code.exe child may still be running`);
    }
  } catch (error) {
    check('host run finished', false, error instanceof Error ? error.message : String(error));
  } finally {
    await new Promise((resolve) => log.end(resolve));
  }

  // The probe's own report survives a non-zero exit and even a host crash,
  // which is why it is a file and not stdout.
  if (fs.existsSync(reportPath)) {
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      for (const entry of report.checks || []) check(entry.name, entry.ok, entry.detail);
    } catch (error) {
      check('host report is readable', false, error instanceof Error ? error.message : String(error));
    }
  } else {
    check('host report was written', false, 'the probe never ran — see the host log below');
  }

  if (exitCode !== 0) {
    check('host exited cleanly', false, `exit code ${exitCode === undefined ? 'unknown' : exitCode} (host output below)`);
    const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-12) : [];
    if (tail.length) {
      console.log('\n--- host.log (tail) ---');
      console.log(tail.join('\n'));
    }
  }
}

/**
 * Best-effort removal of the temp extraction.
 *
 * Windows keeps handles on the extracted folder for a moment after the Electron
 * host exits (and Defender scans the freshly written files), so an immediate
 * rmSync throws EPERM/EBUSY even when every assertion passed. A leftover folder
 * in %TEMP% is not a release gate: retry, then warn. Never let cleanup turn a
 * PASS into a crash — the report below has not been printed yet.
 */
async function removeTempDir(dir) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      return;
    } catch (error) {
      if (attempt === 6) {
        console.warn(`\nwarning: left the temp folder behind — ${dir} (${(error && error.code) || 'unknown'})`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
}

// ---------------------------------------------------------------------- main

async function main() {
  const vsixAbs = options.vsix ? path.resolve(options.vsix) : resolveVsix(ROOT);
  if (!vsixAbs || !fs.existsSync(vsixAbs)) {
    console.error(options.vsix ? `No such artifact: ${options.vsix}` : 'No *.vsix in the repo root — run npm run package:vsix first.');
    process.exitCode = 2;
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-code-smoke-'));
  console.log(`VSIX smoke — ${path.basename(vsixAbs)} (${mb(fs.statSync(vsixAbs).size)})`);

  try {
    const extracted = path.join(tmpRoot, 'extracted');
    const extraction = extract(vsixAbs, tmpRoot, extracted);
    const extensionRoot = path.join(extracted, 'extension');

    assertPayload(extensionRoot, extraction, vsixAbs);
    if (options.host) {
      await runHost(extensionRoot, tmpRoot);
    } else {
      section('host — skipped (--no-host)');
    }
  } catch (error) {
    check('smoke run completed', false, error instanceof Error ? error.message : String(error));
  } finally {
    if (options.keep) console.log(`\nKept temp folder: ${tmpRoot}`);
    else await removeTempDir(tmpRoot);
  }

  // Report. Section rows are markers, not assertions.
  let passed = 0;
  let failed = 0;
  for (const entry of results) {
    if (entry.name.startsWith('\u0000')) {
      console.log(`\n${entry.name.slice(1)}`);
      continue;
    }
    if (entry.ok) {
      passed++;
      console.log(`  ok    ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
    } else {
      failed++;
      console.log(`  FAIL  ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
    }
  }

  console.log(`\nRESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${passed} passed, ${failed} failed)`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('VSIX smoke crashed:', error);
  process.exitCode = 1;
});
