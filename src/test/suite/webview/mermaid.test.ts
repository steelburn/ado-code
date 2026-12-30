import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { makeScratchDir } from '../utils/scratchDir';
import { renderMarkdown } from '../../../webview/markdown';
import { WorkItemDetailPanel } from '../../../webview/WorkItemDetailPanel';
import { AgentSummaryPanel } from '../../../webview/AgentSummaryPanel';

/** Decode the HTML entities the panel escapes a field payload into. */
function decodeHtmlAttr(html: string): string {
  const m = html.match(/data-ado-raw="([^"]*)"/);
  if (!m) return '';
  return m[1].replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

/** The img-src directive of the panel CSP, or null when it is missing. */
function imgSrcOf(html: string): string | null {
  const m = html.match(/img-src[^;"]*/);
  return m ? m[0] : null;
}

suite('Mermaid Chart Rendering & Integration', () => {
  test('renderMarkdown preserves language class on code blocks including mermaid', () => {
    const input = '```mermaid\ngraph TD\n  A --> B\n```';
    const output = renderMarkdown(input);
    assert.ok(output.includes('<code class="language-mermaid">'), 'Output should contain language-mermaid class');
    assert.ok(output.includes('A --&gt; B') || output.includes('A --> B'), 'Output should contain diagram code');
  });

  test('renderMarkdown preserves other language classes', () => {
    const input = '```typescript\nconst x = 1;\n```';
    const output = renderMarkdown(input);
    assert.ok(output.includes('<code class="language-typescript">'), 'Output should contain language-typescript class');
  });

  // H3: the field HTML now leaves the host as TEXT in a data attribute and is
  // sanitised by DOMPurify in the webview (src/shared/sanitizeConfig.ts). The
  // mermaid fence conversion is the one transform that stays host-side.
  test('WorkItemDetailPanel renderAdoHtml carries mermaid fences for the webview sanitiser', () => {
    const input = '<p>Here is the diagram:</p>```mermaid\nflowchart LR\n  Start --> End\n```';
    const output = (WorkItemDetailPanel as any).renderAdoHtml(input);
    const decoded = decodeHtmlAttr(output);
    assert.ok(output.startsWith('<div class="ado-html" data-ado-raw="'), 'Field HTML must travel as an escaped attribute, not as live markup');
    assert.ok(!/<p>|<pre>/.test(output), 'Escaped payload must not contain live tags');
    assert.ok(decoded.includes('<pre><code class="language-mermaid">'), 'Payload should contain the mermaid code block');
    assert.ok(decoded.includes('flowchart LR'), 'Payload should preserve the diagram source');
  });

  test('WorkItemDetailPanel renderAdoHtml neutralises the classic bypass payloads', () => {
    const payloads = [
      '<svg/onload=alert(1)>',
      '<a href="javascript:alert(1)">x</a>',
      '<img src=x onerror=alert(1)>',
      '<iframe srcdoc="<script>alert(1)<\\/script>"></iframe>',
      '<base href="https://evil.example/">',
    ];
    for (const payload of payloads) {
      const out = (WorkItemDetailPanel as any).renderAdoHtml(payload);
      // Nothing of the payload reaches the page as markup: it is all escaped
      // into the attribute, and DOMPurify removes it when the panel inserts it.
      assert.ok(!/<(svg|a|img|iframe|base)[\s/>]/i.test(out), 'Payload must not survive as live markup: ' + payload);
      assert.ok(out.includes('data-ado-raw='), 'Payload must still be carried for sanitising: ' + payload);
    }
  });

  test('WorkItemDetailPanel renderHtml includes mermaid script and updated CSP', () => {
    const html = (WorkItemDetailPanel as any).renderHtml({
      workItemId: 1234,
      title: 'Test Work Item',
      type: 'Task',
      state: 'Active',
      stateColor: '#2196f3',
      assignedTo: 'Developer',
      creator: 'Lead',
      areaPath: 'Project\\Area',
      iterationPath: 'Project\\Iteration 1',
      createdDate: '2026-01-01',
      changedDate: '2026-01-02',
      description: '```mermaid\ngraph TD\n  A-->B\n```',
      acceptanceCriteria: '',
      tags: 'tag1;tag2',
      commentsHtml: '',
      bugFieldsHtml: '',
      mermaidScriptUri: 'vscode-webview-resource://test/mermaid.js',
      sanitizeScriptUri: 'vscode-webview-resource://test/sanitize.js',
      cspSource: 'vscode-webview-resource:',
    });

    assert.ok(html.includes('src="vscode-webview-resource://test/sanitize.js"'), 'HTML should load the DOMPurify bundle');
    assert.ok(html.includes('src="vscode-webview-resource://test/mermaid.js"'), 'HTML should include mermaid.js script');
    // H3: script-src is nonce-only and every script tag carries that nonce;
    // img-src keeps the inlined data: images and drops the http/https origins.
    const csp = html.match(/script-src[^"]*"/);
    assert.ok(csp, 'a script-src directive should be declared');
    assert.ok(!/'unsafe-inline'/.test(csp ? csp[0] : ''), 'script-src must not allow inline script');
    assert.ok(imgSrcOf(html) && !/img-src[^"]*https:/.test(html), 'img-src must not allow remote origins');
    assert.ok(imgSrcOf(html) && /img-src[^"]*data:/.test(html), 'img-src must keep inlined data: images');
    const nonceMatch = html.match(/script-src 'nonce-([A-Za-z0-9]+)'/);
    assert.ok(nonceMatch, 'script-src should carry a nonce');
    const nonce = nonceMatch ? nonceMatch[1] : '';
    const tags = html.match(/<script[^>]*>/g) || [];
    assert.ok(tags.length >= 3, 'expected the sanitiser, insert and mermaid script tags');
    for (const tag of tags) {
      assert.ok(tag.includes('nonce="' + nonce + '"'), 'every script tag must carry the CSP nonce: ' + tag);
    }
  });

  test('AgentSummaryPanel renderHtml includes mermaid script and updated CSP', () => {
    const mockWebview: any = {
      cspSource: 'vscode-webview-resource:',
      asWebviewUri: (uri: vscode.Uri) => uri.toString(),
    };
    const mockContext: any = {
      extensionUri: vscode.Uri.file('/mock/extension'),
    };
    const mockRun: any = {
      id: 'run-123',
      agent: 'claude',
      status: 'succeeded',
      startedAt: '2026-01-01T00:00:00Z',
      finishedAt: '2026-01-01T00:01:00Z',
    };

    const summary = '## Summary\n```mermaid\ngraph TD\n  X-->Y\n```';
    const html = (AgentSummaryPanel as any).renderHtml(mockRun, summary, mockWebview, mockContext);

    assert.ok(html.includes('mermaid.js'), 'HTML should reference mermaid.js');
    // H2: script-src is nonce-only — the summary is agent CLI output rendered as
    // HTML, so 'unsafe-inline' must be gone and the one script tag must carry the nonce.
    const csp = html.match(/script-src[^"]*"/);
    assert.ok(csp, 'a script-src directive should be declared');
    assert.ok(!/'unsafe-inline'/.test(csp ? csp[0] : ''), 'script-src must not allow inline script');
    assert.ok(/script-src 'nonce-[A-Za-z0-9]{16,}' vscode-webview-resource:/.test(html), 'script-src should allow script only by nonce');
    const nonce = html.match(/nonce-([A-Za-z0-9]+)/);
    assert.ok(nonce, 'the CSP should carry a nonce');
    assert.ok(html.includes(`<script nonce="${nonce ? nonce[1] : ''}" src=`), 'the mermaid script tag should carry the CSP nonce');
  });

  test('ensureXmlDeclaration prepends XML header when missing', async () => {
    const { ensureXmlDeclaration } = await import('../../../webview/svgExport');
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg"><g></g></svg>';
    const result = ensureXmlDeclaration(rawSvg);
    assert.ok(result.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), 'Should start with XML declaration');
    assert.ok(result.includes(rawSvg), 'Should preserve SVG content');
  });

  test('ensureXmlDeclaration keeps existing XML header intact', async () => {
    const { ensureXmlDeclaration } = await import('../../../webview/svgExport');
    const existing = '<?xml version="1.0" encoding="UTF-8"?>\n<svg></svg>';
    const result = ensureXmlDeclaration(existing);
    assert.strictEqual(result, existing);
  });

  test('promptAndSaveSvg writes file when user confirms save dialog', async () => {
    const { promptAndSaveSvg } = await import('../../../webview/svgExport');
    const origShowSaveDialog = vscode.window.showSaveDialog;

    const svgDir = makeScratchDir('ado-svg-');
    const tmpPath = path.join(svgDir, `test-diagram-${Date.now()}.svg`);
    const tmpUri = vscode.Uri.file(tmpPath);
    (vscode.window as any).showSaveDialog = async () => tmpUri;

    try {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
      const success = await promptAndSaveSvg(svg, 'my-diagram');

      assert.strictEqual(success, true, 'promptAndSaveSvg should return true on success');
      const data = await vscode.workspace.fs.readFile(tmpUri);
      const text = Buffer.from(data).toString('utf8');
      assert.ok(text.startsWith('<?xml'), 'Written content should include XML declaration');
      assert.ok(text.includes('<rect/>'), 'Written content should include SVG elements');
    } finally {
      (vscode.window as any).showSaveDialog = origShowSaveDialog;
      fs.rmSync(svgDir, { recursive: true, force: true });
    }
  });

  test('promptAndSaveSvg returns false when user cancels save dialog', async () => {
    const { promptAndSaveSvg } = await import('../../../webview/svgExport');
    const origShowSaveDialog = vscode.window.showSaveDialog;

    (vscode.window as any).showSaveDialog = async () => undefined;

    try {
      const svg = '<svg><path/></svg>';
      const success = await promptAndSaveSvg(svg, 'cancelled-diagram.svg');
      assert.strictEqual(success, false, 'promptAndSaveSvg should return false on cancellation');
    } finally {
      (vscode.window as any).showSaveDialog = origShowSaveDialog;
    }
  });

  test('AgentSummaryPanel registers onDidReceiveMessage handler for saveSvg', async () => {
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;
    let messageHandler: ((msg: any) => Promise<void>) | undefined;

    (vscode.window as any).createWebviewPanel = () => ({
      webview: {
        html: '',
        cspSource: 'vscode-webview-resource:',
        asWebviewUri: (uri: vscode.Uri) => uri.toString(),
        onDidReceiveMessage: (handler: any) => {
          messageHandler = handler;
        },
      },
      reveal: () => {},
      onDidDispose: () => {},
    });

    try {
      const mockContext: any = { extensionUri: vscode.Uri.file('/mock/extension') };
      const mockRun: any = { id: `test-run-${Date.now()}`, agent: 'claude', status: 'succeeded' };
      AgentSummaryPanel.show(mockContext, mockRun, '## Summary\n```mermaid\ngraph TD\nA-->B\n```');

      assert.ok(messageHandler, 'Should have registered onDidReceiveMessage handler');

      const origShowSaveDialog = vscode.window.showSaveDialog;
      let promptCalled = false;
      (vscode.window as any).showSaveDialog = async () => {
        promptCalled = true;
        return undefined;
      };
      try {
        await messageHandler!({ type: 'saveSvg', content: '<svg></svg>' });
        assert.strictEqual(promptCalled, true, 'saveSvg message should trigger save prompt');
      } finally {
        (vscode.window as any).showSaveDialog = origShowSaveDialog;
      }
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
    }
  });

  test('WorkItemDetailPanel registers onDidReceiveMessage handler for saveSvg', async () => {
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;
    let messageHandler: ((msg: any) => Promise<void>) | undefined;

    (vscode.window as any).createWebviewPanel = () => ({
      webview: {
        html: '',
        onDidReceiveMessage: (handler: any) => {
          messageHandler = handler;
        },
      },
      reveal: () => {},
      onDidDispose: () => {},
    });

    try {
      const mockContext: any = { extensionUri: vscode.Uri.file('/mock/extension') };
      const mockAdo: any = { getWorkItemWithDiscussion: async () => ({ detail: { fields: {} }, comments: [], creator: '' }) };
      WorkItemDetailPanel.show(mockContext, mockAdo, 9999);

      assert.ok(messageHandler, 'Should have registered onDidReceiveMessage handler');

      const origShowSaveDialog = vscode.window.showSaveDialog;
      let promptCalled = false;
      (vscode.window as any).showSaveDialog = async () => {
        promptCalled = true;
        return undefined;
      };
      try {
        await messageHandler!({ type: 'saveSvg', content: '<svg><rect/></svg>' });
        assert.strictEqual(promptCalled, true, 'saveSvg message should trigger save prompt in WorkItemDetailPanel');
      } finally {
        (vscode.window as any).showSaveDialog = origShowSaveDialog;
      }
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
    }
  });
});
