import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Regression guard for the load-time work (see CHANGELOG [Unreleased] → Performance).
 *
 * Two claims are easy to break silently, because nothing fails visibly:
 *
 *  1. the chat webview reports its own startup milestones, and the host logs
 *     them next to its `chat(resolve)` marks — if any link in that chain is
 *     dropped, the 2-second budget simply stops being measurable;
 *  2. the three message renderers reach mermaid through `utils/mermaidLazy`,
 *     not through a static import — a single static import puts ~600 KB of
 *     mermaid + d3 back in front of React mounting.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

const MESSAGES = 'src/shared/messages.ts';
const PERF_MARK_UTIL = 'src/webview-ui/src/utils/perfMark.ts';
const CONFIG_HANDLERS = 'src/webview/handlers/config.ts';
const HANDLER_TYPES = 'src/webview/handlers/types.ts';
const PROVIDER = 'src/webview/ChatViewProvider.ts';
const MERMAID_LAZY = 'src/webview-ui/src/utils/mermaidLazy.ts';
const RENDERERS = [
  'src/webview-ui/src/components/MessageList.tsx',
  'src/webview-ui/src/components/MarkdownRenderer.tsx',
  'src/webview-ui/src/components/TaskDetailPanel.tsx',
];

suite('startup perf telemetry artifacts', () => {
  test('the webview→host `perfMark` message is declared in the shared union', () => {
    const body = read(MESSAGES);
    assert.ok(
      /\|\s*\{\s*type:\s*'perfMark';\s*name:\s*string;\s*ms:\s*number\s*\}/.test(body),
      'WebviewToExtensionMessage must declare { type: «perfMark», name, ms }'
    );
  });

  test('the webview side posts it', () => {
    const body = read(PERF_MARK_UTIL);
    assert.ok(/postMessage\(\{\s*type:\s*'perfMark'/.test(body), 'perfMark.ts must post the perfMark message');
    assert.ok(/performance\.now\(\)/.test(body), 'marks must be measured with performance.now()');
    assert.ok(
      /export function markStartup\(/.test(body) && /export function markStartupAfterPaint\(/.test(body),
      'both exported helpers must stay available to the app'
    );
  });

  test('the host routes it to the provider and whitelists the member', () => {
    const handlers = read(CONFIG_HANDLERS);
    assert.ok(
      /perfMark:\s*async/.test(handlers) && /host\.reportWebviewPerf\(/.test(handlers),
      'a perfMark handler must call host.reportWebviewPerf'
    );
    const types = read(HANDLER_TYPES);
    const members = types.slice(types.indexOf('HOST_MEMBERS'));
    assert.ok(/['"]reportWebviewPerf['"]/.test(members), 'reportWebviewPerf must be in HOST_MEMBERS');
  });

  test('the provider logs the milestone on the host timeline', () => {
    const body = read(PROVIDER);
    assert.ok(/public reportWebviewPerf\(\s*name:\s*string,\s*ms:\s*number/.test(body), 'reportWebviewPerf must exist');
    assert.ok(/chat\(paint\)/.test(body), 'the milestone must be logged as chat(paint)');
    assert.ok(/_htmlPostedAt/.test(body), 'marks must be placed on the host timeline via _htmlPostedAt');
  });

  test('the composer and the bundle report their own milestones', () => {
    assert.ok(/markStartup\('bundle'\)/.test(read('src/webview-ui/src/index.tsx')), 'bundle mark missing');
    const inputBar = read('src/webview-ui/src/components/InputBar.tsx');
    assert.ok(/markStartupAfterPaint\('input-ready'\)/.test(inputBar), 'input-ready mark missing — it is the budget end');
  });
});

suite('lazy mermaid split artifacts', () => {
  test('mermaidLazy reaches the renderer through a dynamic import', () => {
    const body = read(MERMAID_LAZY);
    assert.ok(/import\(\s*['"]\.\.?\/.*mermaid/.test(body) || /import\(/.test(body), 'must load mermaid with import()');
    assert.ok(/hasMermaidBlock|renderMermaidBlocks/.test(body), 'the lazy door must expose its two entry points');
    assert.ok(/try\s*\{/.test(body), 'a failed chunk load must not reject into the render path');
  });

  test('the three renderers use the lazy door, never a static mermaid import', () => {
    for (const rel of RENDERERS) {
      const body = read(rel);
      assert.ok(
        /from '\.\.\/utils\/mermaidLazy'/.test(body),
        `${rel} must import renderMermaidBlocks from utils/mermaidLazy`
      );
      assert.ok(
        !/from '\.\.\/utils\/mermaid'/.test(body),
        `${rel} must not statically import utils/mermaid — that pulls the library back into webview.js`
      );
    }
  });
});

/**
 * The composer must not wait for the config round trip. `input-ready` is the end
 * of the 2-second budget, and it is emitted by the InputBar mount effect — so any
 * gate that keeps InputBar unmounted until `config` arrives pushes that mark out
 * by the whole config request/response (~550 ms measured).
 */
suite('composer before config', () => {
  const APP = 'src/webview-ui/src/App.tsx';

  /** The chat shell: the return that renders the composer, from its root element on. */
  function shell(): string {
    const body = read(APP);
    const i = body.indexOf('<div className="app chat-layout">');
    assert.ok(i >= 0, `${APP}: the chat shell root element is gone`);
    return body.slice(i);
  }

  test('the chat shell is never gated on a missing config', () => {
    assert.ok(
      !/if \(!config\)\s*\{/.test(read(APP)),
      'App.tsx must not early-return on !config — that hides the composer until the config message arrives'
    );
  });

  test('every config read in the chat shell tolerates a null config', () => {
    const body = shell();
    assert.ok(/<InputBar/.test(body), 'the composer must be rendered by the chat shell');
    // A bare `config.x` throws on the first paint now that the shell renders before config.
    // `config.modelCapabilities.tools` is excluded: it sits behind
    // `config?.modelCapabilities &&`, so TypeScript narrows it and it cannot throw.
    const bare = body.match(
      /\bconfig\.(configured|adoOrganizations|adoOrganizationId|adoOrganization|adoProject|isEditor|chatDensity|chatShowToolCalls|microservices)\b|config\.modelCapabilities\b(?!\.tools)/g
    );
    assert.strictEqual(
      bare,
      null,
      `unguarded config access in the chat shell: ${bare && bare.join(', ')}`
    );
  });

  test('the recovery UI survives, now gated on the watchdog', () => {
    const body = shell();
    assert.ok(
      /\{!config && startupSlow && \(/.test(body),
      'the startup-pending recovery banner must still be reachable when config never arrives'
    );
    assert.ok(
      /startup-pending-banner/.test(body),
      'the banner variant class keeps the notice out of the message list space'
    );
    assert.ok(
      /type: 'reloadWindow'/.test(body) && /type: 'getConfig'/.test(body),
      'both recovery actions (retry config, reload window) must remain wired'
    );
  });
});
