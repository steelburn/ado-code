/**
 * Shared HTML-escaping + light markdown rendering for the static webview
 * panels (AgentSummaryPanel, AgentProgressPanel). Extracted from
 * AgentSummaryPanel so the live progress panel reuses the exact same
 * renderer for its completion view.
 *
 * NOTE: renderMarkdown escapes HTML FIRST, then applies markdown transforms,
 * so its output is safe to assign via innerHTML. Never innerHTML with raw
 * agent output — only with text that went through these helpers (or
 * textContent-based DOM building).
 */

import { isSafeLinkTarget } from '../shared/safeLink';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Render markdown-ish text to HTML (simple conversion). */
export function renderMarkdown(text: string): string {
  if (!text) return '<em>No summary</em>';

  let html = text;

  // Escape HTML entities first (except what we'll generate)
  html = html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Quotes too: the link transform below puts the target inside href="…",
    // so an unescaped quote ended the attribute and injected a handler.
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Code blocks (``` ... ```)
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const langClass = lang ? ` class="language-${lang}"` : '';
    return `<pre><code${langClass}>${code.trim()}</code></pre>`;
  });

  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Headers
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Bold and italic
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

  // Unordered lists
  html = html.replace(/^- (.+)$/gm, '<li>$1</li>');
  html = html.replace(/(<li>.*<\/li>\n?)+/g, (match) => `<ul>${match}</ul>`);

  // Links
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, target: string) =>
    // Only http/https/mailto survive; a rejected target keeps its label and
    // the URL as escaped plain text, never an anchor (src/shared/safeLink.ts).
    isSafeLinkTarget(target) ? `<a href="${target}">${label}</a>` : `${label} (${target})`);

  // Line breaks → paragraphs (double newline)
  html = html.replace(/\n\n+/g, '</p><p>');
  html = html.replace(/\n/g, '<br>');

  // Wrap in paragraph if not already wrapped
  if (!html.startsWith('<')) {
    html = `<p>${html}</p>`;
  }

  return html;
}
