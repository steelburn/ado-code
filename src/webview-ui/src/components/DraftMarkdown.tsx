/**
 * DraftMarkdown — Markdown rendering for work-item draft text.
 *
 * Why a dedicated component instead of `MarkdownRenderer`: the chat renderer is
 * tuned for a transcript (large headings, generous margins, code highlighting
 * and Mermaid bootstrapping) and it deliberately keeps Markdown's "a single
 * newline is a space" rule. Draft text is different — it is what the model will
 * post to Azure DevOps, where an author's line breaks ARE meaningful:
 *
 *   - `breaks: true` keeps every newline the model wrote visible, so a numbered
 *     acceptance-criteria block does not collapse into one run-on paragraph.
 *   - GFM task syntax (`- [ ]` / `- [x]`) becomes ☐ / ☑ because the draft row is
 *     reviewed, not edited in place, and a static glyph reads better than a
 *     disabled checkbox.
 *   - Typography is scoped to `.drafts-md` so headings stay small inside a row.
 *
 * The output is sanitized with DOMPurify — draft text originates from the model
 * and from user edits, so it is untrusted HTML.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

const TASK_ITEM = /^(\s*)[-*+]\s+\[([ xX])\]\s+/gm;

/**
 * Normalize CRLF and turn GFM task markers into glyphs. Done before parsing so
 * the result stays a plain list item and survives sanitizing untouched.
 */
function normalizeDraftMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(TASK_ITEM, (_match, indent: string, mark: string) =>
      `${indent}- ${mark.toLowerCase() === 'x' ? '\u2611' : '\u2610'} `,
    );
}

/** Render Markdown to sanitized HTML. Exported for the editor preview. */
export function renderDraftMarkdown(text: string): string {
  if (!text.trim()) return '';
  const html = marked.parse(normalizeDraftMarkdown(text), {
    gfm: true,
    breaks: true,
    async: false,
  }) as string;
  return DOMPurify.sanitize(html);
}

interface DraftMarkdownProps {
  text: string;
  /** Clamp long bodies behind a "Show all" toggle (used in the review row). */
  collapsible?: boolean;
  /** Roughly how much body to show before clamping, in characters. */
  collapseAfter?: number;
  className?: string;
}

export const DraftMarkdown: React.FC<DraftMarkdownProps> = ({
  text,
  collapsible = false,
  collapseAfter = 420,
  className,
}) => {
  const html = useMemo(() => renderDraftMarkdown(text), [text]);
  const [expanded, setExpanded] = useState(false);

  // A body that grew (model edit, retry) must not stay clamped from a previous
  // smaller value, so reset the toggle whenever the text identity changes.
  useEffect(() => {
    setExpanded(false);
  }, [text]);

  const long = collapsible && text.length > collapseAfter;
  const clamped = long && !expanded;

  return (
    <div className={className}>
      <div
        className={clamped ? 'drafts-md drafts-md--clamped' : 'drafts-md'}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {long && (
        <button
          type="button"
          className="drafts-md__more"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
};

export default DraftMarkdown;
