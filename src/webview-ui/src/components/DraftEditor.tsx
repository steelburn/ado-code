/**
 * DraftEditor — the inline edit card for one queued work-item draft.
 *
 * Why a component and not a few inputs inside the row: the previous editor was
 * a stack of unlabelled `<input>`s in the row body, so the row lost its title,
 * the fields had no names and Markdown had to be typed blind. This card keeps
 * the editor's own state (the queue only needs to know which row is open) and
 * gives each field a label, a live character count, an auto-growing textarea
 * and — for the two long fields — a formatting bar plus a Write/Preview toggle
 * so the author sees exactly what ADO will store.
 *
 * Everything here is presentational: the patch shape and its trimming rules
 * mirror what the panel sent to `onUpdate` before (see `buildDraftPatch`).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DraftPatch, WorkItemDraft } from '../../../shared/draftQueue';
import { renderDraftMarkdown } from './DraftMarkdown';

export interface DraftEditState {
  title: string;
  workItemType: string;
  description: string;
  acceptanceCriteria: string;
  assignedTo: string;
  tags: string;
  parentWorkItemId: string;
}

export function toEditState(draft: WorkItemDraft): DraftEditState {
  return {
    title: draft.title,
    workItemType: draft.workItemType,
    description: draft.description ?? '',
    acceptanceCriteria: draft.acceptanceCriteria ?? '',
    assignedTo: draft.assignedTo ?? '',
    tags: draft.tags ?? '',
    parentWorkItemId: draft.parentWorkItemId ? String(draft.parentWorkItemId) : '',
  };
}

/**
 * Turn the editor state into the patch the host expects. Returns `null` when the
 * draft has no title — a work item without a title is not a draft.
 */
export function buildDraftPatch(edit: DraftEditState): DraftPatch | null {
  const title = edit.title.trim();
  if (!title) return null;
  const patch: DraftPatch = {
    title,
    workItemType: edit.workItemType.trim() || undefined,
    description: edit.description,
    acceptanceCriteria: edit.acceptanceCriteria,
    assignedTo: edit.assignedTo.trim() || undefined,
    tags: edit.tags.trim() || undefined,
  };
  if (edit.parentWorkItemId.trim()) {
    const parentId = Number(edit.parentWorkItemId);
    patch.parentWorkItemId = Number.isFinite(parentId) ? parentId : undefined;
  }
  return patch;
}

/* ── Markdown helpers ──────────────────────────────────────────────── */

type Format = 'bold' | 'italic' | 'code' | 'bullet' | 'check' | 'heading' | 'link';

interface FormatSpec {
  format: Format;
  label: string;
  title: string;
}

const FORMATS: FormatSpec[] = [
  { format: 'bold', label: 'B', title: 'Bold (Ctrl+B)' },
  { format: 'italic', label: 'I', title: 'Italic (Ctrl+I)' },
  { format: 'code', label: '</>', title: 'Inline code' },
  { format: 'bullet', label: '•', title: 'Bullet list' },
  { format: 'check', label: '☐', title: 'Checklist item' },
  { format: 'heading', label: 'H', title: 'Heading' },
  { format: 'link', label: 'Link', title: 'Link (Ctrl+K)' },
];

interface Selection {
  value: string;
  start: number;
  end: number;
}

const BULLET_PREFIX = /^\s*(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+\.\s+)?/;

/**
 * Apply one formatting action to a textarea value + selection, returning the
 * new value and where the caret should land. Pure so it can be unit-reasoned
 * about; the component only owns the DOM side.
 */
export function applyDraftFormat(
  value: string,
  selStart: number,
  selEnd: number,
  format: Format,
): Selection {
  const selected = value.slice(selStart, selEnd);
  const inline = (token: string, placeholder: string): Selection => {
    const body = selected || placeholder;
    const text = `${token}${body}${token}`;
    return {
      value: `${value.slice(0, selStart)}${text}${value.slice(selEnd)}`,
      start: selStart + token.length,
      end: selStart + token.length + body.length,
    };
  };

  switch (format) {
    case 'bold':
      return inline('**', 'bold text');
    case 'italic':
      return inline('*', 'italic text');
    case 'code':
      return inline('`', 'code');
    case 'link': {
      const body = selected || 'link text';
      const text = `[${body}](https://)`;
      const start = selStart + body.length + 3;
      return {
        value: `${value.slice(0, selStart)}${text}${value.slice(selEnd)}`,
        start,
        end: start + 'https://'.length,
      };
    }
    default: {
      // Block formats rewrite whole lines: expand the selection to line edges.
      const lineStart = selStart === 0 ? 0 : value.lastIndexOf('\n', selStart - 1) + 1;
      const found = value.indexOf('\n', selEnd);
      const lineEnd = found === -1 ? value.length : found;
      const block = value.slice(lineStart, lineEnd);
      const lines = block.split('\n');
      const formatted = lines
        .map((line) => {
          if (format === 'heading') return `## ${line.replace(/^#{1,6}\s+/, '')}`;
          const prefix = format === 'check' ? '- [ ] ' : '- ';
          return `${prefix}${line.replace(BULLET_PREFIX, '')}`;
        })
        .join('\n');
      return {
        value: `${value.slice(0, lineStart)}${formatted}${value.slice(lineEnd)}`,
        start: lineStart,
        end: lineStart + formatted.length,
      };
    }
  }
}

/* ── Markdown field ───────────────────────────────────────────────── */

interface MarkdownFieldProps {
  label: string;
  value: string;
  placeholder: string;
  minHeight: number;
  onChange: (value: string) => void;
}

const MarkdownField: React.FC<MarkdownFieldProps> = ({
  label,
  value,
  placeholder,
  minHeight,
  onChange,
}) => {
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const area = useRef<HTMLTextAreaElement | null>(null);
  const pending = useRef<{ start: number; end: number } | null>(null);

  const autosize = useCallback(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight + 2, 360)}px`;
  }, []);

  useEffect(() => {
    if (mode !== 'write') return;
    autosize();
  }, [autosize, mode, value]);

  // Restoring the caret has to wait for React to commit the new value.
  useEffect(() => {
    const element = area.current;
    if (!element || !pending.current) return;
    element.focus();
    element.setSelectionRange(pending.current.start, pending.current.end);
    pending.current = null;
  });

  const format = (kind: Format) => {
    const element = area.current;
    if (!element) return;
    const selStart = element.selectionStart ?? value.length;
    const selEnd = element.selectionEnd ?? value.length;
    const next = applyDraftFormat(value, selStart, selEnd, kind);
    pending.current = { start: next.start, end: next.end };
    onChange(next.value);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === 'b') {
      event.preventDefault();
      format('bold');
    } else if (key === 'i') {
      event.preventDefault();
      format('italic');
    } else if (key === 'k') {
      event.preventDefault();
      format('link');
    }
  };

  return (
    <div className="drafts-field drafts-field--wide">
      <div className="drafts-field__label">
        <span>{label}</span>
        <span className="drafts-field__count">{value.length} chars</span>
      </div>
      <div className="drafts-field__bar">
        {FORMATS.map((spec) => (
          <button
            key={spec.format}
            type="button"
            className="drafts-fmt"
            title={spec.title}
            aria-label={spec.title}
            onClick={() => format(spec.format)}
            disabled={mode !== 'write'}
          >
            {spec.label}
          </button>
        ))}
        <div className="drafts-seg" role="group" aria-label={`${label} mode`}>
          <button
            type="button"
            className={mode === 'write' ? 'drafts-seg__btn drafts-seg__btn--on' : 'drafts-seg__btn'}
            onClick={() => setMode('write')}
          >
            Write
          </button>
          <button
            type="button"
            className={mode === 'preview' ? 'drafts-seg__btn drafts-seg__btn--on' : 'drafts-seg__btn'}
            onClick={() => setMode('preview')}
          >
            Preview
          </button>
        </div>
      </div>
      {mode === 'write' ? (
        <textarea
          ref={area}
          className="drafts-textarea"
          style={{ minHeight }}
          value={value}
          placeholder={placeholder}
          aria-label={label}
          spellCheck
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
      ) : (
        <div
          className="drafts-preview"
          style={{ minHeight }}
          // Rendered by `renderDraftMarkdown`, which sanitizes with DOMPurify.
          dangerouslySetInnerHTML={{ __html: renderDraftMarkdown(value) }}
        />
      )}
    </div>
  );
};

/* ── Editor card ──────────────────────────────────────────────────── */

interface DraftEditorProps {
  draft: WorkItemDraft;
  onSave: (patch: DraftPatch) => void;
  onCancel: () => void;
}

export const DraftEditor: React.FC<DraftEditorProps> = ({ draft, onSave, onCancel }) => {
  const [form, setForm] = useState<DraftEditState>(() => toEditState(draft));
  const patch = buildDraftPatch(form);

  const set = <K extends keyof DraftEditState>(key: K, value: DraftEditState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const save = () => {
    const next = buildDraftPatch(form);
    if (next) onSave(next);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save();
    }
  };

  return (
    <div className="drafts-editor" onKeyDown={onKeyDown}>
      <div className="drafts-editor__head">
        <span>Edit draft</span>
        <span className="drafts-counts">{draft.id}</span>
      </div>

      <div className="drafts-field drafts-field--wide">
        <div className="drafts-field__label">
          <span>Title</span>
          <span className="drafts-field__count">{form.title.trim().length} chars</span>
        </div>
        <input
          className="drafts-input drafts-textarea--title"
          value={form.title}
          placeholder="Work item title"
          aria-label="Title"
          onChange={(event) => set('title', event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              save();
            }
          }}
        />
      </div>

      <div className="drafts-editor__grid drafts-editor__grid--three">
        <div className="drafts-field">
          <div className="drafts-field__label"><span>Type</span></div>
          <input
            className="drafts-input"
            value={form.workItemType}
            placeholder="Task"
            aria-label="Work item type"
            onChange={(event) => set('workItemType', event.target.value)}
          />
        </div>
        <div className="drafts-field">
          <div className="drafts-field__label"><span>Parent #</span></div>
          <input
            className="drafts-input"
            value={form.parentWorkItemId}
            placeholder="none"
            inputMode="numeric"
            aria-label="Parent work item id"
            onChange={(event) => set('parentWorkItemId', event.target.value)}
          />
        </div>
        <div className="drafts-field">
          <div className="drafts-field__label"><span>Tags</span></div>
          <input
            className="drafts-input"
            value={form.tags}
            placeholder="semicolon;separated"
            aria-label="Tags"
            onChange={(event) => set('tags', event.target.value)}
          />
        </div>
      </div>

      <div className="drafts-field drafts-field--wide">
        <div className="drafts-field__label"><span>Assigned to</span></div>
        <input
          className="drafts-input"
          value={form.assignedTo}
          placeholder="Unassigned"
          aria-label="Assigned to"
          onChange={(event) => set('assignedTo', event.target.value)}
        />
      </div>

      <MarkdownField
        label="Description"
        value={form.description}
        placeholder="Markdown — **bold**, - lists, ```code``` …"
        minHeight={84}
        onChange={(value) => set('description', value)}
      />

      <MarkdownField
        label="Acceptance criteria"
        value={form.acceptanceCriteria}
        placeholder={'- [ ] first checkable outcome\n- [ ] second outcome'}
        minHeight={72}
        onChange={(value) => set('acceptanceCriteria', value)}
      />

      <div className="drafts-editor__footer">
        <button type="button" className="drafts-btn drafts-btn--primary" onClick={save} disabled={!patch}>
          Save draft
        </button>
        <button
          type="button"
          className="drafts-btn"
          onClick={() => setForm(toEditState(draft))}
          title="Discard your edits and reload the queued values"
        >
          Reset
        </button>
        <button type="button" className="drafts-btn drafts-btn--danger" onClick={onCancel}>
          Cancel
        </button>
        <span className="drafts-hint">Ctrl+Enter saves · Esc cancels · Ctrl+B / Ctrl+I / Ctrl+K format</span>
      </div>
    </div>
  );
};

export default DraftEditor;
