import * as vscode from 'vscode';
import { AdoClient } from '../ado/client';
import { ActiveOrg, foreignWorkItemMessage, getActiveOrg, getSettings } from '../config/settings';
import { getNonce } from './webviewHtml';
import { promptAndSaveSvg } from './svgExport';

/**
 * Webview panel that shows full work item details in the main editor area.
 * Rendered as a read-only markdown document with nicely formatted sections.
 */
/** The organization a work item detail panel belongs to. */
export interface WorkItemDetailOrgRef {
  orgId?: string;
  orgName?: string;
}

export class WorkItemDetailPanel {
  /**
   * Open the detail panel. `ref` names the organization the work item was
   * read from — it is re-checked before rendering (a panel opened before an
   * organization switch must not render, or write to, the new organization)
   * and it is part of the tab title, because an "ADO-1234" tab is otherwise
   * ambiguous the moment a second organization is configured.
   */
  public static show(
    context: vscode.ExtensionContext,
    ado: AdoClient,
    workItemId: number,
    ref?: WorkItemDetailOrgRef,
  ): void {
    const orgSuffix = ref?.orgName ? ` · ${ref.orgName}` : '';
    const panel = vscode.window.createWebviewPanel(
      'adoCode.workItemDetail',
      `ADO-${workItemId}${orgSuffix}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [context.extensionUri],
      }
    );

    panel.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type === 'saveSvg' && typeof msg.content === 'string') {
        await promptAndSaveSvg(msg.content, msg.defaultName);
      }
    });

    panel.webview.html = WorkItemDetailPanel.loadingHtml(workItemId);

    // Fetch and render
    WorkItemDetailPanel.fetchAndRender(context, ado, workItemId, panel, ref);
  }

  private static async fetchAndRender(
    context: vscode.ExtensionContext,
    ado: AdoClient,
    workItemId: number,
    panel: vscode.WebviewPanel,
    ref?: WorkItemDetailOrgRef,
  ): Promise<void> {
    const settings = getSettings();
    const active: ActiveOrg = getActiveOrg(context, settings);
    if (!active.name || !active.project || !active.pat) {
      panel.webview.html = WorkItemDetailPanel.errorHtml(
        active.error || 'Configure organization, project and PAT first.');
      return;
    }
    // The panel was opened for ONE organization. If the workspace has moved
    // on, say so instead of rendering (and acting on) another org's item.
    const refusal = foreignWorkItemMessage(ref, active, workItemId);
    if (refusal) {
      panel.webview.html = WorkItemDetailPanel.errorHtml(
        `Refused: ${refusal}`);
      return;
    }

    try {
      const { detail, comments, creator } = await ado.getWorkItemWithDiscussion(active.project, workItemId);
      const f = detail.fields;

      const state = f['System.State'] ?? '';
      const type = f['System.WorkItemType'] ?? '';
      const title = f['System.Title'] ?? '';
      const assignedTo = f['System.AssignedTo']?.displayName ?? '—';
      const areaPath = f['System.AreaPath'] ?? '—';
      const iterationPath = f['System.IterationPath'] ?? '—';
      const createdDate = f['System.CreatedDate'] ?? '';
      const changedDate = f['System.ChangedDate'] ?? '';
      const description = f['System.Description'] ?? '';
      const ac = f['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? '';
      const tags = f['System.Tags'] ?? '';
      const reproSteps = f['Microsoft.VSTS.TCM.ReproSteps'] ?? '';
      const systemInfo = f['Microsoft.VSTS.TCM.SystemInfo'] ?? '';

      // Inline ADO attachment images (<img src=...> to the attachment
      // endpoint) as data: URLs — the raw URLs need auth the webview can't
      // attach, so without this they render as broken images.
      const [descResolved, acResolved, reproResolved, sysResolved] = await Promise.all([
        ado.resolveImagesInHtml(description),
        ado.resolveImagesInHtml(ac),
        ado.resolveImagesInHtml(reproSteps),
        ado.resolveImagesInHtml(systemInfo),
      ]);
      const commentsResolved = await Promise.all(comments.map(async c => ({
        ...c,
        text: await ado.resolveImagesInHtml(c.text),
      })));

      // State color
      const stateColor = state === 'Done' || state === 'Closed'
        ? '#4caf50'
        : state === 'Active'
        ? '#2196f3'
        : '#ff9800';

      // Build comments HTML
      let commentsHtml = '';
      if (commentsResolved.length > 0) {
        const commentItems = commentsResolved.map(c => `
          <div class="comment">
            <div class="comment-header">
              <span class="comment-author">${WorkItemDetailPanel.escapeHtml(c.createdBy.displayName)}</span>
              <span class="comment-date">${WorkItemDetailPanel.formatDate(c.createdDate)}</span>
            </div>
            <div class="comment-body">${WorkItemDetailPanel.renderAdoHtml(c.text)}</div>
          </div>
        `).join('');
        commentsHtml = `
          <div class="section">
            <h2>Discussion (${comments.length})</h2>
            ${commentItems}
          </div>
        `;
      }

      // Bug-specific fields
      let bugFieldsHtml = '';
      if (reproSteps || systemInfo) {
        bugFieldsHtml = `
          <div class="section">
            <h2>Bug Details</h2>
            ${reproSteps ? `<h3>Repro Steps</h3><div class="field-content">${WorkItemDetailPanel.renderAdoHtml(reproResolved)}</div>` : ''}
            ${systemInfo ? `<h3>System Info</h3><div class="field-content">${WorkItemDetailPanel.renderAdoHtml(sysResolved)}</div>` : ''}
          </div>
        `;
      }

      const mermaidScriptUri = panel.webview.asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, 'webview-ui-dist', 'mermaid.js')
      );

      // DOMPurify as its own tiny bundle: the field HTML is sanitised in the
      // webview against src/shared/sanitizeConfig.ts, never by a regex here.
      const sanitizeScriptUri = panel.webview.asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, 'webview-ui-dist', 'sanitize.js')
      );

      panel.webview.html = WorkItemDetailPanel.renderHtml({
        workItemId,
        title,
        type,
        state,
        stateColor,
        assignedTo,
        creator: creator?.displayName ?? '—',
        areaPath,
        iterationPath,
        createdDate,
        changedDate,
        description: descResolved,
        acceptanceCriteria: acResolved,
        tags,
        commentsHtml,
        bugFieldsHtml,
        mermaidScriptUri: mermaidScriptUri.toString(),
        sanitizeScriptUri: sanitizeScriptUri.toString(),
        cspSource: panel.webview.cspSource,
        orgName: active.name || ref?.orgName || '',
      });

      // Update tab title with type AND organization — two configured
      // organizations are otherwise indistinguishable in the tab strip.
      panel.title = active.name ? `${type} #${workItemId} · ${active.name}` : `${type} #${workItemId}`;
    } catch (err) {
      panel.webview.html = WorkItemDetailPanel.errorHtml(
        `Failed to load ADO-${workItemId}: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  static renderHtml(d: {
    workItemId: number; title: string; type: string; state: string; stateColor: string;
    assignedTo: string; creator: string; areaPath: string; iterationPath: string;
    createdDate: string; changedDate: string; description: string;
    acceptanceCriteria: string; tags: string; commentsHtml: string; bugFieldsHtml: string;
    mermaidScriptUri: string; sanitizeScriptUri: string; cspSource: string;
    orgName?: string;
  }): string {
    // Fresh per render: script-src below is nonce-only, and the three script
    // tags (DOMPurify bundle, the insert script, mermaid) all carry it.
    const nonce = getNonce();

    const descHtml = d.description ? WorkItemDetailPanel.renderAdoHtml(d.description) : '<em>No description</em>';
    const acHtml = d.acceptanceCriteria ? WorkItemDetailPanel.renderAdoHtml(d.acceptanceCriteria) : '<em>None</em>';
    const tagsHtml = d.tags
      ? d.tags.split(';').map(t => `<span class="tag">${WorkItemDetailPanel.escapeHtml(t.trim())}</span>`).join(' ')
      : '<em>None</em>';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <!-- Allow inline data: images (ADO attachment screenshots are inlined as
       data URLs by resolveImagesInHtml) plus plain https fallbacks, and mermaid script/styles. -->
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${d.cspSource}; style-src 'unsafe-inline' ${d.cspSource}; script-src 'nonce-${nonce}' ${d.cspSource};">
  <title>ADO-${d.workItemId}${d.orgName ? ` · ${WorkItemDetailPanel.escapeHtml(d.orgName)}` : ''}</title>
  <style>
    body {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
      font-size: var(--vscode-font-size, 14px);
      color: var(--vscode-foreground, #ccc);
      background: var(--vscode-editor-background, #1e1e1e);
      padding: 24px 32px;
      max-width: 900px;
      margin: 0 auto;
      line-height: 1.6;
    }
    h1 { margin: 0 0 4px 0; font-size: 1.5em; }
    h2 { font-size: 1.15em; margin: 24px 0 8px 0; border-bottom: 1px solid var(--vscode-widget-border, #333); padding-bottom: 4px; }
    h3 { font-size: 1em; margin: 12px 0 4px 0; color: var(--vscode-descriptionForeground, #999); }
    .header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; flex-wrap: wrap; }
    .id { color: var(--vscode-descriptionForeground, #999); font-size: 0.9em; }
    .type { color: var(--vscode-descriptionForeground, #999); font-size: 0.85em; }
    .state {
      display: inline-block;
      padding: 2px 10px;
      border-radius: 12px;
      font-size: 0.82em;
      font-weight: 600;
      color: #fff;
      background: ${d.stateColor};
    }
    .meta { display: grid; grid-template-columns: 140px 1fr; gap: 4px 12px; margin: 12px 0; font-size: 0.9em; }
    .meta-label { color: var(--vscode-descriptionForeground, #999); text-align: right; }
    .section { margin: 20px 0; }
    .field-content { margin: 4px 0 12px 0; }
    /* Field HTML carries no style attribute any more (the sanitiser forbids
       it), so the table and image presentation it used to get from injected
       inline styles lives here. */
    .ado-html img { max-width: 100%; height: auto; border-radius: 4px; margin: 4px 0; display: block; }
    .ado-html table { border-collapse: collapse; width: 100%; margin: 8px 0; }
    .ado-html th, .ado-html td {
      border: 1px solid var(--vscode-widget-border, #333);
      padding: 6px 10px;
      text-align: left;
    }
    .ado-html th { background: var(--vscode-sideBar-background, #252526); }
    .tag {
      display: inline-block;
      padding: 1px 8px;
      margin: 2px 4px 2px 0;
      border-radius: 4px;
      font-size: 0.82em;
      background: var(--vscode-badge-background, #333);
      color: var(--vscode-badge-foreground, #ccc);
    }
    .comment {
      margin: 8px 0;
      padding: 8px 12px;
      border-left: 3px solid var(--vscode-widget-border, #333);
      background: var(--vscode.sideBarBackground, #252526);
      border-radius: 0 4px 4px 0;
    }
    .comment-header { display: flex; justify-content: space-between; margin-bottom: 4px; }
    .comment-author { font-weight: 600; font-size: 0.9em; }
    .comment-date { color: var(--vscode-descriptionForeground, #999); font-size: 0.82em; }
    .comment-body { font-size: 0.92em; }
    code {
      background: var(--vscode-textCodeBlock-background, #2d2d2d);
      padding: 1px 5px;
      border-radius: 3px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 0.9em;
    }
    pre {
      background: var(--vscode-textCodeBlock-background, #2d2d2d);
      padding: 12px;
      border-radius: 6px;
      overflow-x: auto;
      font-size: 0.88em;
    }
    pre code { padding: 0; background: none; }
    a { color: var(--vscode-textLink-foreground, #3794ff); }
    em { color: var(--vscode-descriptionForeground, #999); }
  </style>
</head>
<body>
  <div class="header">
    <span class="type">${WorkItemDetailPanel.escapeHtml(d.type)}</span>
    <span class="id">#${d.workItemId}${d.orgName ? ` · ${WorkItemDetailPanel.escapeHtml(d.orgName)}` : ''}</span>
    <span class="state">${WorkItemDetailPanel.escapeHtml(d.state)}</span>
  </div>
  <h1>${WorkItemDetailPanel.escapeHtml(d.title)}</h1>

  <div class="meta">
    <span class="meta-label">Assigned To</span><span>${WorkItemDetailPanel.escapeHtml(d.assignedTo)}</span>
    <span class="meta-label">Created By</span><span>${WorkItemDetailPanel.escapeHtml(d.creator)}</span>
    <span class="meta-label">Area Path</span><span>${WorkItemDetailPanel.escapeHtml(d.areaPath)}</span>
    <span class="meta-label">Iteration</span><span>${WorkItemDetailPanel.escapeHtml(d.iterationPath)}</span>
    <span class="meta-label">Created</span><span>${WorkItemDetailPanel.formatDate(d.createdDate)}</span>
    <span class="meta-label">Changed</span><span>${WorkItemDetailPanel.formatDate(d.changedDate)}</span>
    <span class="meta-label">Tags</span><span>${tagsHtml}</span>
  </div>

  <div class="section">
    <h2>Description</h2>
    <div class="field-content">${descHtml}</div>
  </div>

  <div class="section">
    <h2>Acceptance Criteria</h2>
    <div class="field-content">${acHtml}</div>
  </div>

  ${d.bugFieldsHtml}

  ${d.commentsHtml}
  <!-- Field HTML arrives escaped in a data attribute; sanitise it here, in the
       page, with DOMPurify, and only then let it into the DOM. -->
  <script nonce="${nonce}" src="${d.sanitizeScriptUri}"></script>
  <script nonce="${nonce}">
    (function () {
      var sanitize = window.adoSanitize;
      var hosts = document.querySelectorAll('[data-ado-raw]');
      for (var i = 0; i < hosts.length; i++) {
        var el = hosts[i];
        var raw = el.getAttribute('data-ado-raw') || '';
        el.removeAttribute('data-ado-raw');
        // No sanitiser = the bundle did not load: show the text, never the markup.
        if (typeof sanitize !== 'function') { el.textContent = raw; continue; }
        el.innerHTML = sanitize(raw);
      }
    })();
  </script>
  <script nonce="${nonce}" src="${d.mermaidScriptUri}"></script>
</body>
</html>`;
  }

  private static loadingHtml(workItemId: number): string {
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);
display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}
.loading{color:var(--vscode-descriptionForeground);font-size:1.1em;}
</style></head><body><div class="loading">Loading ADO-${workItemId}…</div></body></html>`;
  }

  private static errorHtml(message: string): string {
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);
display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}
.error{color:var(--vscode-errorForeground,#f44);font-size:1.1em;}
</style></head><body><div class="error">${WorkItemDetailPanel.escapeHtml(message)}</div></body></html>`;
  }

  /**
   * Carry ADO field HTML into the panel for sanitising.
   *
   * There is no regex sanitiser here any more, and the reason matters: a regex
   * cannot sanitise HTML. The handler rule required leading whitespace, so
   * <svg/onload=...> passed untouched; no scheme was checked, so
   * <a href="javascript:..."> became a live link; a '>' inside a quoted
   * attribute ended a tag for the stripper and not for the parser; and
   * <base>/<form action>/<link> were only partly covered. All of that is now
   * DOMPurify's job, in the webview, against src/shared/sanitizeConfig.ts.
   *
   * The field text therefore leaves the host as TEXT: HTML-escaped into a data
   * attribute, so no field content can close the attribute, end a tag or open a
   * template. The panel's inline script removes the attribute and replaces the
   * element's content with adoSanitize(that text).
   *
   * The one transform kept is the mermaid fence: a markdown feature of the
   * field text rather than a security measure. It runs before sanitising, and
   * its code content is escaped, so a fence cannot smuggle markup either.
   */
  private static renderAdoHtml(text: string): string {
    if (!text) return '';
    const withFences = text.replace(/```mermaid\s*\n([\s\S]*?)```/gi, (_match, code) =>
      `<pre><code class="language-mermaid">${WorkItemDetailPanel.escapeHtml(String(code).trim())}</code></pre>`);
    return `<div class="ado-html" data-ado-raw="${WorkItemDetailPanel.escapeHtml(withFences)}"></div>`;
  }

  private static escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private static formatDate(dateStr?: string): string {
    if (!dateStr) return '—';
    try {
      return new Date(dateStr).toLocaleDateString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
    } catch {
      return dateStr;
    }
  }
}
