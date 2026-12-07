/**
 * DraftQueuePanel — review queue for drafted work items.
 *
 * Why this exists: `create_work_item` used to write a staging Markdown file,
 * open it and wait for one confirmation card per item, so a turn that drafted
 * several items forced the user to approve them in the order the model produced
 * them. Rows now accumulate here instead: any subset can be accepted, rejected,
 * edited or retried in ANY order, and bulk actions apply to a selection.
 *
 * The panel is deliberately dumb about ADO: the host owns the queue, the claim
 * state and the one-at-a-time ADO writes, so a row that is `creating` cannot be
 * edited or rejected from here either.
 *
 * Presentation lives in `styles/drafts.css` (class names, no inline style
 * objects) and each row body is rendered through `DraftMarkdown`, so the text
 * the model authored is shown the way ADO will store it: real Markdown, real
 * newlines, real lists. Editing opens `DraftEditor` instead of a stack of bare
 * inputs.
 */
import React, { useCallback, useMemo, useState } from 'react';
import type { DraftPatch, WorkItemDraft, WorkItemDraftStatus } from '../../../shared/draftQueue';
import { DraftEditor } from './DraftEditor';
import { DraftMarkdown } from './DraftMarkdown';
import '../styles/drafts.css';

export type DraftQueueBulkAction =
  | 'accept' | 'reject' | 'undo' | 'finalize' | 'retry' | 'clearCreated';

export interface DraftQueuePanelProps {
  drafts: WorkItemDraft[];
  onAction: (action: DraftQueueBulkAction, ids: string[]) => void;
  /** Controlled selection — the page owns it so it survives a reload. */
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  onUpdate: (id: string, patch: DraftPatch) => void;
  onDismiss: () => void;
  /**
   * Render as a full page: no collapse toggle and no Hide button, because a page
   * IS the queue and there is nothing to hide.
   */
  standalone?: boolean;
}

const STATUS_LABEL: Record<WorkItemDraftStatus, string> = {
  pending: 'pending',
  accepted: 'accepted',
  rejected: 'rejected',
  blocked: 'waiting…',
  creating: 'creating…',
  created: 'created',
  failed: 'failed',
};

const STATUS_COLOR: Record<WorkItemDraftStatus, string> = {
  pending: 'var(--vscode-descriptionForeground)',
  accepted: 'var(--vscode-testing-iconQueued, #d29922)',
  rejected: 'var(--vscode-disabledForeground, #8b949e)',
  blocked: 'var(--vscode-testing-iconQueued, #d29922)',
  creating: 'var(--vscode-progressBar-background)',
  created: 'var(--vscode-testing-iconPassed, #3fb950)',
  failed: 'var(--vscode-errorForeground)',
};

/** A staged decision — reversible until the queue is finalized. */
const isDecided = (draft: WorkItemDraft): boolean =>
  draft.status === 'accepted' || draft.status === 'rejected';

/** Only pending/failed rows can be selected — in-flight and created rows are fixed. */
const isSelectable = (draft: WorkItemDraft): boolean =>
  draft.status !== 'creating' && draft.status !== 'created';

/** Rows a bulk accept/reject/undo may still touch. */
const isOpen = (draft: WorkItemDraft): boolean =>
  draft.status !== 'creating' && draft.status !== 'created';

const isUndecided = (draft: WorkItemDraft): boolean =>
  draft.status === 'pending' || draft.status === 'failed';

export const DraftQueuePanel: React.FC<DraftQueuePanelProps> = ({
  drafts, onAction, onUpdate, onDismiss, standalone = false, selectedIds, onSelectionChange,
}) => {
  const [internalSelected, setInternalSelected] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const counts = useMemo(() => {
    const result = {
      pending: 0, accepted: 0, rejected: 0, blocked: 0, creating: 0, created: 0, failed: 0,
    };
    for (const draft of drafts) result[draft.status] += 1;
    return result;
  }, [drafts]);

  const selected = useMemo(
    () => (selectedIds ? new Set(selectedIds) : internalSelected),
    [selectedIds, internalSelected],
  );

  const setSelected = useCallback(
    (next: Set<string> | ((current: Set<string>) => Set<string>)) => {
      const resolved = typeof next === 'function' ? next(selected) : next;
      if (!selectedIds) setInternalSelected(resolved);
      onSelectionChange?.([...resolved]);
    },
    [selected, selectedIds, onSelectionChange],
  );

  const selectableIds = useMemo(
    () => drafts.filter(isSelectable).map((draft) => draft.id),
    [drafts],
  );

  const liveSelection = useMemo(
    () => selectableIds.filter((id) => selected.has(id)),
    [selectableIds, selected],
  );

  const undecidedIds = useMemo(
    () => drafts.filter(isUndecided).map((draft) => draft.id),
    [drafts],
  );

  /** The selection split by what an action may still do to it. */
  const partition = useMemo(() => {
    const byId = new Map(drafts.map((draft) => [draft.id, draft] as const));
    const undecided: string[] = [];
    const decided: string[] = [];
    for (const id of liveSelection) {
      const draft = byId.get(id);
      if (!draft || !isOpen(draft)) continue;
      (isDecided(draft) ? decided : undecided).push(id);
    }
    return { undecided, decided };
  }, [drafts, liveSelection]);

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected(() => (liveSelection.length === selectableIds.length ? new Set() : new Set(selectableIds)));
  };

  const run = (action: DraftQueueBulkAction, ids: string[]) => {
    if (ids.length === 0 && action !== 'finalize') return;
    onAction(action, ids);
    if (action !== 'clearCreated') setSelected(new Set());
  };

  const startEdit = (draft: WorkItemDraft) => setEditingId(draft.id);

  const saveEdit = (id: string, patch: DraftPatch) => {
    onUpdate(id, patch);
    setEditingId(null);
  };

  const commitCount = counts.accepted + counts.rejected + counts.blocked;

  /* ── Empty queue: only reachable after an explicit reveal ────────── */
  if (drafts.length === 0) {
    return (
      <div className={standalone ? 'drafts-panel' : 'drafts-panel drafts-panel--inline'}>
        <div className="drafts-header">
          <span className="drafts-header-title">Work item drafts</span>
          <span className="drafts-pill" style={{ color: STATUS_COLOR.pending }}>
            <span className="drafts-pill__dot" />
            empty
          </span>
          <span className="drafts-spacer" />
          {!standalone && (
            <button type="button" className="drafts-btn" onClick={onDismiss}>Hide</button>
          )}
        </div>
        <div className="drafts-empty">
          Nothing queued yet. Rows appear here when the model calls <code>create_work_item</code> or
          proposes a task breakdown — then accept, reject, edit or retry them in any order.
        </div>
      </div>
    );
  }

  return (
    <div className={standalone ? 'drafts-panel' : 'drafts-panel drafts-panel--inline'}>
      {/* ── Header: identity, live counts, queue-level exits ─────────── */}
      <div className="drafts-header">
        {!standalone && (
          <button
            type="button"
            className="drafts-btn drafts-btn--icon"
            onClick={() => setCollapsed((value) => !value)}
            title={collapsed ? 'Expand the draft queue' : 'Collapse the draft queue'}
            aria-expanded={!collapsed}
          >
            {collapsed ? '▸' : '▾'}
          </button>
        )}
        <span className="drafts-header-title">Work item drafts</span>
        <div className="drafts-counts">
          {counts.creating > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.creating }}>
              <span className="drafts-pill__dot" />
              {counts.creating} creating
            </span>
          )}
          <span className="drafts-pill" style={{ color: STATUS_COLOR.pending }}>
            <span className="drafts-pill__dot" />
            {counts.pending} pending
          </span>
          {counts.accepted > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.accepted }}>
              <span className="drafts-pill__dot" />
              {counts.accepted} accepted
            </span>
          )}
          {counts.rejected > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.rejected }}>
              <span className="drafts-pill__dot" />
              {counts.rejected} rejected
            </span>
          )}
          {counts.blocked > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.blocked }}>
              <span className="drafts-pill__dot" />
              {counts.blocked} waiting
            </span>
          )}
          {counts.failed > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.failed }}>
              <span className="drafts-pill__dot" />
              {counts.failed} failed
            </span>
          )}
          {counts.created > 0 && (
            <span className="drafts-pill" style={{ color: STATUS_COLOR.created }}>
              <span className="drafts-pill__dot" />
              {counts.created} created
            </span>
          )}
        </div>
        <span className="drafts-spacer" />
        {!standalone && (
          <button type="button" className="drafts-btn" onClick={onDismiss}>Hide</button>
        )}
      </div>

      {!collapsed && (
        <>
          {/* ── Selection toolbar ──────────────────────────────────── */}
          <div className="drafts-toolbar">
            <div className="drafts-toolbar__group">
              <label className="drafts-check">
                <input
                  type="checkbox"
                  checked={selectableIds.length > 0 && liveSelection.length === selectableIds.length}
                  onChange={toggleAll}
                  disabled={selectableIds.length === 0}
                />
                Select all ({selectableIds.length})
              </label>
              {liveSelection.length > 0 && (
                <span className="drafts-hint">{liveSelection.length} selected</span>
              )}
            </div>
            <span className="drafts-spacer" />
            <div className="drafts-toolbar__group">
              <button
                type="button"
                className="drafts-btn drafts-btn--primary"
                disabled={partition.undecided.length === 0}
                onClick={() => run('accept', partition.undecided)}
              >
                Accept selected ({partition.undecided.length})
              </button>
              <button
                type="button"
                className="drafts-btn"
                disabled={partition.undecided.length === 0}
                onClick={() => run('reject', partition.undecided)}
              >
                Reject selected
              </button>
              <button
                type="button"
                className="drafts-btn"
                disabled={partition.decided.length === 0}
                onClick={() => run('undo', partition.decided)}
                title="Take the staged accept/reject back — only possible before finalize"
              >
                Undo selected ({partition.decided.length})
              </button>
              <span className="drafts-toolbar__divider" />
              <button
                type="button"
                className="drafts-btn"
                disabled={undecidedIds.length === 0}
                onClick={() => run('accept', undecidedIds)}
                title="Accept every pending and failed draft — one ADO write at a time"
              >
                Accept all pending
              </button>
            </div>
          </div>

          {/* ── Rows ───────────────────────────────────────────────── */}
          <div className="drafts-rows">
            {drafts.map((draft) => {
              const editing = editingId === draft.id;
              const muted = draft.status === 'created' || draft.status === 'rejected';
              const rowClass = [
                'drafts-row',
                muted ? 'drafts-row--muted' : '',
                selected.has(draft.id) ? 'drafts-row--selected' : '',
              ].filter(Boolean).join(' ');

              return (
                <div key={draft.id} className={rowClass}>
                  <input
                    type="checkbox"
                    className="drafts-row__check"
                    checked={selected.has(draft.id)}
                    disabled={!isSelectable(draft) || editing}
                    onChange={() => toggle(draft.id)}
                    title={isSelectable(draft)
                      ? 'Select this draft'
                      : 'In-flight and created drafts cannot be selected'}
                  />

                  <div className="drafts-row__body">
                    {editing ? (
                      <DraftEditor
                        draft={draft}
                        onSave={(patch) => saveEdit(draft.id, patch)}
                        onCancel={() => setEditingId(null)}
                      />
                    ) : (
                      <>
                        <div className="drafts-row__head">
                          <span className="drafts-type-chip">{draft.workItemType || 'Task'}</span>
                          <span
                            className={draft.status === 'rejected'
                              ? 'drafts-row__title drafts-row__title--done'
                              : 'drafts-row__title'}
                          >
                            {draft.title}
                          </span>
                          <span
                            className="drafts-pill"
                            style={{ color: STATUS_COLOR[draft.status] }}
                            title={`Status: ${STATUS_LABEL[draft.status]}`}
                          >
                            <span className="drafts-pill__dot" />
                            {STATUS_LABEL[draft.status]}
                          </span>
                          {draft.parentRef?.kind === 'ado' && (
                            <span className="drafts-note drafts-note--muted">↳ #{draft.parentRef.id}</span>
                          )}
                          {draft.parentRef?.kind === 'draft' && (
                            <span className="drafts-note drafts-note--muted">↳ waits for {draft.parentRef.id}</span>
                          )}
                          {draft.status === 'created' && draft.createdWorkItemId && (
                            <a
                              className="drafts-note"
                              href={draft.url ?? '#'}
                              title={draft.url ?? ''}
                            >
                              open #{draft.createdWorkItemId} ↗
                            </a>
                          )}
                        </div>

                        {(draft.assignedTo || draft.tags || draft.parentWorkItemId) && (
                          <div className="drafts-meta">
                            {draft.assignedTo && (
                              <span className="drafts-meta__item" title="Assigned to">
                                <em>assignee</em> {draft.assignedTo}
                              </span>
                            )}
                            {draft.tags && (
                              <span className="drafts-meta__item" title="Tags">
                                <em>tags</em> {draft.tags}
                              </span>
                            )}
                            {draft.parentWorkItemId && (
                              <span className="drafts-meta__item" title="ADO parent">
                                <em>parent</em> #{draft.parentWorkItemId}
                              </span>
                            )}
                          </div>
                        )}

                        {draft.description?.trim() && (
                          <div className="drafts-section">
                            <span className="drafts-section__label">Description</span>
                            <DraftMarkdown text={draft.description} collapsible />
                          </div>
                        )}

                        {draft.acceptanceCriteria?.trim() && (
                          <div className="drafts-section">
                            <span className="drafts-section__label">Acceptance criteria</span>
                            <DraftMarkdown text={draft.acceptanceCriteria} collapsible />
                          </div>
                        )}

                        {draft.error && (
                          <div className="drafts-note drafts-note--error">⚠ {draft.error}</div>
                        )}
                        {draft.status === 'blocked' && (
                          <div className="drafts-note drafts-note--muted">
                            ↳ waits for {draft.blockedBy ?? 'its parent'} to be created — it follows automatically
                          </div>
                        )}
                        {draft.reparentedFrom && (
                          <div className="drafts-note drafts-note--muted">
                            Reparented to the nearest surviving parent ({draft.reparentedFrom} was rejected)
                          </div>
                        )}
                        {draft.hierarchyWarning && (
                          <div className="drafts-note drafts-note--warn">⚠ {draft.hierarchyWarning}</div>
                        )}
                        {draft.duplicateOf && (
                          <div className="drafts-note drafts-note--warn">
                            Duplicate of {draft.duplicateOf} — accepting both creates two ADO items
                          </div>
                        )}
                        {draft.warning && (
                          <div className="drafts-note drafts-note--warn">⚠ {draft.warning}</div>
                        )}
                      </>
                    )}
                  </div>

                  {!editing && (
                    <div className="drafts-row__actions">
                      {draft.status === 'creating' ? (
                        <span className="drafts-hint">creating in ADO…</span>
                      ) : (
                        <>
                          {isDecided(draft) && (
                            <button
                              type="button"
                              className="drafts-btn"
                              onClick={() => run('undo', [draft.id])}
                              title="Take this decision back — nothing has been written to ADO yet"
                            >
                              Undo
                            </button>
                          )}
                          {draft.status !== 'created' && (
                            <button
                              type="button"
                              className="drafts-btn"
                              onClick={() => startEdit(draft)}
                              title="Edit this draft before it is written to ADO"
                            >
                              Edit
                            </button>
                          )}
                          {draft.status === 'failed' && (
                            <button
                              type="button"
                              className="drafts-btn"
                              onClick={() => run('retry', [draft.id])}
                              title="Retry the ADO write for this draft"
                            >
                              Retry
                            </button>
                          )}
                          {!isDecided(draft) && draft.status !== 'created' && (
                            <>
                              <button
                                type="button"
                                className="drafts-btn drafts-btn--primary"
                                onClick={() => run('accept', [draft.id])}
                              >
                                Accept
                              </button>
                              <button
                                type="button"
                                className="drafts-btn drafts-btn--danger"
                                onClick={() => run('reject', [draft.id])}
                              >
                                Reject
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* ── Commit bar ─────────────────────────────────────────── */}
          <div className="drafts-footer">
            <button
              type="button"
              className="drafts-btn drafts-btn--primary"
              disabled={commitCount === 0}
              onClick={() => run('finalize', [])}
              title="Write every accepted draft to Azure DevOps"
            >
              Finalize ({commitCount})
            </button>
            <button
              type="button"
              className="drafts-btn"
              disabled={counts.created === 0}
              onClick={() => run('clearCreated', [])}
              title="Remove created rows only — failed rows stay until you reject them"
            >
              Clear created ({counts.created})
            </button>
            <span className="drafts-spacer" />
            <span className="drafts-hint">
              {counts.accepted + counts.rejected} of {drafts.length} decided · nothing is written until you finalize
            </span>
          </div>
        </>
      )}
    </div>
  );
};

export default DraftQueuePanel;
