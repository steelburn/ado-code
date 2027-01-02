import React, { useRef, useEffect, useState } from 'react';
import { MarkdownRenderer } from './MarkdownRenderer';
import { Tooltip } from './ui/Tooltip';
import { Icon } from './ui/Icon';
import { Badge } from './ui/Badge';
import { renderMermaidBlocks } from '../utils/mermaidLazy';
import { announce } from '../utils/announce';
import type { ToolCallInfo, TraceEntry } from '../types';
import {
  groupToolActivity,
  toolActivityLabel,
  toolActivityPreview,
} from '../../../shared/toolActivity';
import { isChromeVisible, densityHidesChrome, densityContainerClass, detailsToggleLabel, type ChatDensity } from '../../../shared/chatDensity';
import { splitAttachments, attachmentChipLabel } from '../../../shared/attachments';
import { summarizeTurn, formatTurnSummary } from '../../../shared/turnSummary';
import {
  shouldShowJumpToLatest,
  shouldAutoScroll,
  resolveStickToBottom,
  resolveActivityExpanded,
} from '../../../shared/chatNavigation';

export type { ToolCallInfo, TraceEntry };

interface Message {
  role: string;
  content: string;
  timestamp?: number; // epoch ms
  /** Steer-mode user message: sent while a run was in flight and injected into
   *  its next iteration. `steered` flips true once the host confirms pickup. */
  steering?: boolean;
  steered?: boolean;
  isError?: boolean;
  /** Stable bubble id (host run card) — updates REPLACE this bubble. */
  id?: string;
  /** Ordered record of a completed agentic turn: thinking blocks interleaved
   *  with the tool calls that followed them (chronological). Rendered in flow
   *  and left VISIBLE — the turn's work is never collapsed away on completion.
   *  0.6.7: persisted into session history, so a reopened session shows the
   *  same record (tool runs folded into one activity row — see
   *  ToolActivityRow). An
   *  array of arrays means the condenser split this turn across several
   *  assistant messages; the segments are still one chronological record. */
  trace?: TraceInput;
  /** True when the persisted record was trimmed to its storage budget (only
   *  ever set for a restored turn — a live turn is shown in full). */
  traceTruncated?: boolean;
}

/** One segment of a turn's ordered record. `thinking` blocks sit between the
 *  tool calls they introduced — not lumped above them. */
export type TraceInput = TraceEntry[] | TraceEntry[][];

/** Live variant — carries a stable key so blocks update in place while the
 *  turn streams (thinking text grows, tool cards flip running → completed). */
export type LiveTraceEntry = TraceEntry & { key: string };

interface Props {
  messages: Message[];
  loading: boolean;
  /** Ordered segments of the CURRENT live turn (thinking blocks + tool cards
   *  in the order they were produced). */
  liveTrace?: LiveTraceEntry[];
  /** Answer text streamed by the current turn — rendered in-flow UNDER the
   *  reasoning + tool cards so the reasoning flows up and scrolls away as the
   *  reply grows (instead of a fixed box pinned at the bottom). */
  streamText?: string;
  /** Activity indicator text (e.g., "Executing skill: Code Review") */
  activity?: string | null;
  /** Collapse/expand-all override from the kebab menu (item 6). `null` = no
   *  override — each turn's folded activity row keeps its per-turn default. */
  activityOverride?: boolean | null;
  /** Chat density (item 5) — how much per-turn chrome to render. Defaults to
   *  'comfortable' when the host hasn't sent one. */
  density?: ChatDensity;
  /** Global tool-call visibility (adoCode.chat.showToolCalls). When false,
   *  every tool card folds into one quiet "N tool calls hidden" disclosure so
   *  the chat reads as answers only — no trip to Settings required. */
  showToolCalls?: boolean;
}

// ── Helpers ──────────────────────────────────────────────────────

function relativeTime(ts: number): string {
  const now = Date.now();
  const diff = now - ts;
  const secs = Math.floor(diff / 1000);
  if (secs < 10) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/**
 * Flatten a message's trace into one chronological record. Restored sessions
 * hand back an array per assistant message (the condenser can split a single
 * turn across several), so nested arrays concatenate in order.
 */
function flattenTrace(trace: TraceInput | undefined): TraceEntry[] {
  if (!trace || trace.length === 0) return [];
  return Array.isArray(trace[0])
    ? (trace as TraceEntry[][]).flat()
    : (trace as TraceEntry[]);
}

/**
 * Extract tool-call blocks from assistant content.
 * Content may contain fenced JSON like:
 *   ```tool_call
 *   { "id": "...", "name": "...", "arguments": {...}, "result": "..." }
 *   ```
 * Returns { toolCalls, textParts } where textParts are the non-tool segments.
 */
function parseToolCalls(content: string): { toolCalls: ToolCallInfo[]; textParts: string[] } {
  const toolCalls: ToolCallInfo[] = [];
  const textParts: string[] = [];
  const regex = /```tool_call\s*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    // Text before this tool_call block
    if (match.index > lastIndex) {
      textParts.push(content.slice(lastIndex, match.index));
    }
    try {
      const data = JSON.parse(match[1].trim());
      toolCalls.push({
        id: data.id || `tc-${toolCalls.length}`,
        name: data.name || 'unknown',
        arguments: data.arguments || {},
        result: data.result,
      });
    } catch {
      // If JSON parse fails, treat as text
      textParts.push(match[0]);
    }
    lastIndex = match.index + match[0].length;
  }

  // Remaining text after last tool_call
  if (lastIndex < content.length) {
    textParts.push(content.slice(lastIndex));
  }

  return { toolCalls, textParts };
}

/** True when a tool result is the JSON error envelope tools return on failure. */
function isErrorResult(result: string): boolean {
  const trimmed = result.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return !!parsed && typeof parsed === 'object' && !!((parsed as any).error || (parsed as any).errorMessage);
  } catch {
    return false;
  }
}

const SUMMARY_ARG_KEYS = [
  'path', 'paths', 'file', 'file_path', 'pattern', 'query', 'command', 'commands',
  'id', 'ids', 'url', 'name', 'title', 'agent', 'server', 'tool',
];
const SUMMARY_CAP = 72;

/**
 * One-line gist of what a tool call actually did, so a collapsed card is
 * informative ("read_file · src/llm/agentic.ts") instead of just a tool name.
 * Prefers the argument keys that carry the tool's subject; falls back to the
 * first scalar argument so unknown / MCP tools still say something.
 */
function summarizeToolArgs(name: string, args: Record<string, any> | undefined): string {
  if (!args || typeof args !== 'object') return '';
  // The tool name is a useful hint (read_file ⇒ path / edit_file ⇒ path), but
  // the key list is ordered by likelihood across all tools, so a generic scan
  // is both simpler and good enough.
  for (const key of SUMMARY_ARG_KEYS) {
    const value = args[key];
    const text = Array.isArray(value)
      ? value.filter(v => typeof v === 'string').join(', ')
      : typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : '';
    if (!text) continue;
    const oneLine = text.replace(/\s+/g, ' ').trim();
    if (!oneLine) continue;
    return oneLine.length > SUMMARY_CAP ? `${oneLine.slice(0, SUMMARY_CAP)}…` : oneLine;
  }
  for (const value of Object.values(args)) {
    if (typeof value === 'string' && value.trim()) {
      const oneLine = value.replace(/\s+/g, ' ').trim();
      return oneLine.length > SUMMARY_CAP ? `${oneLine.slice(0, SUMMARY_CAP)}…` : oneLine;
    }
  }
  return name.startsWith('mcp__') ? name.split('__').slice(1).join(' › ') : '';
}

/**
 * Remove ```choice fences (main-model choice offers — surfaced as the
 * clickable option card, never as raw JSON in the bubble). The host strips
 * the fence from agentic turns before posting; this covers the plain
 * streaming path and any restored messages that still carry one.
 */
function stripChoiceFences(content: string): string {
  const stripped = content.replace(/```choice[\s\S]*?(?:```|$)/g, '');
  return stripped === content ? content : stripped.replace(/\n{3,}/g, '\n\n').trim();
}

// ── Sub-components ───────────────────────────────────────────────

const ToolCallBlock: React.FC<{ tc: ToolCallInfo; defaultOpen?: boolean; live?: boolean }> = ({ tc, defaultOpen = false, live = false }) => {
  // Live cards start expanded while the tool runs; completed cards collapse to
  // just the header + status badge. Finished turn records pass defaultOpen so
  // the tool's work stays visible after the loop ends. The user can always
  // override either way.
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);

  // Completion is derived from `done` FIRST, then from result presence: in the
  // hidden mode (chat.showToolCalls=false) a call is done with no result at
  // all, and a tool whose result is the empty string was still a success —
  // treating "" as "not finished" pinned a "running…" spinner on a finished
  // card forever.
  // Completion is per-call information, liveness is per-TURN information: a
  // card may only claim to be RUNNING while the turn it belongs to is live. A
  // restored trace (aborted/crashed turn) or a result frame lost after the
  // turn ended would otherwise leave the card spinning forever.
  const done = !live || !!tc.done || tc.result !== undefined;
  const errored = !!tc.result && isErrorResult(tc.result);
  const expanded = userExpanded ?? (defaultOpen || !done);

  const summary = summarizeToolArgs(tc.name, tc.arguments);

  const statusBadge = !done ? (
    <span className="tool-status tool-status-running">
      <span className="tool-status-spinner" />
      running…
    </span>
  ) : (
    <Badge variant={errored ? 'error' : 'success'}>
      {errored ? 'error' : 'completed'}
    </Badge>
  );

  return (
    <div className={`tool-block${done ? '' : ' tool-block-running'}`}>
      {/* Header — always visible, clickable */}
      <button
        className="tool-block-header"
        onClick={() => setUserExpanded(!expanded)}
        aria-expanded={expanded}
        title={`${tc.name}${summary ? ` — ${summary}` : ''}`}
      >
        <span
          className="tool-block-chevron"
          style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0)' }}
        >
          ▶
        </span>
        <span className="tool-block-name">{tc.name}</span>
        {summary && <span className="tool-block-summary">{summary}</span>}
        {statusBadge}
      </button>

      {/* Collapsible details */}
      {expanded && (
        <div className="tool-block-details">
          {Object.keys(tc.arguments).length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <div className="tool-block-section-label">ARGUMENTS</div>
              <pre className="tool-block-pre arguments">
                {JSON.stringify(tc.arguments, null, 2)}
              </pre>
            </div>
          )}
          {tc.result !== undefined && (
            <div>
              <div className="tool-block-section-label">RESULT</div>
              <pre className="tool-block-pre result">{tc.result}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/**
 * Wraps MarkdownRenderer to add a copy button on <pre> code blocks.
 * Uses a container ref to intercept rendered DOM after markdown injection.
 */
const MarkdownWithCodeCopy: React.FC<{ content: string }> = ({ content }) => {
  const containerRef = useRef<HTMLDivElement>(null);

  // After render, attach copy buttons to code blocks
  useEffect(() => {
    if (!containerRef.current) return;
    void renderMermaidBlocks(containerRef.current);
    const pres = containerRef.current.querySelectorAll('pre');
    pres.forEach((pre) => {
      // Skip if already in a mermaid container or already has a copy button
      if (pre.closest('.mermaid-container') || pre.parentElement?.classList.contains('code-block-wrapper')) return;

      // Language label from class: <pre><code class="language-xxx">
      const codeEl = pre.querySelector('code');
      let lang = '';
      if (codeEl) {
        const cls = codeEl.className;
        const m = cls.match(/language-(\w+)/);
        if (m) lang = m[1];
      }

      // Skip mermaid blocks
      if (lang.toLowerCase() === 'mermaid' || codeEl?.className.includes('mermaid')) return;

      const wrapper = document.createElement('div');
      wrapper.className = 'code-block-wrapper';
      wrapper.style.position = 'relative';

      // Create language label
      if (lang) {
        const label = document.createElement('span');
        label.className = 'code-lang-label';
        label.textContent = lang;
        label.style.cssText = `
          position: absolute;
          top: 4px;
          left: 8px;
          font-size: 0.7em;
          color: var(--vscode-descriptionForeground);
          background: var(--vscode-editor-background);
          padding: 1px 6px;
          border-radius: 3px;
          pointer-events: none;
          z-index: 1;
        `;
        wrapper.appendChild(label);
      }

      // Create copy button
      const btn = document.createElement('button');
      btn.className = 'code-copy-btn';
      btn.textContent = 'Copy';
      btn.title = 'Copy to clipboard';
      btn.setAttribute('aria-label', 'Copy code to clipboard');
      // The button is opacity:0 until hover — reveal it on keyboard focus too.
      btn.addEventListener('focus', () => { btn.style.opacity = '1'; });
      btn.addEventListener('blur', () => { btn.style.opacity = '0'; });
      btn.style.cssText = `
        position: absolute;
        top: 4px;
        right: 4px;
        background: var(--vscode-editor-background);
        border: 1px solid var(--vscode-panel-border);
        border-radius: 4px;
        padding: 2px 6px;
        cursor: pointer;
        font-size: 0.8em;
        opacity: 0;
        transition: opacity 0.15s;
        z-index: 1;
      `;
      btn.addEventListener('click', async () => {
        const text = codeEl?.textContent || pre.textContent || '';
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = '✓';
          announce('Code copied to clipboard');
          setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
        } catch {
          btn.textContent = '✗';
          announce('Copy failed');
          setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
        }
      });

      // Show button on hover
      wrapper.addEventListener('mouseenter', () => { btn.style.opacity = '1'; });
      wrapper.addEventListener('mouseleave', () => { btn.style.opacity = '0'; });

      pre.parentNode?.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);
      wrapper.appendChild(btn);
    });
  }, [content]);

  return (
    <div ref={containerRef}>
      <MarkdownRenderer content={content} />
    </div>
  );
};

/**
 * Compact disclosure for tool calls shown without their payloads: either
 * chat.showToolCalls=false (the host forwards no arguments or results) or
 * calls flagged showDetails=false. This card only lists which tools ran
 * and their status, revealed on an explicit click, and it is also what a
 * finished turn renders through — so it must never keep claiming to be
 * "Working…" once every call has landed.
 */
const HiddenToolCalls: React.FC<{ calls: ToolCallInfo[]; live?: boolean }> = ({ calls, live = true }) => {
  const [expanded, setExpanded] = useState(false);
  const doneCount = live ? calls.filter(c => c.done || !!c.result).length : calls.length;
  // A finished turn is rendered through this component too (persisted
  // trace with chat.showToolCalls off / calls kept out of the cards), so
  // the header only claims to be working while a call is outstanding.
  const busy = live && doneCount < calls.length;

  return (
    <div className={expanded ? 'tool-hidden-group expanded' : 'tool-hidden-group'} style={{ marginTop: 4 }}>
      <button
        className="activity-indicator tool-hidden-toggle"
        onClick={() => setExpanded(!expanded)}
        title={expanded ? 'Hide tool activity' : busy ? 'Reveal the tools the agent is running' : 'Reveal the tools this turn ran'}
      >
        <span
          className="tool-hidden-chevron"
          style={{ transition: 'transform 0.15s', transform: expanded ? 'rotate(90deg)' : 'none' }}
        >
          ▶
        </span>
        {busy && <div className="activity-spinner" />}
        <span className="activity-text">{busy ? 'Working…' : 'Done'}</span>
        <span className="tool-hidden-count">
          {doneCount}/{calls.length} tools
        </span>
      </button>

      {expanded && (
        <div className="tool-hidden-list">
          {calls.map(tc => {
            const err = !!tc.result && isErrorResult(tc.result);
            const done = !live || tc.done || !!tc.result;
            return (
              <div key={tc.id} className="tool-hidden-row">
                <span className="tool-hidden-row-icon"><Icon name="wrench" size={12} /></span>
                <span className="tool-hidden-row-name">{tc.name || 'unknown tool'}</span>
                {done ? (
                  <span className={`tool-hidden-row-status ${err ? 'tool-hidden-row-error' : 'tool-hidden-row-done'}`}>
                    {err ? 'error' : 'completed'}
                  </span>
                ) : (
                  <span className="tool-hidden-row-status tool-hidden-row-running">
                    <span className="tool-status-spinner" />
                    running…
                  </span>
                )}
              </div>
            );
          })}
          <div className="tool-hidden-note">
            Arguments and results stay hidden (chat.showToolCalls=false) — nothing here is saved to chat history.
          </div>
        </div>
      )}
    </div>
  );
};

/**
 * Reasoning text, rendered as quiet de-emphasized prose — no box, border,
 * accent rule, glyph, or "Thinking" label, and no collapse affordance
 * (chat-declutter item 2). The host only sends reasoning when
 * `chat.showThinking` is on, so visibility is gated upstream.
 */
const ReasoningText: React.FC<{ text: string }> = ({ text }) => (
  <div className="reasoning-text">{text}</div>
);

/**
 * One run of consecutive tool calls folded into a single collapsible row
 * ("Ran 3 tools ▸"). Expanding reveals the existing per-tool cards unchanged
 * (chat-declutter item 1). `defaultOpen` marks the live / just-finished turn so
 * its tools stay visible while they land; completed turns collapse to the row.
 */
const ToolActivityRow: React.FC<{ calls: ToolCallInfo[]; defaultOpen?: boolean; forceOpen?: boolean | null; live?: boolean }> = ({ calls, defaultOpen = false, forceOpen = null, live = false }) => {
  const [rawOpen, setOpen] = useState(defaultOpen);
  // A collapse/expand-all override (kebab, item 6) wins over the per-turn
  // default; `null` = no override, so the row's own open/closed state stands.
  const open = resolveActivityExpanded(rawOpen, forceOpen);
  const label = toolActivityLabel(calls.length);
  const preview = toolActivityPreview(calls);
  return (
    <div className={`tool-activity${open ? ' tool-activity-open' : ''}`}>
      <button
        className="tool-activity-header"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title={open ? 'Hide tool activity' : 'Show tool activity'}
      >
        <span className="tool-activity-chevron" style={{ transform: open ? 'rotate(90deg)' : 'none' }}>▶</span>
        <span className="tool-activity-label">{label}</span>
        {!open && preview && <span className="tool-activity-preview">{preview}</span>}
      </button>
      {open && (
        <div className="tool-activity-body">
          {calls.map((tc, i) => (
            <ToolCallBlock key={tc.id || `tc-act-${i}`} tc={tc} defaultOpen live={live} />
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * Attachment chips for a user message (chat-declutter item 3): a single pill
 * that says how many files rode along, with the file names on hover — instead
 * of re-serializing every file body into the bubble.
 */
const AttachmentChips: React.FC<{ names: string[] }> = ({ names }) => {
  if (names.length === 0) {
    return null;
  }
  return (
    <div className="attachment-chips">
      <span className="attachment-chip" title={names.join('\n')}>
        <span className="attachment-chip-icon" aria-hidden="true"><Icon name="paperclip" size={12} /></span>
        {attachmentChipLabel(names)}
      </span>
    </div>
  );
};

// ── Main Component ───────────────────────────────────────────────

export function MessageList({ messages, loading, liveTrace = [], streamText, activity, activityOverride = null, density = 'comfortable', showToolCalls = true }: Props) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Item 6: offer "jump to latest answer" once the reader scrolls away from the
  // newest message; the onScroll handler flips this back off at the bottom.
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  // Whether the reader is parked at the bottom of the thread. When they scroll
  // up we stop auto-scrolling so incoming content doesn't yank them to the end.
  const stickToBottomRef = useRef(true);
  // Item 5: turns the reader explicitly revealed in 'answers-only' density
  // (keyed by message index). Empty = each turn keeps its density default.
  const [expandedTurns, setExpandedTurns] = useState<Record<number, boolean>>({});
  // Scroll events do NOT mean "the reader scrolled": the jump-to-latest
  // animation and the streaming follow below emit them too. Reading those as
  // "the reader scrolled up" unpinned the view a frame into every jump, so
  // "Latest answer" landed short of the still-growing answer and the reader
  // had to keep chasing it. Only reader input (wheel/touch/keys) or an upward
  // move may change the follow flag; our own scrolls leave it alone.
  const userScrollIntentAtRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const markScrollIntent = () => {
    userScrollIntentAtRef.current = Date.now();
  };
  /** Scroll to the newest content ourselves. Clears any stale input mark so a
   *  click that never scrolled cannot later pass for the reader leaving the
   *  bottom, and hides the affordance we are scrolling away from. */
  const scrollToBottom = (behavior: ScrollBehavior) => {
    userScrollIntentAtRef.current = 0;
    setShowJumpToLatest(false);
    bottomRef.current?.scrollIntoView({ behavior });
  };
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const atBottom = !shouldShowJumpToLatest(el.scrollTop, el.scrollHeight, el.clientHeight);
    const movedUp = el.scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const recentInput = Date.now() - userScrollIntentAtRef.current < 300;
    if (recentInput) {
      userScrollIntentAtRef.current = 0;
    }
    const userInitiated = recentInput || movedUp;
    // Scrolled away from the bottom → stop following; back at the bottom →
    // resume following. Read by the auto-scroll effect below.
    stickToBottomRef.current = resolveStickToBottom(
      stickToBottomRef.current,
      atBottom,
      userInitiated,
    );
    // Our own scrolling is on its way to the bottom: leave the affordance
    // hidden instead of flashing it as the animation passes mid-list.
    if (userInitiated) {
      setShowJumpToLatest(!atBottom);
    }
  };
  const jumpToLatest = () => {
    // Pin to the bottom: new content is followed again from here on, until the
    // reader scrolls up of their own accord.
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    scrollToBottom('smooth');
  };
  const prevCountRef = useRef(messages.length);
  // Signature of everything the chat area displays. Id-bubble replacements
  // that touch a MID-thread message (e.g. the run card while the user scrolls
  // older content) don't change it, so they never yank the scroll position.
  const prevSigRef = useRef('');

  // Auto-scroll on new messages — instant for bulk loads (refresh/session switch),
  // smooth for single new messages (streaming).
  useEffect(() => {
    const last = messages[messages.length - 1];
    const tailKey = last ? `${last.id ?? ''}|${last.role}|${last.content.length}` : '';
    const liveSig = [
      liveTrace.length,
      liveTrace.reduce((n, e) => n + (e.kind === 'thinking' ? (e.text || '').length : 0), 0),
      liveTrace.filter(e => e.kind === 'tool' && !!(e.call.result || e.call.done)).length,
    ].join('|');
    const sig = [
      messages.length,
      tailKey,
      loading,
      streamText?.length ?? 0,
      liveSig,
      activity ?? '',
    ].join('|');
    if (sig === prevSigRef.current) return;
    prevSigRef.current = sig;

    const countDelta = messages.length - prevCountRef.current;
    prevCountRef.current = messages.length;
    // Respect the reader's scroll position: if they scrolled up into history we
    // don't yank them back down when new content arrives (unless they just sent
    // a message - see shouldAutoScroll).
    if (!shouldAutoScroll(stickToBottomRef.current, countDelta, last?.role)) return;
    stickToBottomRef.current = true;
    // Bulk load (refresh, session switch) → instant scroll, no animation
    // Single message → smooth scroll
    const behavior = countDelta > 1 ? 'instant' : 'smooth';
    // Our own scroll: handleScroll must not read it as the reader leaving the
    // bottom, or following would stop while the answer is still streaming.
    scrollToBottom(behavior);
  }, [messages, loading, liveTrace, streamText, activity]);

  if (messages.length === 0 && !loading) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon"><Icon name="comment" size={28} /></div>
        <h3>Start a conversation</h3>
        <p>Ask about your work items, request code changes, or delegate to an agent.</p>
        <div className="empty-state-hints">
          <div className="empty-state-hint">
            <code>/status Active</code> — change work item state (Active, Done, Closed…)
          </div>
          <div className="empty-state-hint">
            <code>/comment Please clarify the requirements</code> — post a comment to the WI thread
          </div>
          <div className="empty-state-hint">
            <code>/assign john@company.com</code> — assign the active work item
          </div>
          <div className="empty-state-hint">
            <code>/delegate claude Fix the failing tests</code> — hand off to an external agent
          </div>
          <div className="empty-state-hint">
            <code>/help</code> — list all commands with usage
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`messages-wrap ${densityContainerClass(density)}`}>
    <div
      className="messages-area"
      role="log"
      aria-live="polite"
      aria-relevant="additions text"
      aria-label="Conversation"
      ref={scrollRef}
      onScroll={handleScroll}
      onWheel={markScrollIntent}
      onTouchStart={markScrollIntent}
      onTouchMove={markScrollIntent}
      onKeyDown={markScrollIntent}
      onMouseDown={markScrollIntent}
    >
      {messages.map((m, i) => {
        const isAssistant = m.role === 'assistant';
        const isUser = m.role === 'user';
        const isError = m.isError;

        // Choice fences never render as raw JSON in the bubble (the host
        // surfaces them as the clickable option card instead).
        const displayContent = isAssistant ? stripChoiceFences(m.content) : m.content;
        const userAttachments = isUser ? splitAttachments(m.content) : { names: [], body: '' };

        // Parse tool calls from assistant messages
        const { toolCalls, textParts } = isAssistant ? parseToolCalls(displayContent) : { toolCalls: [], textParts: [displayContent] };
        const hasText = textParts.some((t) => t.trim().length > 0);

        // Persisted record for this turn (one entry per assistant message; the
        // condenser can split a single turn across several). The LAST message
        // is the turn the user just watched, so its tool activity starts open;
        // everything earlier collapses to a single activity row.
        const traceSegs = isAssistant ? flattenTrace(m.trace) : [];
        const isLiveTurn = isAssistant && i === messages.length - 1;
          // Item 5: density decides whether this turn's chrome (reasoning, tool
          // activity, summary) renders. 'answers-only' folds it for completed
          // turns; a live turn or an explicit reveal keeps it visible.
          const showChrome = isChromeVisible(density, isLiveTurn || expandedTurns[i] === true);
          const showDetailsToggle = densityHidesChrome(density) && !isLiveTurn;
        // Item 4: a count-based cost line for a *completed* turn. The live turn
        // (the one the user just watched) stays unsummarised.
        const turnSummary = isAssistant && !isLiveTurn
          ? formatTurnSummary(summarizeTurn(traceSegs))
          : '';

        // Timestamp display
        const timestampEl = m.timestamp ? (
          <Tooltip content={new Date(m.timestamp).toLocaleString()} side="top">
            <span className="message-time" style={{ cursor: 'default' }}>
              {relativeTime(m.timestamp)}
            </span>
          </Tooltip>
        ) : null;

        // Error message styling
        const errorBorder = isError
          ? { borderLeft: '3px solid var(--vscode-inputValidation-errorBorder)', background: 'var(--vscode-inputValidation-errorBackground)' }
          : {};

        return (
          <div
            key={i}
            className={`message message-${m.role}${showChrome ? '' : ' chrome-hidden'}`}
            style={errorBorder}
          >
            {/* Author label circles (AI / You) removed: the header row below
                already names the speaker, so the circles only cost width. */}
            <div className="message-body">
              <div className="message-header">
                <span className="message-author">
                  {isUser ? 'You' : 'ADO Code'}
                </span>
                {timestampEl}
                {isUser && m.steering && (
                  <span
                    style={{ marginLeft: 6, opacity: m.steered ? 0.65 : 1, fontSize: '0.82em', fontStyle: 'italic' }}
                    title={m.steered
                      ? 'Injected into the running turn'
                      : 'Wait — will be injected into the running turn'}
                  >
                    {m.steered ? 'steered into run' : 'steering…'}
                  </span>
                )}
                {isError && (
                  <span style={{ marginLeft: 4 }}><Badge variant="error">error</Badge></span>
                )}
              </div>
              <div className="message-content">
                {isUser ? (
                  <>
                    <AttachmentChips names={userAttachments.names} />
                    {userAttachments.body && <p>{userAttachments.body}</p>}
                  </>
                ) : (
                  <>
                    {showDetailsToggle && (
                      <button
                        type="button"
                        className="turn-details-toggle"
                        onClick={() => setExpandedTurns((prev) => ({ ...prev, [i]: !prev[i] }))}
                        aria-expanded={showChrome}
                        title="Show or hide this turn's tool activity, reasoning and summary"
                      >
                        {detailsToggleLabel(showChrome)}
                      </button>
                    )}
                    {turnSummary ? (
                      <div className="turn-summary">{turnSummary}</div>
                    ) : null}
                    {traceSegs.length > 0 ? (
                      <>
                        {/* Ordered record of the agentic turn: each thinking
                            block stays where the model produced it — right
                            before the tool batch it introduced — and nothing is
                            collapsed away when the turn completes. Restored
                            (persisted) reasoning starts CLOSED: it is historical
                            context, and the live view is the one that should
                            make the model's thinking auditable. */}
                        <div className="turn-record">
                          {groupToolActivity(traceSegs).map((seg, j) =>
                            seg.kind === 'thinking' ? (
                              <ReasoningText key={`th-${j}`} text={seg.text} />
                            ) : showToolCalls ? (
                              <ToolActivityRow key={`act-${j}`} calls={seg.calls} defaultOpen={isLiveTurn} forceOpen={activityOverride} live={loading} />
                            ) : (
                              <HiddenToolCalls key={`act-${j}`} calls={seg.calls} live={loading} />
                            )
                          )}
                        </div>
                        {/* Storage cap notice — only a restored record can be
                            trimmed; a live turn is always shown in full. */}
                        {m.traceTruncated && !isLiveTurn && (
                          <div className="turn-record-truncated">
                            Earlier steps of this turn were trimmed when the record was saved.
                          </div>
                        )}
                        {/* Final answer — follows the record chronologically. */}
                        {hasText && textParts.filter((t) => t.trim()).map((text, j) => (
                          <MarkdownWithCodeCopy key={j} content={text} />
                        ))}
                      </>
                    ) : (
                      <>
                        {/* Render text parts with markdown */}
                        {hasText && textParts.filter((t) => t.trim()).map((text, j) => (
                          <MarkdownWithCodeCopy key={j} content={text} />
                        ))}

                        {/* Tool-call fences parsed out of the content. Rendered
                            with the SAME defaults as the turn-trace path above
                            (expanded result, one-line argument summary), so a
                            finished turn looks identical whichever shape
                            produced it. Parsing does not track fence position,
                            so these follow the text — the trace path is the
                            chronological one. */}
                        {showToolCalls ? (
                          toolCalls.map((tc) => (
                            <ToolCallBlock key={tc.id} tc={tc} defaultOpen live={loading} />
                          ))
                        ) : (
                          <HiddenToolCalls calls={toolCalls} live={loading} />
                        )}

                        {/* Fallback: if no text and no tool calls, render raw */}
                        {!hasText && toolCalls.length === 0 && (
                          <MarkdownWithCodeCopy content={displayContent} />
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })}
      {loading && (
        <div className="message message-assistant">
          <div className="message-body">
            <div className="message-header">
              <span className="message-author">ADO Code</span>
            </div>
            <div className="message-content">
              {/* Ordered live trace: thinking blocks and tool cards render in
                  the order the loop produced them — each thinking block stays
                  between the tool batches it introduced, and as the answer
                  grows beneath it all, the trace scrolls up naturally. */}
              {liveTrace.length > 0 && (
                <div className="turn-record">
                  {groupToolActivity(liveTrace.filter(seg => seg.kind === 'thinking' || (showToolCalls && seg.call.showDetails !== false))).map((seg, j) =>
                    seg.kind === 'thinking' ? (
                      <ReasoningText key={`th-${j}`} text={seg.text} />
                    ) : (
                      // Live tool runs stay expanded so the user watches work
                      // land; hidden calls (showToolCalls off) render below.
                      <ToolActivityRow key={`act-${j}`} calls={seg.calls} defaultOpen forceOpen={activityOverride} live />
                    )
                  )}
                  {(!showToolCalls || liveTrace.some(seg => seg.kind === 'tool' && seg.call.showDetails === false)) && (
                    <HiddenToolCalls
                      calls={liveTrace
                        .filter(seg => seg.kind === 'tool' && (!showToolCalls || seg.call.showDetails === false))
                        .map(seg => (seg as { kind: 'tool'; call: ToolCallInfo }).call)}
                    />
                  )}
                </div>
              )}

              {/* Streamed answer text — flows beneath the reasoning/tool cards
                  while the reply is generated. */}
              {!!streamText && streamText.trim().length > 0 && (
                <div className="stream-answer">
                  <MarkdownWithCodeCopy content={streamText} />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      <div ref={bottomRef} />
      </div>
      {showJumpToLatest && (
        <button
          type="button"
          className="jump-to-latest"
          onClick={jumpToLatest}
          title="Jump to the latest answer"
          aria-label="Jump to the latest answer"
        >
          ↓ Latest answer
        </button>
      )}
    </div>
  );
}
