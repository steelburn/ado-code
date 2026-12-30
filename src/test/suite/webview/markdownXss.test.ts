import * as assert from 'assert';
import * as vscode from 'vscode';
import { markdownToHtml } from '../../../ado/markdownToHtml';
import { escapeHtml, renderMarkdown } from '../../../webview/markdown';
import { isSafeLinkTarget } from '../../../shared/safeLink';
import { AgentProgressPanel } from '../../../webview/AgentProgressPanel';
import { AgentSummaryPanel } from '../../../webview/AgentSummaryPanel';
import { WorkItemDetailPanel } from '../../../webview/WorkItemDetailPanel';
import type { AgentRun } from '../../../agents/types';

// H2 — HTML the webview trusts.
//
// Two halves. First the converters: a link target is interpolated into
// href="…", so an unescaped quote ends the attribute and everything after it
// becomes markup; and a `javascript:` target was a live anchor. Both converters
// must produce plain text for a target that is not allowlisted, and the escape
// chain must cover & < > " ' (in that order — `&` first).
//
// Second the panels: every one of them used to declare script-src
// 'unsafe-inline', which makes the escaping above irrelevant because the
// payload can simply call alert() itself. A nonce per render and no
// 'unsafe-inline' is the part a test can pin down.

const quotingPayload = '[click](x" onmouseover="alert(1))';
const escapingPayload = `a & b < c > d " e ' f`;
const escapedChain = 'a &amp; b &lt; c &gt; d &quot; e &#39; f';

/**
 * An event handler in an *attribute* is the bug; the same text sitting in a text
 * node (escaped, as `onmouseover=&quot;`) is just a link that was refused, so
 * the check has to be anchored on a tag rather than on the word.
 */
function hasEventHandlerAttribute(html: string): boolean {
  // What follows the `=` has to be a real value: in the escaped text
  // `onmouseover=&quot;alert(1)&quot;` the next character is `&`, so this does
  // not match a link that was merely refused and printed.
  return /<\w[^>]*\son[a-z]+\s*=\s*[^&\s>]/i.test(html);
}

suite('H2 — markdown converters', () => {
  test('the escape chain covers & < > " \' in that order', () => {
    assert.strictEqual(escapeHtml(escapingPayload), escapedChain);
    assert.strictEqual(markdownToHtml(escapingPayload), `<p>${escapedChain}</p>`);
    assert.strictEqual(renderMarkdown(escapingPayload), `<p>${escapedChain}</p>`);
  });

  for (const [name, convert] of [
    ['markdownToHtml', markdownToHtml],
    ['renderMarkdown', renderMarkdown],
  ] as const) {
    test(`${name}: a quote in the target cannot close the href attribute`, () => {
      const html = convert(quotingPayload);
      assert.ok(!/<a\b/i.test(html), `an anchor was produced: ${html}`);
      assert.ok(!hasEventHandlerAttribute(html), `event handler survived: ${html}`);
      assert.ok(html.includes('&quot; onmouseover=&quot;'), `quote not escaped: ${html}`);
    });

    for (const target of [
      'javascript:alert(2)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      '//evil.example/x',
    ]) {
      test(`${name}: ${target.split(':')[0]} link is rendered as text, not an anchor`, () => {
        const html = convert(`[js](${target})`);
        assert.ok(!/<a\b/i.test(html), `anchor produced for ${target}: ${html}`);
        assert.ok(html.includes('js ('), `label lost: ${html}`);
      });
    }

    test(`${name}: an allowlisted target still renders an anchor`, () => {
      const html = convert('[ok](https://example.com/a?b=1&c=2)');
      assert.ok(html.includes('<a href="https://example.com/a?b=1&amp;c=2">ok</a>'), `Got: ${html}`);
      assert.ok(convert('[mail](mailto:a@b.c)').includes('href="mailto:a@b.c"'));
      assert.ok(convert('[rel](/path/to/x)').includes('href="/path/to/x"'));
    });

    test(`${name}: a label is escaped in its own right`, () => {
      const html = convert('["quoted" label](https://example.com)');
      assert.ok(html.includes('>&quot;quoted&quot; label</a>'), `Got: ${html}`);
    });
  }

  test('isSafeLinkTarget: scheme allowlist', () => {
    assert.strictEqual(isSafeLinkTarget('https://example.com/a?b=1'), true);
    assert.strictEqual(isSafeLinkTarget('http://example.com'), true);
    assert.strictEqual(isSafeLinkTarget('mailto:a@b.c'), true);
    assert.strictEqual(isSafeLinkTarget('/relative/path'), true);
    assert.strictEqual(isSafeLinkTarget('docs/readme.md'), true);

    assert.strictEqual(isSafeLinkTarget('javascript:alert(1)'), false);
    assert.strictEqual(isSafeLinkTarget('JavaScript:alert(1)'), false);
    assert.strictEqual(isSafeLinkTarget('vbscript:x'), false);
    assert.strictEqual(isSafeLinkTarget('data:text/html,<script>'), false);
    assert.strictEqual(isSafeLinkTarget('//evil.example/x'), false);
    assert.strictEqual(isSafeLinkTarget('java\tscript:x'), false);
    assert.strictEqual(isSafeLinkTarget('x" onmouseover="alert(1)'), false);
    assert.strictEqual(isSafeLinkTarget(''), false);
  });
});

/** The CSP meta tag's content — the first thing either panel emits in <head>. */
function cspOf(html: string): string {
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html);
  assert.ok(m, `no CSP meta tag in:\n${html.slice(0, 400)}`);
  return m![1];
}

function directiveOf(csp: string, name: string): string {
  const part = csp.split(';').map(s => s.trim()).find(s => s.startsWith(name + ' ') || s === name);
  assert.ok(part, `no ${name} directive in: ${csp}`);
  return part!;
}

function noncesOf(html: string): string[] {
  return (html.match(/<script\b[^>]*>/g) ?? []).map(tag => /nonce="([^"]*)"/.exec(tag)?.[1] ?? '');
}

function scriptCount(html: string): number {
  return (html.match(/<script\b[^>]*>/g) ?? []).length;
}

suite('H2 — panel CSP', () => {
  const webview = {
    cspSource: 'vscode-webview://test-source',
    asWebviewUri: (u: unknown) => u,
  } as unknown as vscode.Webview;

  const run: AgentRun = {
    id: 'run-1', agent: 'codex', workItemId: 42, status: 'failed',
    startedAt: '2024-01-01T00:00:00Z', finishedAt: '2024-01-01T00:01:00Z', sessionId: 's1',
  } as unknown as AgentRun;

  const context = { extensionUri: vscode.Uri.file('/ext') } as unknown as vscode.ExtensionContext;

  test('AgentProgressPanel: script-src is nonce-only, every script tag carries it', () => {
    const html = AgentProgressPanel.renderHtml(webview);
    const scriptSrc = directiveOf(cspOf(html), 'script-src');
    const nonce = /'nonce-([^']+)'/.exec(scriptSrc)?.[1];
    assert.ok(nonce, `script-src has no nonce: ${scriptSrc}`);
    assert.ok(!scriptSrc.includes('unsafe-inline'), `script-src allows inline: ${scriptSrc}`);
    assert.ok(scriptCount(html) > 0, 'the panel has no script tag at all');
    for (const n of noncesOf(html)) {
      assert.strictEqual(n, nonce, `a script tag is missing the CSP nonce: ${html.slice(0, 400)}`);
    }
  });

  test('AgentProgressPanel: every render gets a fresh nonce', () => {
    const nonceOf = (html: string) => /'nonce-([^']+)'/.exec(cspOf(html))?.[1];
    assert.notStrictEqual(nonceOf(AgentProgressPanel.renderHtml(webview)), nonceOf(AgentProgressPanel.renderHtml(webview)));
  });

  test('AgentSummaryPanel: the payload is text, and the only script carries the nonce', () => {
    const html = AgentSummaryPanel.renderHtml(run, quotingPayload, webview, context);
    assert.ok(!/<a\b/i.test(html), 'the summary produced an anchor');
    assert.ok(!hasEventHandlerAttribute(html), `event handler in the summary body: ${html.slice(0, 400)}`);
    assert.ok(html.includes('&quot; onmouseover=&quot;'), 'the quote was not escaped');

    const scriptSrc = directiveOf(cspOf(html), 'script-src');
    const nonce = /'nonce-([^']+)'/.exec(scriptSrc)?.[1];
    assert.ok(nonce, `script-src has no nonce: ${scriptSrc}`);
    assert.ok(!scriptSrc.includes('unsafe-inline'), `script-src allows inline: ${scriptSrc}`);
    const nonces = noncesOf(html);
    assert.strictEqual(nonces.length, 1, `expected exactly one script tag, got ${nonces.length}`);
    assert.strictEqual(nonces[0], nonce, 'the script tag does not carry the CSP nonce');
  });

  test('AgentSummaryPanel: img-src is data: only, not the whole web', () => {
    const imgSrc = directiveOf(cspOf(AgentSummaryPanel.renderHtml(run, 'ok', webview, context)), 'img-src');
    assert.ok(imgSrc.includes('data:'), `img-src lost data: — ${imgSrc}`);
    assert.ok(!/https?:/.test(imgSrc), `img-src allows remote images: ${imgSrc}`);
  });

  test('WorkItemDetailPanel: field HTML is carried as text and all three scripts are nonce-bound', () => {
    const html = WorkItemDetailPanel.renderHtml({
      workItemId: 7, title: 'T', type: 'Bug', state: 'New', stateColor: 'blue',
      assignedTo: 'a', creator: 'b', areaPath: 'x', iterationPath: 'y',
      createdDate: '2024-01-01T00:00:00Z', changedDate: '2024-01-01T00:00:00Z',
      description: quotingPayload, acceptanceCriteria: '', tags: '', commentsHtml: '',
      bugFieldsHtml: '', mermaidScriptUri: 'vscode-webview://test-source/mermaid.js',
      sanitizeScriptUri: 'vscode-webview://test-source/sanitize.js',
      cspSource: 'vscode-webview://test-source',
    });

    const scriptSrc = directiveOf(cspOf(html), 'script-src');
    const nonce = /'nonce-([^']+)'/.exec(scriptSrc)?.[1];
    assert.ok(nonce, `script-src has no nonce: ${scriptSrc}`);
    assert.ok(!scriptSrc.includes('unsafe-inline'), `script-src allows inline: ${scriptSrc}`);
    assert.ok(scriptCount(html) >= 3, `expected the sanitize, mermaid and bootstrap scripts, got ${scriptCount(html)}`);
    for (const n of noncesOf(html)) {
      assert.strictEqual(n, nonce, 'a script tag is missing the CSP nonce');
    }

    // The field payload must not be markup on the way in: it rides in an
    // attribute, escaped, and is only parsed by DOMPurify in the webview.
    assert.ok(html.includes('data-ado-raw="[click](x&quot; onmouseover=&quot;alert(1))"'), 'the raw carrier is not escaped');
    assert.ok(!hasEventHandlerAttribute(html), 'the payload reached the document unescaped');
  });
});
