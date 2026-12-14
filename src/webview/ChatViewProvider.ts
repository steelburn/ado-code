import type { RemoteConsentScope, RemoteDownstreamEvent, RemoteFilesEvent, RemotePlanEvent, RemoteTranscriptEvent, RemoteTurnInfo } from '../shared/remoteProtocol';
import { REMOTE_CHAT_ACK_GRACE_MS, settlesWithin } from '../shared/remoteProtocol';
import { TranscriptMirror } from './TranscriptMirror';
import { ToolActivityFeed, summariseToolArguments } from '../remote/toolActivityFeed';
import { ChangedFilesTracker } from '../remote/changedFiles';
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as path from 'path';
import { checkProjectDependencies, runAutoInstalls, autoInstallWarnings } from './projectDependencyProbe';
import { planForTemplate } from '../shared/projectDependencies';
import * as os from 'os';
import * as fs from 'fs';
import { WebviewToExtensionMessage, WorkItemSummary, WorkItemContext, Session, ImageAttachment, TraceEntry, StoredTurnTrace } from '../shared/messages';
import { parseSaveConfigPayload, parseWizardConfigPayload, splitBlankWriteOnlySecrets, CONFIG_SETTING_KEYS, type ConfigSettingsMap } from '../shared/configSchema';
import { WorkItemsMode, workItemsModeLabel } from '../shared/workItemsMode';
import { isTurnVisible, foreignRunningTurn, runningElsewhereNotice, sessionRunInfo } from '../shared/sessionRun';
import { AdoClient, parentIdOf, isTerminalState, terminalStateForType } from '../ado/client';
import type { AdoWorkItem } from '../ado/types';
import { Services } from '../services';
import { collectTurnDiff } from '../services/review/turnDiff';
import {
  getSettings,
  getActiveOrg,
  isUnregisteredSettingError,
  llmConfigFromSettings,
  STALE_SETTINGS_MANIFEST_HINT,
  updateSettingRespectingScope,
} from '../config/settings';
import { LlmClient } from '../llm/client';
import { LlmMessage, LlmProviderType, messageText } from '../llm/types';
import { buildAgentPrompt, wrapMemoryContext, buildChildChecklist, parseDeliveryReport, ChildChecklistItem, extractDelegationSuggestion, formatDiscussionThread } from '../llm/prompts';
import { generateSystemPrompt } from '../llm/prompts/system';
import { logger } from '../services/logger';
import { readMemoryBudget, remainingMemoryBudget, renderMemoryBlock } from '../memory/memoryBudget';
import { createToolExecutor, ToolExecutor } from '../llm/tools';
import { SUBAGENT_TOOL_ALLOWLIST, runSubagent } from '../llm/subagent';
import { runAgenticChat } from '../llm/agentic';
import { parseSkillMd, skillFromParsedMd, slugify } from '../shared/parseSkillMd';
import { capSkillContent, readSkillBudget } from '../shared/skillBudget';
import { extractSkillArchive, findSkillMd, findSkillJson, collectFiles, cleanupTempDir } from '../shared/extractSkillArchive';
import { createConsentBroker } from '../llm/consent';
import { createConfirmationBroker, ConfirmationOption } from '../llm/confirmation';
import { WorkItemDraft, DraftCreateContext, DraftCreateResult, WorkItemDraftQueue, WorkItemDraftSnapshot, hasPendingDrafts, encodeDraftQueue, decodeDraftQueue } from '../shared/draftQueue';
import { isCommandSessionApproved, isSessionAutoApproved, addSessionCommandApproval, addSessionToolApproval, addToTerminalAllowlist, clearSessionAutoApprovals, terminalCommandKey, terminalCommandList } from '../llm/tool-approval-ui';
import type { ContentBlockParam } from '../llm/types';
import { AgentRunner } from '../agents/AgentRunner';
import type { AgentRun } from '../agents/types';
import { getMergeConflicts } from '../git/mergeConflicts';
import { buildCompletionEntry } from '../changelog/ChangelogService';
import { availableSlashCommands, parseSlashCommand, SLASH_COMMANDS } from '../shared/slashCommands';
import { describeAddServiceResult } from '../shared/addServiceReport';
import { truncateConsentArgs } from '../shared/consentPreview';
import { parseChoicePrompt, detectChoicePrompt, parseChoiceFence, stripChoiceFence } from '../llm/parseChoicePrompt';
import { DOT_ADO_CODE, IGNORE_DISMISS_KEY, ensureEntryInIgnoreFile, missingIgnoreTargets } from '../services/ignoreFiles';
import { enterSettingsPort, portalBaseUrl } from '../portal/EnterPortalCommands';
import {
  describeEnterPortalError,
  EnterPortalService,
  pickAppliedModel,
} from '../portal/EnterPortalService';
import type { EnterPortalRequestMessage } from '../shared/enterPortal';
import { AgentSummaryPanel } from './AgentSummaryPanel';
import { CHAT_EDITOR_VIEW_TYPE } from './chatEditorSerializer';
import { DraftQueuePage } from './draftQueuePage';
import { createWorkspaceSelectionStore, setDraftSelectionStore } from './draftQueueSelection';
import { buildWebviewHtml } from './webviewHtml';
import { AgentProgressPanel } from './AgentProgressPanel';
import { promptAndSaveSvg } from './svgExport';
import { collectDocumentationExport } from './documentation/exportDocumentation';
import { promptAndSaveBinary } from './saveBinary';
import { evaluateAgentsMdSync, replaceManagedBlock, AgentsMdSyncDecision, AgentsMdSyncPrior, writeManagedFileIfChanged } from './agentsMd';
import { SessionMirror, MirroredSessions } from './SessionMirror';
import { TurnRecord, classifyTurnOutcome } from '../services/metrics/turnOutcome';
import { TurnSignals, emptyTurnSignals } from '../shared/turnSignals';
import { getModelCapabilities, ModelInfo } from '../llm/modelCapabilities';
import { ContextManager, SYSTEM_PROMPT_OVERHEAD_TOKENS } from '../llm/context/contextManager';
import { ConversationCondenser } from '../llm/context/condenser';
import { countMessageTokens, estimateContextWindow, countTokens } from '../llm/context/tokenCounter';
import { planDelegation, formatDelegationStartMessage, delegationTrailScope, planRunCompletion, defaultRunCommitMessage, defaultRunPrTitle, workItemRequired, resolveWorkItemTitle } from '../shared/delegationPlan';

/** A POST /chat answer the host can return BEFORE the turn it started ends. */
type RemoteChatAck = { status: number; body: Record<string, unknown> };

/** A single proposed child task generated by the AI for user review. */
export interface ProposedTask {
  /** Stable id for THIS breakdown, so children can point at it. */
  localId?: string;
  /** `localId` of another task in the same breakdown (nested drafts). */
  parentLocalId?: string;
  workItemType: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  assignedTo: string;
  tags: string;
}

/**
 * The 409 reason a message typed on the phone gets while ANOTHER session is
 * still generating. ONE wording, shared by the turn guard in
 * `handleUserMessage` and by `remoteSendMessage`, which asks BEFORE it records
 * a phone answer.
 */
function remoteRefusalNotice(sessionName?: string | null): string {
  return `${runningElsewhereNotice(sessionName)} Send again once it finishes.`;
}

/**
 * B4: keep a conversation's leading context marker (condensation/truncation
 * summary, if present) plus the last `maxPairs` COMPLETE user/assistant
 * pairs. A raw tail slice can cut mid-pair — the restored conversation may
 * then start on an assistant message (Anthropic's plain streaming rejects a
 * leading assistant turn) and may slice away the summary entirely.
 */
function trimConversationToPairs(msgs: LlmMessage[], maxPairs: number): LlmMessage[] {
  if (msgs.length === 0) return [];
  let head = 0;
  const first = msgs[0];
  if (
    typeof first.content === 'string'
    && (first.content.startsWith('[Conversation Summary]') || first.content.startsWith('[Context truncated'))
  ) {
    head = 1; // leading context marker survives the pair slice
  }
  const tail: LlmMessage[] = [];
  let pairs = 0;
  for (let i = msgs.length - 1; i >= head && pairs < maxPairs; i--) {
    const m = msgs[i]!;
    if (m.role === 'assistant' && i > head && msgs[i - 1]?.role === 'user') {
      tail.unshift(msgs[i - 1]!, m);
      i--;
    } else {
      tail.unshift(m);
    }
    pairs++;
  }
  return head === 1 ? [msgs[0], ...tail] : tail;
}

// ── Turn trace persistence (0.6.7) ──────────────────────────────────────────
// A finished turn's Thinking/Tools record is persisted with the session so a
// reopened chat shows the work that produced an answer, not just the answer.
// Budgets keep workspaceState small: reasoning is the expensive part, so it is
// excerpted hard, while tool payloads stay large enough to be useful.
/** Max characters kept from one reasoning block. */
const TRACE_THINKING_CAP = 1200;
/** Max characters kept from one tool call's serialized arguments. */
const TRACE_ARG_CAP = 600;
/** Max characters kept from one tool result. */
const TRACE_RESULT_CAP = 1200;
/** Max characters for a WHOLE turn's trace (all blocks + calls). */
const TRACE_TURN_CAP = 32000;

/** Largest single argument value kept in a stored trace before it is reduced to
 *  a marker (the live card always has the full value). */
const TRACE_ARG_VALUE_CAP = 400;

/** Serialize a tool call's arguments for storage, capped so a large inline
 *  payload (a whole file body, a long command) cannot bloat the session. Every
 *  key is kept and values are capped in place, so restored cards render the
 *  same arguments (and the same one-line card summary) as a live card. */
export function capTraceArgs(args: Record<string, any> | undefined): Record<string, any> {
  if (!args) return {};
  const keys = Object.keys(args);
  if (keys.length === 0) return {};
  let full: string;
  try {
    full = JSON.stringify(args);
  } catch {
    return {};
  }
  if (full.length <= TRACE_ARG_CAP) return args;

  const capped: Record<string, any> = {};
  let used = 0;
  for (const key of keys) {
    const value = args[key];
    let valueText: string;
    try {
      valueText = JSON.stringify(value);
    } catch {
      valueText = '""';
    }
    let keptValue = value;
    if (typeof value === 'string' && value.length > TRACE_ARG_VALUE_CAP) {
      keptValue = `${value.slice(0, TRACE_ARG_VALUE_CAP)}…(truncated)`;
      valueText = JSON.stringify(keptValue);
    }
    const cost = key.length + (valueText?.length ?? 0) + 4;
    if (used + cost > TRACE_ARG_CAP) continue;
    capped[key] = keptValue;
    used += cost;
  }
  // A single argument larger than the whole budget must still yield a
  // recognizable card rather than an empty argument list.
  if (Object.keys(capped).length === 0 && typeof args[keys[0]!] === 'string') {
    capped[keys[0]!] = `${String(args[keys[0]!]).slice(0, TRACE_ARG_VALUE_CAP)}…(truncated)`;
  }
  return capped;
}

/**
 * Cap a finished turn's trace for storage. Thinking becomes an excerpt; tool
 * cards keep name/status plus capped arguments and result. When the whole turn
 * exceeds TRACE_TURN_CAP the OLDEST segments are dropped first (the most recent
 * tool work is what the user is most likely to look back at) and the trace is
 * flagged so the UI can say it was trimmed.
 */
export function capTurnTrace(entries: TraceEntry[]): StoredTurnTrace | undefined {
  if (!entries || entries.length === 0) return undefined;
  let truncated = false;

  const capped: TraceEntry[] = entries.map(entry => {
    if (entry.kind === 'thinking') {
      const text = entry.text ?? '';
      if (text.length > TRACE_THINKING_CAP) {
        truncated = true;
        return { kind: 'thinking' as const, text: `${text.slice(0, TRACE_THINKING_CAP)}\n…(reasoning excerpt truncated)` };
      }
      return { kind: 'thinking' as const, text };
    }
    const call = entry.call;
    const args = capTraceArgs(call.arguments);
    const result = call.result;
    if (result !== undefined && result.length > TRACE_RESULT_CAP) truncated = true;
    return {
      kind: 'tool' as const,
      call: {
        id: call.id,
        name: call.name,
        arguments: args,
        result: result === undefined
          ? undefined
          : result.length > TRACE_RESULT_CAP
            ? `${result.slice(0, TRACE_RESULT_CAP)}\n…(result truncated)`
            : result,
        showDetails: call.showDetails,
        done: call.done,
      },
    };
  });

  // Whole-turn budget: walk newest → oldest and keep what fits. The newest
  // segment is kept even if it alone exceeds the budget — an empty record
  // restores nothing, while one over-budget card still shows what happened.
  const kept: TraceEntry[] = [];
  let budget = TRACE_TURN_CAP;
  for (let i = capped.length - 1; i >= 0; i--) {
    const size = traceEntrySize(capped[i]!);
    if (size > budget) {
      truncated = true;
      if (kept.length === 0) kept.unshift(capped[i]!);
      break;
    }
    budget -= size;
    kept.unshift(capped[i]!);
  }

  return { entries: kept, ...(truncated ? { truncated: true } : {}) };
}

/** Approximate stored size of one trace entry, in characters. */
function traceEntrySize(entry: TraceEntry): number {
  if (entry.kind === 'thinking') return entry.text?.length ?? 0;
  let args = '';
  try {
    args = JSON.stringify(entry.call.arguments ?? {});
  } catch {
    args = '';
  }
  return entry.call.name.length + args.length + (entry.call.result?.length ?? 0) + 64;
}

/**
 * Pair a live conversation with the Thinking/Tools records stored for it, by
 * assistant content. The conversation buffer itself is provider-shaped
 * (LlmMessage) and deliberately carries no display-only trace, so the stored
 * session record is the source of truth for what the user sees on reopen.
 */
export function withStoredTraces(
  conversation: LlmMessage[],
  stored: Array<{ role: string; content: string; trace?: StoredTurnTrace }>
): Array<{ role: string; content: string; trace?: StoredTurnTrace }> {
  if (stored.length === 0) {
    return conversation.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : '',
    }));
  }
  // Consume stored traces oldest-first so a repeated answer text reuses them in
  // order rather than every copy resolving to the newest record.
  const byContent = new Map<string, StoredTurnTrace[]>();
  for (const m of stored) {
    if (m.role !== 'assistant' || !m.trace) continue;
    const list = byContent.get(m.content);
    if (list) list.push(m.trace);
    else byContent.set(m.content, [m.trace]);
  }
  return conversation.map(m => {
    const content = typeof m.content === 'string' ? m.content : '';
    const queue = m.role === 'assistant' ? byContent.get(content) : undefined;
    const trace = queue && queue.length > 0 ? queue.shift() : undefined;
    return { role: m.role, content, ...(trace ? { trace } : {}) };
  });
}

// ── Wizard focus (sidebar space maximization) ───────────────────────────────
// The wizards (Configuration page, project creation) are full-page overlays
// INSIDE the chat webview. While one is open, the sibling views in the
// adoCode container are hidden via their `${viewId}.toggleVisibility` command
// (the same toggle as the container's Views-menu checkbox), so the chat
// webview hosting the wizard gets the whole container height. Views hidden
// here are restored when the wizard closes; views the user had hidden before
// the wizard stay hidden afterwards (the restore toggle returns them to their
// pre-wizard state).
const WIZARD_SIBLING_VIEWS = ['adoCode.workItems', 'adoCode.status', 'adoCode.worktrees'];
const wizardHiddenViews = new Set<string>();

/**
 * workspaceState key remembering which AGENTS.md sync candidates were
 * declined — offers reappear only when the candidate actually changes, so
 * the check never nags on every workspace load.
 */
const AGENTS_MD_SYNC_KEY = 'adoCode.agentsMdSyncPrior';

/**
 * Id of the most recently CREATED session — what the chat resumes when the
 * stored pointer is missing or names a session that no longer exists.
 */
function newestSessionId(sessions: Session[]): string | undefined {
  const later = (a: Session | undefined, b: Session): Session => {
    if (!a) return b;
    const left = b.createdAt ?? '';
    const right = a.createdAt ?? '';
    return left > right || (left === right && b.id > a.id) ? b : a;
  };
  let newest: Session | undefined;
  let newestFilled: Session | undefined;
  for (const s of sessions) {
    if (!s || typeof s.id !== 'string') continue;
    newest = later(newest, s);
    // An empty session is usually a chat that was minted and never used; the
    // conversation the user came back for is in one that holds messages.
    if (Array.isArray(s.messages) && s.messages.length > 0) newestFilled = later(newestFilled, s);
  }
  return (newestFilled ?? newest)?.id;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'adoCode.chat';
  private _view?: vscode.WebviewView;
  private _editorPanel?: vscode.WebviewPanel;
  /** Turns already folded into the outcome counters (see recordTurnOutcome). */
  private readonly countedTurns = new WeakSet<object>();
  /** Capability hints from the last /models fetch — live data wins over the heuristic. */
  private lastModelInfos: ModelInfo[] = [];
  // Task 24 (H5): wired via setAgentRunner AFTER both exist (services built
  // before the provider in activate()).
  private agentRunner?: AgentRunner;
  private executor?: ToolExecutor;
  // Consent broker for inline-mode mutating tools: tracks the in-flight
  // approve/reject request so the agentic loop never hangs on a missed prompt.
  // Timeout expiry posts promptExpired so the webview clears the card even
  // when it was hidden (full-page wizard/config) at the moment of expiry.
  private readonly consentBroker = createConsentBroker(120_000, (req, action) => {
    this.postMessage({ type: 'promptExpired', requestId: req.requestId, action });
  });
  // Generic confirmation broker for in-chat cards (replaces native dialogs).
  // Same expiry surface: auto-cancel resolves the wait AND clears the card.
  private readonly confirmBroker = createConfirmationBroker(120_000, (req) => {
    this.postMessage({ type: 'promptExpired', requestId: req.requestId, action: 'cancel' });
  });
  // Prompt-timeout pause: while the chat view is hidden (user switched to
  // another view) or a full-page wizard/config is open inside it, pending
  // consent/confirmation timers are frozen so a detour never burns the
  // user's decision time. On return the timers resume with the remaining
  // time and the card is re-posted with a fresh expiresAt.
  private viewHidden = false;
  private wizardOpen = false;
  private promptsPaused = false;
  // True while the editor-area chat panel exists AND its tab is the visible
  // one. Prompt cards render in whichever webview hosts the conversation, so
  // a hidden sidebar must not freeze a card the user is looking at in the
  // editor (and vice versa).
  private editorPanelVisible = false;
  // Auto-refresh timer for work items
  private refreshTimer?: ReturnType<typeof setInterval>;
  /** True when chat content has changed since last refresh cycle. */
  private _dirty = false;
  /** Timestamp of the last user interaction (message sent, config change). */
  private _lastUserInteraction = Date.now();
  /** Idle threshold before a background refresh is allowed (5 minutes). */
  private static readonly IDLE_THRESHOLD_MS = 5 * 60 * 1000;
  // Task 4.1: token usage status bar — wired via setTokenStatusBar from extension.ts
  private tokenStatusBar?: vscode.StatusBarItem;
  // Working indicator: status-bar spinner shown while the LLM turn or any
  // agent run is in flight — visible even when the chat view is hidden.
  private workingBar?: vscode.StatusBarItem;
  private workingDepth = 0;
  private workingActive = false;
  /** Epoch ms the in-flight chat turn started — remote oversight clock. */
  private turnStartedAt: number | undefined;
  // Priority-based context manager — prevents context window overflow by
  // dropping older low-priority messages when the budget is exceeded.
  private contextManager = new ContextManager(128_000);
  private condenser = new ConversationCondenser(this.contextManager);

  // Provider-native token count cache (throttled — see updateTokenStatusBar).
  private nativeTokenCount: { at: number; tokens: number | null } = { at: 0, tokens: null };
  private static readonly NATIVE_COUNT_INTERVAL_MS = 10_000;
  /** Per-turn system prompt snapshot — included in native counts so the
   *  status bar reflects what the providers actually bill on every request. */
  private lastSystemPrompt?: string;
  /** A2: key of the last AUTO-injected editor context (dedupes unchanged
   *  re-sends between turns). */
  private lastAutoContextKey: string | undefined;
  /** B4: max complete user/assistant pairs persisted per session (≈50 msgs). */
  private static readonly MAX_PERSISTED_PAIRS = 25;
  /** Minimum gap between mid-turn transcript checkpoints (ms). */
  private static readonly TURN_CHECKPOINT_MS = 2000;
  /** Cap on the interrupted-turn draft those checkpoints persist. */
  private static readonly MAX_TURN_DRAFT_CHARS = 4000;

  // ── Proposed tasks (generate-tasks review flow) ───────────────────
  /** Active proposed-tasks editor tab, if any. */
  private proposedTasksEditor?: vscode.TextEditor;
  /** Event emitter for proposed-tasks file saves — the save handler fires this so
   *  the confirmation flow can read the editor content after close. */
  private readonly proposedTasksSaveEmitter = new vscode.EventEmitter<vscode.Uri>();
  /** Map from parent work item ID to proposed tasks awaiting creation. */
  private proposedTasksByParent = new Map<number, ProposedTask[]>();
  /** Disposable for the onDidSaveTextDocument listener (cleaned up on dispose). */
  private proposedTasksSaveDisposable?: vscode.Disposable;

  // ── Single task draft (AI create_work_item preview flow) ────────────────
  // ── Work item drafts (create_work_item review queue) ─────────────────
  /**
   * Rows drafted by `create_work_item`, reviewed by the user in ANY order.
   * The old flow wrote a staging file, opened it and awaited one confirmation
   * card, so a turn that drafted several items could only be reviewed in
   * generation order.
   */
  /**
   * Persist the review queue across window reloads (28010). Hydration happens
   * here rather than in the field initialiser because the snapshot lives in the
   * extension context, which the provider does not own.
   *
   * Storage is a versioned envelope (`{ v, drafts }`) so a blob written by a
   * different build is recognised as such instead of being coerced into rows
   * that look plausible and behave wrongly. Version 1 was a bare array.
   */
  attachDraftQueuePersistence(state: vscode.Memento, key = 'adoCode.workItemDrafts'): void {
    // The queue and its selection share a scope and a lifetime, so they are
    // attached together — a restored queue with a lost selection would show
    // rows the reviewer had ticked as unticked.
    setDraftSelectionStore(createWorkspaceSelectionStore(state, key + 'Selection'));
    if (this.draftsPersistenceAttached) return;
    this.draftsPersistenceAttached = true;

    const persist = (snapshot: WorkItemDraftSnapshot): void => {
      // Fire-and-forget: a failed save must never break the review flow.
      void Promise.resolve(state.update(key, encodeDraftQueue(snapshot))).catch(() => undefined);
    };

    const stored = decodeDraftQueue(state.get<unknown>(key));

    if (stored.kind === 'ok') {
      // hydrate() normalises: a `creating` row becomes `failed` (the reload may
      // have killed an in-flight POST), a `blocked` row returns to `accepted`
      // (its dependency is re-decided on the next pump), malformed rows are
      // dropped. Saving the RESULT is what makes storage converge — writing the
      // raw rows back instead left every reload re-deriving the same demotions
      // from a blob that never changed.
      this.workItemDrafts.hydrate(stored.items);
      // hydrate() early-returns on an empty input, so a stored blob that
      // restores to zero rows would otherwise linger forever.
      persist(this.workItemDrafts.list());
    }

    // A newer build owns the key: leave it exactly as found rather than
    // downgrading it into this build's row shape. Nothing is saved until a
    // later release writes the queue again.
    if (stored.kind === 'unsupported') return;

    // Subscribe AFTER the hydrate save above, so a restored queue is written
    // exactly once and later mutations persist as they happen.
    this.workItemDrafts.onChange(persist);
  }

  private draftsPersistenceAttached = false;

  /**
   * Fires when a NEW row is queued — never on accept / reject / finalize. The
   * host listens so the Work Item Drafts page can open itself: a row in a page
   * nobody opened is a row nobody reviews.
   */
  private readonly draftQueuedEmitter = new vscode.EventEmitter<void>();
  /** See `draftQueuedEmitter`. */
  readonly onDidDraftWorkItem = this.draftQueuedEmitter.event;

  private readonly workItemDrafts = new WorkItemDraftQueue(
    (draft, ctx) => this.createDraftInAdo(draft, ctx),
  );

  // ── Session persistence (Task 2) ──────────────────────────────────
  /** Workspace-folder key — the stable part of session scoping. */
  private get folderKey(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? 'default';
  }

  /**
   * Folder-scoped session key. Deliberately EXCLUDES the active ADO project.
   *
   * `activeProject()` is not stable across the lifetime of a turn: it is empty
   * during activation and then flips once the org resolves (org switch, work-item
   * open, settings settle). Folding it into the key made `getActiveSessionId()`
   * read a different entry after the flip, so `ensureSession()` saw `null` and
   * minted a brand-new session id — a fresh session on every request.
   *
   * The project is now recorded per session (`Session.project`) as an attribute,
   * not baked into the storage key.
   */
  private get sessionKey(): string {
    return this.folderKey;
  }

  private get sessionsStorageKey(): string {
    return `adoCode.sessions:${this.sessionKey}`;
  }

  private get activeSessionKey(): string {
    return `adoCode.activeSessionId:${this.sessionKey}`;
  }

  /**
   * Crash-safe on-disk copy of the sessions (see SessionMirror). `workspaceState`
   * is debounced and loses writes when the machine goes down; this does not.
   */
  private readonly sessionMirror = new SessionMirror(
    () => this.sessionMirrorDir(),
    () => this.folderKey,
  );
  /**
   * Per-session write chain. Transcript writes must land in the order they were
   * issued: a mid-turn checkpoint that resolved late would otherwise overwrite
   * the turn's final answer with its own "interrupted" draft.
   */
  private readonly persistQueue = new Map<string, Promise<void>>();

  /**
   * Where the durable mirror lives: `.ado-code/sessions/<scope>/` — inside the
   * workspace's gitignored, VSIX-excluded scratch dir, never in source. Undefined
   * when no folder is open (sessions are not folder-scoped then either).
   */
  private sessionMirrorDir(): string | undefined {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return undefined;
    let scope = 'default';
    try {
      const key = this.folderKey;
      if (key) {
        // Readable tail + short hash: two folders can never share a mirror, and
        // the directory stays recognisable when debugging.
        let hash = 0;
        for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
        const readable = key.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-40);
        scope = `${readable || 'folder'}-${(hash >>> 0).toString(36)}`;
      }
    } catch {
      scope = 'default';
    }
    return path.join(root, '.ado-code', 'sessions', scope);
  }

  private getSessions(): Session[] {
    return this._context.workspaceState.get<Session[]>(this.sessionsStorageKey, []);
  }

  private async saveSessions(sessions: Session[]): Promise<void> {
    // Mirror FIRST: it is the only write that is guaranteed to be on disk when a
    // hard shutdown hits (Memento's update() is debounced), so it must not
    // depend on the workspaceState write below having landed.
    this.sessionMirror.write(sessions, this.getActiveSessionId());
    await this._context.workspaceState.update(this.sessionsStorageKey, sessions);
  }

  /**
   * Crash recovery: adopt the durable mirror where it is AHEAD of workspaceState.
   *
   * A Memento update is debounced, so a shutdown (lid closed, power cut, forced
   * kill) can drop a write whose promise already resolved. The mirror is fsync'd
   * before that update is even issued, which makes it the surviving copy; here
   * it is folded back in — including a turn that was still running when the
   * machine went down (checkpointed mid-turn).
   */
  /** Settled mirror-restore promise — see ensureRestored(). */
  private restorePromise?: Promise<void>;

  /** Set only by an explicit clear, the one write allowed to empty a transcript. */
  private allowEmptyPersist = false;

  /**
   * Run the mirror restore EXACTLY once. The constructor starts it before the
   * webview exists and resolveWebviewView awaits it again; two concurrent runs
   * merge the same stale snapshot, and the late one could land a write after the
   * chat had already rendered the restored messages.
   */
  private ensureRestored(): Promise<void> {
    if (!this.restorePromise) {
      this.restorePromise = this.restoreFromMirror().catch((err) => {
        console.warn(`[ado-code] chat mirror restore failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return this.restorePromise;
  }

  private async restoreFromMirror(): Promise<void> {
    let mirrored: MirroredSessions | undefined;
    try {
      mirrored = this.sessionMirror.read();
    } catch {
      return; // unreadable mirror → keep the Memento copy
    }
    if (!mirrored) return;
    const stored = this.getSessions();
    const merged = SessionMirror.merge(
      stored,
      mirrored.sessions,
      this.getActiveSessionId(),
      mirrored.activeSessionId,
    );
    const changed = merged.added.length > 0 || merged.replaced.length > 0;
    if (changed) {
      this.resetConversationCaches();
      await this.saveSessions(merged.sessions);
    }
    // WHICH session reopens matters as much as the transcripts: an empty pointer
    // (the Memento's `activeSessionId` is debounced exactly like the list, and a
    // new chat wrote the list before the pointer) left the panel blank, so the
    // user's next message minted a fresh session and the conversation they were
    // in appeared to be gone. Never leave the pointer unnamed while sessions
    // exist — resume the newest one instead.
    const known = new Set(merged.sessions.map(s => s.id));
    const storedActive = this.getActiveSessionId();
    const activeSessionId =
      merged.activeSessionId && known.has(merged.activeSessionId)
        ? merged.activeSessionId
        : storedActive && known.has(storedActive)
          ? storedActive
          : newestSessionId(merged.sessions);
    if (activeSessionId && activeSessionId !== storedActive) {
      await this.setActiveSessionId(activeSessionId);
    } else if (activeSessionId) {
      // The Memento is intact but the index may still lack the pointer (a full
      // mirror write only happens when the LIST changes) — record it now so a
      // later hard exit still resumes this session.
      this.sessionMirror.writePointer(activeSessionId);
    }
    if (changed || activeSessionId !== storedActive) {
      logger.info(
        `Chat: resumed ${activeSessionId ?? 'no session'} from the session mirror ` +
          `(${merged.added.length} added, ${merged.replaced.length} replaced, ` +
          `${merged.sessions.length} known)`,
      );
    }
  }

  /**
   * Mint a unique session id.  `new Date().toISOString()` has only millisecond
   * resolution, so two sessions created within the same millisecond (a rapid
   * "New Session", or a wizard that opens a fresh session per work item) would
   * otherwise collide — and because the id is the active-session key, the
   * second session would never become active. Suffix a counter until the id is
   * unique among the sessions already stored.
   */
  private newSessionId(): string {
    const base = new Date().toISOString();
    const taken = new Set(this.getSessions().map(s => s.id));
    let id = base;
    let n = 1;
    while (taken.has(id)) {
      id = `${base}-${n++}`;
    }
    return id;
  }

  private getActiveSessionId(): string | null {
    return this._context.workspaceState.get<string | null>(this.activeSessionKey, null);
  }

  private async setActiveSessionId(id: string): Promise<void> {
    // Memento write first (it is what the next launch reads when it is intact)…
    await this._context.workspaceState.update(this.activeSessionKey, id);
    // …then the fsync'd mirror pointer: the Memento is debounced, and the session
    // never reopens on its own if the pointer is the write that gets dropped.
    this.sessionMirror.writePointer(id);
  }

  /**
   * Migrate legacy chatHistory:{folder} to the session-based storage.
   * Wraps old messages into a single Session if no sessions exist yet.
   */
  private async migrateFromLegacyHistory(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? 'default';
    const legacyKey = `adoCode.chatHistory:${folder}`;
    const legacyHistory = this._context.workspaceState.get<LlmMessage[]>(legacyKey, []);
    const existingSessions = this.getSessions();
    if (legacyHistory.length > 0 && existingSessions.length === 0) {
      const session: Session = {
        id: new Date().toISOString(),
        name: 'Migrated Session',
        createdAt: new Date().toISOString(),
        messages: legacyHistory.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' })),
      };
      await this.saveSessions([session]);
      await this.setActiveSessionId(session.id);
      // Clean up legacy key
      await this._context.workspaceState.update(legacyKey, undefined);
      logger.info('Chat: migrated legacy history to session storage');
    }
  }

  /**
   * One-time migration from the old project-scoped session keys
   * (`adoCode.sessions:<folder>:<project>` / `adoCode.activeSessionId:<folder>:<project>`)
   * to the folder-scoped bucket. Legacy buckets are merged (deduped by session
   * id, oldest→newest) and the newest legacy active id wins when nothing is
   * active yet. Legacy keys are removed once folded in. Safe to run repeatedly.
   */
  private async migrateProjectScopedSessions(): Promise<void> {
    const ws = this._context.workspaceState;
    if (typeof (ws as any).keys !== 'function') return; // Memento mock without keys()

    // The legacy key appends `:<project>` to the folder, so the prefix includes
    // the separator — which also guarantees the new folder-scoped key never matches.
    const sessionsPrefix = 'adoCode.sessions:';
    const activePrefix = 'adoCode.activeSessionId:';
    const folderPrefix = `${this.folderKey}:`;
    const keys = ws.keys();
    const legacySessionKeys = keys.filter(
      k => k.startsWith(sessionsPrefix) && k.slice(sessionsPrefix.length).startsWith(folderPrefix)
    );
    const legacyActiveKeys = keys.filter(
      k => k.startsWith(activePrefix) && k.slice(activePrefix.length).startsWith(folderPrefix)
    );
    if (!legacySessionKeys.length && !legacyActiveKeys.length) return;

    const merged = this.getSessions();
    const seen = new Set(merged.map(s => s.id));
    for (const key of legacySessionKeys) {
      for (const s of ws.get<Session[]>(key, []) ?? []) {
        if (s && s.id && !seen.has(s.id)) {
          seen.add(s.id);
          merged.push(s);
        }
      }
    }
    merged.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    await this.saveSessions(merged);

    // Only adopt a legacy active id when the folder bucket has none of its own.
    if (!this.getActiveSessionId()) {
      let newest: Session | null = null;
      for (const key of legacyActiveKeys) {
        const id = ws.get<string>(key, '');
        const s = id ? merged.find(x => x.id === id) : undefined;
        if (s && (!newest || s.createdAt > newest.createdAt)) newest = s;
      }
      if (newest) await this.setActiveSessionId(newest.id);
    }

    for (const key of [...legacySessionKeys, ...legacyActiveKeys]) {
      await ws.update(key, undefined);
    }
    logger.info(`Chat: migrated ${legacySessionKeys.length} project-scoped session bucket(s) to folder scope`);
  }

  /**
   * Fold a finished turn into the persistent outcome counters (AI-engineering
   * roadmap #1, stage 1). These counters OBSERVE — they never gate anything — so
   * this is fire-and-forget and idempotent per turn (`turnKey` is the abort
   * controller, which is created once per run): a metrics failure must never be
   * able to fail a turn, and a turn must never be counted twice.
   */
  private recordTurnOutcome(
    turnKey: object,
    mode: string,
    result:
      | { signals?: TurnSignals; loopDetected?: boolean; reachedIterationLimit?: boolean }
      | undefined,
    flags: { aborted?: boolean; error?: boolean } = {}
  ): void {
    if (this.countedTurns.has(turnKey)) return;
    this.countedTurns.add(turnKey);
    const record: TurnRecord = {
      at: new Date().toISOString(),
      mode,
      outcome: classifyTurnOutcome({
        ...flags,
        loopDetected: result?.loopDetected,
        reachedIterationLimit: result?.reachedIterationLimit,
      }),
      signals: { ...(result?.signals ?? emptyTurnSignals()) },
    };
    void this.services.outcomes.record(record);
  }

  /**
   * Built per call so a changed `adoCode.enter.portalUrl` is picked up on the
   * next request without restarting the extension host.
   */
  private enterPortalService(): EnterPortalService {
    return new EnterPortalService({
      secrets: {
        get: async key => this._context.secrets.get(key),
        store: async (key, value) => {
          await this._context.secrets.store(key, value);
        },
        delete: async key => {
          await this._context.secrets.delete(key);
        },
      },
      logger,
      settings: enterSettingsPort(),
      portalBaseUrl,
    });
  }

  /**
   * enter.ne1.dev portal requests from the Setup Wizard and the Configuration
   * page. Every answer is an `enterPortalResult` of the same shape — success or
   * failure — and always carries the CURRENT status, so a surface never keeps
   * rendering a "signed in" badge after its cookie was rejected.
   */
  private async handleEnterPortal(message: EnterPortalRequestMessage): Promise<void> {
    const service = this.enterPortalService();
    const reply = async (payload: { ok: boolean; error?: string; credentials?: unknown; usage?: unknown }) => {
      this.postMessage({
        type: 'enterPortalResult',
        request: message.request,
        requestId: message.requestId,
        ...payload,
        status: await service.status(),
      });
    };

    try {
      switch (message.request) {
        case 'status': {
          await reply({ ok: true });
          return;
        }
        case 'signIn': {
          const email = message.email?.trim() ?? '';
          if (!email || !message.password) {
            await reply({ ok: false, error: 'Email and password are required.' });
            return;
          }
          const outcome = await service.signIn(email, message.password);
          // The wizard fills its own form and saves on "Save & Continue"; the
          // Configuration page asks for the settings write to happen now.
          if (message.apply) {
            const model = pickAppliedModel(
              message.model || service.currentModel(),
              outcome.credentials.models,
            );
            await service.applyCredentials(outcome.credentials, model);
            this.postMessage({ type: 'fullConfig', config: this._allSettings() });
          }
          await reply({ ok: true, credentials: outcome.credentials });
          return;
        }
        case 'signOut': {
          await service.signOut();
          await reply({ ok: true });
          return;
        }
        case 'usage': {
          await reply({ ok: true, usage: await service.usage() });
          return;
        }
        case 'regenerate': {
          const rotated = await service.regenerate();
          this.postMessage({ type: 'fullConfig', config: this._allSettings() });
          await reply({ ok: true, credentials: { key: rotated.key, expiresAt: rotated.expiresAt } });
          return;
        }
        default:
          await reply({ ok: false, error: `Unknown enter.ne1.dev request: ${String(message.request)}` });
          return;
      }
    } catch (err) {
      logger.error('enter.ne1.dev request failed', describeEnterPortalError(err));
      await reply({ ok: false, error: describeEnterPortalError(err) });
    }
  }

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly services: Services,
    // H11: the provider needs ExtensionContext for workspaceState (Q4 history,
    // org switching) and for the tree-refresh callback (C7).
    private readonly _context: vscode.ExtensionContext,
    private readonly onItemsFetched?: (items: any[], currentUser?: string) => void
  ) {
    // Opening or swapping the workspace folder changes what the chat can offer
    // (`/new-service`), and that gate rides on the config — re-broadcast it
    // instead of waiting for the next settings save.
    // Optional chain: unit tests build the provider over a bare context stub, and a
    // missing subscriptions array must not stop the constructor.
    this._context.subscriptions?.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.postConfig())
    );
    // Restore the last-used tree mode (My / All / Unassigned), if any.
    const stored = this._context.workspaceState?.get<string>('adoCode.workItemsMode');
    if (stored === 'mine' || stored === 'all' || stored === 'unassigned') {
      this.workItemsMode = stored;
    }
    // Crash recovery runs here as well as on webview resolve: the chat can be
    // reopened in an editor tab (a different attach path), and a shutdown
    // mid-turn is exactly when the mirror must be consulted before ANYTHING
    // reads the session list.
    void this.ensureRestored();
    // The console mirrors the plan (goal + to-do list) — every store write,
    // whether it came from `set_goal`, `update_todo_list` or an automatic tick,
    // reaches the phone without the turn loop having to remember to forward it.
    // Optional call: a lightweight caller (test harness, embedded host) may hand
    // over a bare TodoStore stub, and a missing mirror must never stop the chat
    // provider from being constructed.
    this.services.todos?.onDidChange?.(() => this.broadcastPlan());
  }

  /** Which dataset the merged work items tree shows. */
  public getWorkItemsMode(): WorkItemsMode {
    return this.workItemsMode;
  }

  /** Switch the tree's dataset and refresh it. */
  public async setWorkItemsMode(mode: WorkItemsMode): Promise<void> {
    if (mode === this.workItemsMode) return;
    this.workItemsMode = mode;
    void this._context.workspaceState?.update('adoCode.workItemsMode', mode);
    await this.refreshWorkItems();
  }

  /** C10: swap the services bundle after org switch / config change. */
  public setServices(services: Services): void {
    (this as any).services = services;
    // H-5 fix: rebuild the executor too — it captured the OLD services closure.
    if (this.agentRunner) this.setAgentRunner(this.agentRunner);
    // The new bundle carries a fresh TodoStore — re-point it at the open chat.
    this.syncTodoSession();
  }

  // ── Session to-do list ────────────────────────────────────────────

  /**
   * Point the To-do view at the session whose chat is on screen. The store
   * owns "which list is live", so every surface (tree, badge, AI tool) reads
   * the same answer; the tree re-renders from the store's change event.
   */
  private syncTodoSession(): void {
    const id = this.getActiveSessionId();
    this.services.todos.setActiveSession(id || null, id ? this.activeSessionName() : undefined);
    // A different session means a different plan; push it so the console does
    // not keep showing the previous session's goal and to-dos.
    this.broadcastPlan();
  }

  /** Display name of the active chat session (used for the to-do file record). */
  private activeSessionName(): string | undefined {
    const id = this.getActiveSessionId();
    if (!id) return undefined;
    return this.getSessions().find(s => s.id === id)?.name;
  }

  /** Task 4.1: wire the token-usage status bar after creation in extension.ts. */
  public setTokenStatusBar(bar: vscode.StatusBarItem): void {
    this.tokenStatusBar = bar;
  }

  /** Wire the working indicator (created in extension.ts). */
  public setWorkingStatusBar(bar: vscode.StatusBarItem): void {
    this.workingBar = bar;
  }

  /**
   * Track in-flight processing (LLM turns + agent runs) with a depth counter
   * so overlapping work keeps the spinner spinning until ALL of it finishes.
   * Survives webview hide/dispose — the indicator is host-side. show()/hide()
   * fire only on active↔idle transitions.
   */
  public setWorking(working: boolean): void {
    this.workingDepth = Math.max(0, this.workingDepth + (working ? 1 : -1));
    const active = this.workingDepth > 0;
    if (!this.workingBar || active === this.workingActive) return;
    this.workingActive = active;
    if (active) {
      this.workingBar.text = '$(sync~spin) Working…';
      this.workingBar.tooltip = 'ADO Code is processing (LLM turn or agent run)';
      this.workingBar.show();
    } else {
      this.workingBar.text = '';
      this.workingBar.hide();
    }
  }

  /**
   * Update the working indicator's text with what the AI is currently doing
   * (e.g. "tool: edit_file", "thinking…"). Only applies while a turn is
   * actually in flight.
   */
  private setWorkingDetail(detail: string): void {
    if (this.workingBar && this.workingActive) {
      this.workingBar.text = `$(sync~spin) Working… ${detail}`;
    }
  }

  /** H10 fix: wire the tool executor concretely once the runner exists. */
  public setAgentRunner(runner: AgentRunner): void {
    this.agentRunner = runner;
    // Executor depends on the runner — build it once both are available.
    this.executor = createToolExecutor(this.services, this._context, {
      onUpdateState: (id, state) => this.updateWorkItemState(id, state),
      onDelegate: (prompt, agent) => this.delegateToAgent(prompt, agent),
      onSubagent: (task, signal) => this.runSearchSubagent(task, signal),
      // Consent: inline mode mutating tools flow through the webview consent
      // card (Approve/Reject), with a native QuickPick fallback when the
      // webview isn't available, and a hard timeout so the agentic loop can
      // never block on an unanswered prompt.
      onApprove: async (name, args) => this.requestConsent(name, args),
      // Merge flow for finished agent runs: commit → push → PR.
      onCommitWorktree: async (runId, message, allowFailed) => {
        const run = this.agentRunner?.listRuns().find(r => r.id === runId);
        if (!run) return { committed: false, reason: `run '${runId}' not found` };
        if (run.status === 'running') return { committed: false, reason: `run '${runId}' is still running — wait for it to finish` };
        if (run.status === 'failed' && !allowFailed) return { committed: false, reason: `run '${runId}' failed — commit only after reviewing (or pass allowFailed)` };
        // AD-04: no work item → the run title alone, never `ADO-?: …`.
        const msg = message || defaultRunCommitMessage(run);
        return this.services.git.commitWorktreeChanges(runId, msg);
      },
      onPushWorktree: async (runId) => this.services.git.pushWorktreeBranch(runId),
      onCreatePullRequest: async (runId, title, description) => {
        const run = this.agentRunner?.listRuns().find(r => r.id === runId);
        if (!run) throw new Error(`run '${runId}' not found`);
        if (!run.branch) throw new Error(`run '${runId}' has no branch — nothing to merge`);
        const base = await this.services.git.getBaseBranch();
        // Guardrail: refuse PRs targeting protected branches (default main/master).
        const protectedBranches = getSettings().gitProtectedBranches;
        if (protectedBranches.includes(base)) {
          throw new Error(`refusing to create a PR targeting protected branch '${base}'`);
        }
        const repo = path.basename(this.services.git.workspaceRoot) || 'repo';
        // AD-04: prompt-only runs render the bare run title instead of `ADO-?: …`.
        const prTitle = title || defaultRunPrTitle(run);
        return this.services.ado.createPullRequest(
          this.activeProject(), repo, run.branch, base, prTitle, description
        );
      },
      // Conflict surfacing: when the PR reports conflicts, fetch the
      // base/our/their contents of each conflicted file so the LLM can
      // resolve them (read-only; edits go through edit_file/apply_diff on
      // the worktree path, then commit + push again).
      onResolvePrConflicts: async (runId) => {
        const run = this.agentRunner?.listRuns().find(r => r.id === runId);
        if (!run) throw new Error(`run '${runId}' not found`);
        if (!run.branch) throw new Error(`run '${runId}' has no branch`);
        const base = await this.services.git.getBaseBranch();
        const conflicts = await getMergeConflicts(
          this.services.git.workspaceRoot, base, run.branch
        );
        return conflicts.map(c => ({
          path: c.path,
          worktreePath: `.ado-code/worktrees/${runId}/${c.path}`,
          base: c.base,
          ours: c.ours,
          theirs: c.theirs,
          truncated: c.truncated,
        }));
      },
      // Create work item: open editor tab for review, then create on confirm.
      onCreateWorkItem: async (args) => this.enqueueWorkItemDraft(args),
      // Session to-do list: the AI's ledger is scoped to the chat session the
      // turn belongs to, resolved lazily so a mid-session switch cannot write
      // the previous session's list.
      getSessionId: () => this.getActiveSessionId(),
      getSessionName: () => this.activeSessionName(),
    });
    this.executor.setMode(getSettings().mode);
  }

  // ── Proposed tasks: parse, display, save, create ──────────────────

  /**
   * Resolve ADO rich-text attachment images (<img src=...> pointing at the
   * org's attachment endpoint) into inline data: URLs before the detail is
   * posted to the webview — the raw attachment URLs require authentication
   * a webview cannot attach, so they would render as broken images.
   */
  private async resolveWorkItemImages<T>(item: T): Promise<T> {
    const out: any = { ...(item as any) };
    for (const key of ['description', 'acceptanceCriteria', 'reproSteps', 'systemInfo'] as const) {
      if (typeof out[key] === 'string' && out[key].includes('<img')) {
        out[key] = await this.services.ado.resolveImagesInHtml(out[key]);
      }
    }
    if (Array.isArray(out.comments)) {
      out.comments = await Promise.all(out.comments.map(async (c: any) =>
        typeof c?.text === 'string' && c.text.includes('<img')
          ? { ...c, text: await this.services.ado.resolveImagesInHtml(c.text) }
          : c
      ));
    }
    return out as T;
  }

  /**
   * Extract proposed tasks from the AI response. Looks for a
   * "## PROPOSED_TASKS" heading (case/underscore tolerant) followed by
   * either a JSON code block or a numbered markdown list.
   * Returns the parsed tasks and the analysis text (everything before the heading).
   */
  /**
   * Normalise a parsed breakdown, carrying the two nesting fields. `localId` /
   * `parentLocalId` are the ONLY way a breakdown can express a draft parent,
   * so they must survive parsing — `enqueueMany` resolves `parentLocalId`
   * against the batch and silently flattens the row if it never arrived.
   */
  private toProposedTasks(raw: unknown): ProposedTask[] {
    if (!Array.isArray(raw)) return [];
    const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
    return raw
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
      .map((entry) => ({
        localId: asText(entry.localId) || undefined,
        parentLocalId: asText(entry.parentLocalId) || undefined,
        workItemType: asText(entry.workItemType) || 'Task',
        title: asText(entry.title),
        description: asText(entry.description),
        acceptanceCriteria: asText(entry.acceptanceCriteria),
        assignedTo: asText(entry.assignedTo),
        tags: asText(entry.tags),
      }))
      .filter((task) => task.title.length > 0);
  }

  private parseProposedTasks(text: string): { analysis: string; tasks: ProposedTask[] } | null {
    const markerMatch = text.match(/^#{1,6}\s*proposed[_ ]?tasks\s*$/im);
    if (!markerMatch || markerMatch.index === undefined) return null;
    const analysis = text.substring(0, markerMatch.index).trim();
    const block = text.substring(markerMatch.index + markerMatch[0].length);

    // 1) Structured JSON under a code fence (```json, ```JSON, or bare ```).
    //    The generated-tasks prompt asks for ```json; models occasionally
    //    capitalize the language tag or omit it entirely.
    const jsonMatch = block.match(/```\s*(?:json)?\s*([\s\S]*?)```/i);
    if (jsonMatch && jsonMatch[1].trim().startsWith('[')) {
      try {
        const tasks = this.toProposedTasks(JSON.parse(jsonMatch[1].trim()));
        if (tasks.length > 0) return { analysis, tasks };
      } catch { /* fall through to the list fallback */ }
    }

    // 2) A bare JSON array without any fence (models sometimes skip it).
    const bareMatch = block.match(/\[[\s\S]*\]/);
    if (bareMatch) {
      try {
        const tasks = this.toProposedTasks(JSON.parse(bareMatch[0]));
        if (tasks.length > 0) return { analysis, tasks };
      } catch { /* fall through to the list fallback */ }
    }

    // 3) Fallback: a numbered markdown list ("1. Title — description").
    //    Models frequently answer "Break it down…" with a numbered list
    //    instead of the JSON fence; without this fallback the whole batch
    //    silently never reaches the review editor / ADO.
    const listTasks: ProposedTask[] = [];
    const listRe = /^\s*\d+[.)]\s+(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = listRe.exec(block)) !== null) {
      const title = m[1].trim().replace(/\*\*/g, '').trim();
      if (title) {
        listTasks.push({ workItemType: 'Task', title, description: '', acceptanceCriteria: '', assignedTo: '', tags: '' });
      }
    }
    if (listTasks.length > 0) return { analysis, tasks: listTasks };

    return null;
  }

  /**
   * Format proposed tasks as a markdown document with checkboxes for the editor tab.
   * Each task is a section with a checkbox, type badge, and fields.
   */
  private formatTasksForEditor(parentId: number, parentTitle: string, tasks: ProposedTask[]): string {
    const lines: string[] = [
      `# Proposed Tasks for #${parentId}: ${parentTitle}`,
      '',
      `> **Review and uncheck tasks you don't want to create, then Save (Ctrl+S).**`,
      '',
    ];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      lines.push(`## [x] Task ${i + 1}: ${t.title}`);
      if (t.localId) lines.push(`- **Local Id:** ${t.localId}`);
      if (t.parentLocalId) lines.push(`- **Parent Local Id:** ${t.parentLocalId}`);
      lines.push(`- **Type:** ${t.workItemType}`);
      if (t.description) lines.push(`- **Description:** ${t.description}`);
      if (t.acceptanceCriteria) lines.push(`- **Acceptance Criteria:** ${t.acceptanceCriteria}`);
      if (t.assignedTo) lines.push(`- **Assigned To:** ${t.assignedTo}`);
      if (t.tags) lines.push(`- **Tags:** ${t.tags}`);
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * Open an editor tab with proposed tasks and wire up the save handler.
   * Shows a helpful message in chat explaining the workflow.
   * On save, shows a confirmation card so the user can create the tasks.
   */
  private async showProposedTasksInEditor(
    parentId: number,
    parentTitle: string,
    tasks: ProposedTask[],
  ): Promise<void> {
    // Ensure .ado-code directory exists
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!workspaceRoot) return;
    const adoDir = vscode.Uri.joinPath(workspaceRoot, '.ado-code');
    try { await vscode.workspace.fs.createDirectory(adoDir); } catch { /* exists */ }

    // ADO-27357: one fixed staging file, overwritten each time, deleted once
    // the draft is created or cancelled — never a per-call unique name.
    const filePath = this.proposedTasksDraftUri();
    if (!filePath) return; // no workspace folder — nothing to stage
    const content = this.formatTasksForEditor(parentId, parentTitle, tasks);

    // Write the file
    await vscode.workspace.fs.writeFile(filePath, Buffer.from(content, 'utf8'));

    // Open in editor
    const doc = await vscode.workspace.openTextDocument(filePath);
    this.proposedTasksEditor = await vscode.window.showTextDocument(doc, { preview: false });

    // Store tasks for reference
    this.proposedTasksByParent.set(parentId, tasks);

    // Show instructions in chat (using blockquote for visibility)
    this.postMessage({
      type: 'assistantMessage',
      content: `> 📝 **Proposed tasks for #${parentId}: ${parentTitle}**\n> \n> I've created ${tasks.length} task(s) in the editor tab. You can:\n> 1. **Edit** the task details (title, description, acceptance criteria, etc.)\n> 2. **Uncheck** tasks you don't want by changing \`[x]\` to \`[ ]\`\n> 3. **Save** the file (Ctrl+S) when ready\n> \n> After saving, I'll ask if you want to create the selected tasks in ADO.`,
      done: true,
    });

    // Wire up the save handler — listen for saves on this specific file
    // When the user saves, show the confirmation card
    this.proposedTasksSaveDisposable?.dispose();
    this.proposedTasksSaveDisposable = vscode.workspace.onDidSaveTextDocument(async (savedDoc) => {
      if (savedDoc.uri.fsPath === filePath.fsPath) {
        // Show confirmation card after user saves
        const confirmOptions: ConfirmationOption[] = [
          { label: '✅ Create Selected Tasks', value: 'create' },
          { label: '✏️ Edit Tasks Again', value: 'edit' },
          { label: '❌ Cancel', value: 'cancel' },
        ];
        const decision = await this.requestConfirmation(
          'Create Tasks in ADO',
          `Ready to create the checked tasks? Unchecked tasks will be skipped.`,
          confirmOptions,
        );

        if (decision === 'create') {
          await this.createProposedTasksFromEditor(parentId, filePath);
        } else if (decision === 'edit') {
          // Re-focus the editor so the user can continue editing
          this.proposedTasksEditor?.show();
        }
        // On cancel: close the tab and drop the staging file — nothing to keep.
        if (decision === 'cancel') {
          await this.deleteStagingFile(this.proposedTasksDraftUri());
          await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        }
      }
    });
  }

  /** Fixed path of the proposed-tasks staging file (one at a time). */
  private proposedTasksDraftUri(): vscode.Uri | undefined {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    return root ? vscode.Uri.joinPath(root, '.ado-code', 'proposed-tasks.md') : undefined;
  }

  /**
   * Delete an ephemeral staging artifact. Ephemeral state belongs in memory:
   * the only reason these files exist is that the user may edit them, so they
   * are removed as soon as their one purpose is served.
   */
  private async deleteStagingFile(uri: vscode.Uri | undefined): Promise<void> {
    if (!uri) return;
    try {
      await vscode.workspace.fs.delete(uri, { useTrash: false });
    } catch {
      /* already gone — nothing to clean up */
    }
  }

  /**
   * Parse the editor content for checked tasks and create them in ADO.
   * Checks for existing child items with matching titles to prevent duplicates.
   */
  private async createProposedTasksFromEditor(parentId: number, fileUri: vscode.Uri): Promise<void> {
    try {
      const bytes = await vscode.workspace.fs.readFile(fileUri);
      const content = Buffer.from(bytes).toString('utf8');
      const tasks = this.parseCheckedTasks(content);

      if (tasks.length === 0) {
        vscode.window.showWarningMessage('ADO Code: no tasks selected (all unchecked).');
        return;
      }

      const project = this.activeProject();

      // Check for existing child items to prevent duplicates
      let existingChildren: Array<{ id: number; title: string }> = [];
      try {
        const children = await this.services.ado.getChildWorkItems(project, parentId);
        existingChildren = children.map(c => ({ id: c.id, title: c.fields?.['System.Title'] || '' }));
      } catch (err) {
        logger.warn('Chat: failed to fetch existing child items for duplicate check', err);
        // Continue without duplicate check if we can't fetch children
      }

      // Find potential duplicates (case-insensitive title match)
      const duplicates: Array<{ task: ProposedTask; existing: { id: number; title: string } }> = [];
      const tasksToCreate: ProposedTask[] = [];

      for (const task of tasks) {
        const existing = existingChildren.find(
          e => e.title.toLowerCase() === task.title.toLowerCase()
        );
        if (existing) {
          duplicates.push({ task, existing });
        } else {
          tasksToCreate.push(task);
        }
      }

      // If duplicates found, ask user what to do
      let decision: string | null = 'all'; // Default: create all
      if (duplicates.length > 0) {
        const duplicateList = duplicates.map(d => 
          `- **"${d.task.title}"** matches existing #${d.existing.id}`
        ).join('\n');

        const confirmOptions: ConfirmationOption[] = [
          { label: '✅ Create Only Non-Duplicates', value: 'skip' },
          { label: '⚠️ Create All (Including Duplicates)', value: 'all' },
          { label: '❌ Cancel', value: 'cancel' },
        ];

        decision = await this.requestConfirmation(
          'Duplicate Tasks Found',
          `Found ${duplicates.length} task(s) with matching titles:\n\n${duplicateList}\n\nWhat would you like to do?`,
          confirmOptions,
        );

        if (decision === null || decision === 'cancel') {
          return;
        } else if (decision === 'skip') {
          // Only create non-duplicate tasks
          if (tasksToCreate.length === 0) {
            vscode.window.showInformationMessage('ADO Code: all tasks are duplicates, nothing to create.');
            return;
          }
        }
        // If decision === 'all', continue with all tasks
      }

      const finalTasks = duplicates.length > 0 && decision === 'skip' ? tasksToCreate : tasks;

      // Enqueue instead of creating: `parentLocalId` is what keeps a nested
      // breakdown nested, and the queue resolves it against this same batch.
      const queued = this.workItemDrafts.enqueueMany(finalTasks.map((task) => ({
        workItemType: task.workItemType,
        title: task.title,
        description: task.description,
        acceptanceCriteria: task.acceptanceCriteria,
        assignedTo: task.assignedTo,
        tags: task.tags,
        parentWorkItemId: parentId,
        localId: task.localId,
        parentLocalId: task.parentLocalId,
        origin: 'breakdown' as const,
      })));
      if (queued.length > 0) this.draftQueuedEmitter.fire();

      // Rows go to the draft queue — nothing is created yet. The user reviews
      // them out of order on the Work Item Drafts page.
      const nested = queued.filter((draft) => draft.parentRef?.kind === 'draft').length;
      const suffix = nested > 0 ? ` (${nested} nested under a drafted parent)` : '';
      const flagged = queued.filter((draft) => draft.duplicateOf).length;
      let message = `📝 Queued ${queued.length} draft${queued.length === 1 ? '' : 's'} for review${suffix}.\n\n`
        + queued.map((draft) => `- ${draft.title}`).join('\n')
        + '\n\nThe **Work Item Drafts** page is open — accept, edit or reject them there.';
      if (flagged > 0) {
        message += `\n\n⚠️ ${flagged} draft${flagged === 1 ? '' : 's'} duplicate an existing child — check the flagged row before accepting.`;
      }
      this.postMessage({ type: 'assistantMessage', content: message, done: true });
      this.postMessage({ type: 'proposedTasksCreated', count: queued.length, parentId });

      // Clean up
      this.proposedTasksByParent.delete(parentId);
      this.proposedTasksSaveEmitter.dispose();
      this.proposedTasksSaveDisposable?.dispose();

      // Close the editor tab
      if (this.proposedTasksEditor) {
        await vscode.window.activeTextEditor?.document.save();
        // Close the proposed tasks tab
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        this.proposedTasksEditor = undefined;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: 'error', message: `Failed to create tasks: ${message}` });
    } finally {
      // ADO-27357: the staging file is ephemeral — created, cancelled and
      // failed drafts all leave nothing behind on disk.
      await this.deleteStagingFile(this.proposedTasksDraftUri());
    }
  }

  /**
   * Parse markdown content with [x] / [ ] checkboxes to extract selected tasks.
   * Reads task details from the markdown sections.
   */
  private parseCheckedTasks(content: string): ProposedTask[] {
    const tasks: ProposedTask[] = [];
    // Split by task sections: ## [x] or ## [ ]
    const sections = content.split(/^## \[([ x])\]/m);
    // sections[0] is the preamble, then alternating: checkbox-state, content
    for (let i = 1; i < sections.length; i += 2) {
      const checked = sections[i] === 'x';
      const body = sections[i + 1] || '';
      if (!checked) continue;

      // Parse the title from "Task N: <title>" or just the first line
      const titleMatch = body.match(/Task\s+\d+:\s*(.+)/);
      const title = titleMatch ? titleMatch[1].trim() : body.split('\n')[0].trim();

      // Parse fields from bullet points — capture the FULL body, not just the
      // first line: descriptions commonly carry numbered/bulleted sub-items on
      // continuation lines, and truncating at the first newline silently drops
      // them from the posted work item. Stop at the next known field bullet,
      // the next task section, or EOF.
      const getField = (name: string): string => {
        const re = new RegExp(
          `\\*\\*${name}:\\*\\*\\s*([\\s\\S]*?)(?=\\n- \\*\\*(?:Local Id|Parent Local Id|Type|Description|Acceptance Criteria|Assigned To|Tags):|\\n## \\[|$)`,
          'i'
        );
        const m = body.match(re);
        return m ? m[1].trim() : '';
      };

      tasks.push({
        localId: getField('Local Id') || undefined,
        parentLocalId: getField('Parent Local Id') || undefined,
        workItemType: getField('Type') || 'Task',
        title,
        description: getField('Description'),
        acceptanceCriteria: getField('Acceptance Criteria'),
        assignedTo: getField('Assigned To'),
        tags: getField('Tags'),
      });
    }
    return tasks;
  }

  // ── Single task draft: editor-tab preview + confirmation ──────────────

  /**
   * Draft a work item for REVIEW instead of creating it inline.
   *
   * Drafting only appends a row: nothing is awaited by the tool, no editor is
   * opened, and creation happens when the user accepts the row (in any order,
   * per row or in bulk) in the draft queue panel.
   */
  private enqueueWorkItemDraft(args: {
    workItemType: string; title: string; description?: string;
    acceptanceCriteria?: string; assignedTo?: string; tags?: string;
    parentWorkItemId?: number;
  }): { queued: true; draftId: string } {
    const draft = this.workItemDrafts.enqueue({
      workItemType: args.workItemType,
      title: args.title,
      description: args.description,
      acceptanceCriteria: args.acceptanceCriteria,
      assignedTo: args.assignedTo,
      tags: args.tags,
      parentWorkItemId: args.parentWorkItemId ? Number(args.parentWorkItemId) : undefined,
      origin: 'tool',
    });
    this.draftQueuedEmitter.fire();
    this.postMessage({
      type: 'assistantMessage',
      content: `📝 Drafted ${args.workItemType} **${args.title}** — the Work Item Drafts page is open for review.`,
      done: true,
      id: `wi-draft:${draft.id}`,
    });
    return { queued: true, draftId: draft.id };
  }

  /**
   * The queue's only side effect: ONE ADO create, under the parent the store
   * resolved from the row's `ParentRef` (an id of an already-existing item).
   */
  private async createDraftInAdo(
    draft: WorkItemDraft,
    ctx: DraftCreateContext,
  ): Promise<DraftCreateResult> {
    const project = this.activeProject();
    const result = await this.services.ado.createWorkItem(
      project,
      draft.workItemType,
      {
        title: draft.title,
        description: draft.description,
        acceptanceCriteria: draft.acceptanceCriteria,
        assignedTo: draft.assignedTo,
        tags: draft.tags,
      },
      ctx.parentAdoId,
    );
    this.postMessage({
      type: 'assistantMessage',
      content: `✅ Created ${draft.workItemType} **#${result.id}** — ${draft.title}\n\n${result.url}${result.warning ? `\n\n⚠️ ${result.warning}` : ''}`,
      done: true,
      id: `wi:${result.id}`,
    });
    return { id: result.id, url: result.url, warning: result.warning };
  }


  /**
   * Automatic code review for completed agent runs.
   * Gets the git diff from the worktree, sends it to the LLM for review,
   * and posts the review as an assistant message in chat.
   */
  public async reviewAgentRun(run: import('../agents/types').AgentRun): Promise<void> {
    const settings = getSettings();
    if (!settings.agentsAutoReview) return;
    if (run.status !== 'succeeded' || !run.worktreePath) return;

    try {
      // Streamed review bubbles belong to the chat session that delegated the
      // run — a review landing after the user switched chats must never paint
      // into a different session's thread (persistence below is still routed
      // to the delegating session either way).
      const reviewPost = (m: any): void => {
        if (!run.chatSessionId || run.chatSessionId === this.getActiveSessionId()) {
          this.postMessage(m);
        }
      };

      // Check if there are any changes in the worktree.
      const statResult = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile('git', ['diff', '--stat'], { cwd: run.worktreePath }, (err, stdout, stderr) => {
          if (err) return reject(err);
          resolve({ stdout, stderr });
        });
      });

      if (!statResult.stdout.trim()) {
        reviewPost({ type: 'assistantMessage', content: `**Auto-review:** Agent \`${run.agent}\` completed with no code changes.`, done: true, id: `review:${run.id}` });
        return;
      }

      // Get the full diff for review.
      const diffResult = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile('git', ['diff'], { cwd: run.worktreePath }, (err, stdout, stderr) => {
          if (err) return reject(err);
          resolve({ stdout, stderr });
        });
      });

      const diff = diffResult.stdout.slice(0, 50_000); // cap at 50k chars
      const truncated = diffResult.stdout.length > 50_000 ? '\n\n*(diff truncated at 50k characters)*' : '';

      const reviewPrompt = [
        `You are a code reviewer. Review the following git diff from an agent run.`,
        ``,
        `- **Agent:** ${run.agent}`,
        `- **Work item:** ${run.workItemId ? `#${run.workItemId}` : 'none'}`,
        `- **Title:** ${run.title || 'N/A'}`,
        `- **Branch:** ${run.branch || 'N/A'}`,
        ``,
        `Provide a concise code review covering:`,
        `1. Overall quality and correctness`,
        `2. Potential bugs or issues`,
        `3. Style/readability concerns`,
        `4. A recommendation: APPROVE, REQUEST CHANGES, or NEEDS DISCUSSION`,
        ``,
        `---`,
        `Diff:`,
        `\`\`\`diff`,
        `${diff}`,
        `\`\`\`${truncated}`,
      ].join('\n');

      const client = this.llmClient();
      const messages: LlmMessage[] = [{ role: 'user', content: reviewPrompt }];

      // Stream the review into its own id'd bubble (appends in place) so it
      // can never fuse with a user turn that happens to be streaming at the
      // same time.
      reviewPost({ type: 'assistantMessage', content: `**Auto-review for agent \`${run.agent}\`** (${run.workItemId ? `#${run.workItemId}` : 'no work item'}):\n\n`, done: false, id: `review:${run.id}` });

      let reviewText = '';
      for await (const chunk of client.streamChat(messages)) {
        reviewText += chunk.content;
        reviewPost({ type: 'assistantMessage', content: chunk.content, done: chunk.done, id: `review:${run.id}` });
        if (chunk.done) break;
      }

      // Add to conversation for context continuity. The review belongs to the
      // chat session that delegated the run (falls back to the active session
      // for runs started outside a chat) so a completion landing after the
      // user switched chats never writes into the wrong session.
      const reviewSessionId = run.chatSessionId ?? this.getActiveSessionId();
      const reviewConv = reviewSessionId
        ? this.sessionConversationFor(reviewSessionId)
        : this.conversation;
      reviewConv.push({ role: 'user', content: `[Auto-review request for agent run ${run.id}]` });
      reviewConv.push({ role: 'assistant', content: reviewText });
      const trimmedReview = this.trimConversation(reviewConv);
      if (reviewSessionId) {
        this.conversationBySession.set(reviewSessionId, trimmedReview);
        await this.persistConversation(reviewSessionId, trimmedReview);
      } else {
        this.conversation = trimmedReview;
        await this.persistConversation();
      }
    } catch (err) {
      logger.error('Auto-review failed:', err);
      // Don't block completion — just log.
    }
  }

  /**
   * Pause/resume the prompt brokers when the chat view is hidden or a
   * full-page wizard/config is open. Idempotent per state transition; on
   * resume the pending cards are re-posted with the re-based expiresAt so
   * the webview countdown continues from the true remaining time.
   */
  private updatePromptPause(): void {
    // The conversation may live in the sidebar view OR in the editor-area
    // panel. Only freeze prompt countdowns when NEITHER chat surface is
    // visible (or a full-page wizard covers them).
    const shouldPause = this.wizardOpen || (this.viewHidden && !this.editorPanelVisible);
    if (shouldPause === this.promptsPaused) return;
    this.promptsPaused = shouldPause;
    if (shouldPause) {
      this.consentBroker.pause();
      this.confirmBroker.pause();
    } else {
      this.consentBroker.resume();
      this.confirmBroker.resume();
      this.repostPendingPrompts();
    }
  }

  /** Re-post any still-pending prompt cards (post-resume countdown refresh). */
  private repostPendingPrompts(): void {
    const pendingConsent = this.consentBroker.pending;
    if (pendingConsent) {
      this.postMessage({
        type: 'consentRequest',
        requestId: pendingConsent.requestId,
        tool: pendingConsent.tool,
        args: truncateConsentArgs(pendingConsent.args).args,
        autoApproveMs: pendingConsent.autoApproveMs,
        expiresAt: pendingConsent.expiresAt,
      });
    }
    const pendingConfirm = this.confirmBroker.pending;
    if (pendingConfirm) {
      this.postMessage({
        ...this.turnStamp(),
        type: 'confirmationRequest',
        requestId: pendingConfirm.requestId,
        title: pendingConfirm.title,
        description: pendingConfirm.description,
        options: pendingConfirm.options,
        expiresAt: pendingConfirm.expiresAt,
      });
    }
  }

  /**
   * Hide / restore the sibling sidebar views while a full-page wizard is
   * open in the chat webview (see WIZARD_SIBLING_VIEWS above). Best-effort:
   * the toggle command may be missing on older VS Code or the view may not
   * be materialized yet — failures are swallowed, never fatal.
   *
   * The hidden-view set is persisted in workspaceState so a restart while a
   * wizard is open doesn't double-toggle: views already hidden (per the
   * persisted set) are recorded without another toggle, and close restores
   * exactly the views the wizard hid.
   */
  private async setWizardFocus(active: boolean): Promise<void> {
    const store = this._context.workspaceState;
    const persisted = store.get<string[]>('adoCode.wizardHiddenViews', []);
    if (active) {
      for (const viewId of WIZARD_SIBLING_VIEWS) {
        if (wizardHiddenViews.has(viewId)) continue;
        wizardHiddenViews.add(viewId);
        if (persisted.includes(viewId)) continue; // already hidden — record only
        void Promise.resolve(vscode.commands.executeCommand(`${viewId}.toggleVisibility`)).catch(() => undefined);
      }
      await store.update('adoCode.wizardHiddenViews', [...wizardHiddenViews]);
    } else {
      const toRestore = [...wizardHiddenViews];
      wizardHiddenViews.clear();
      for (const viewId of toRestore) {
        void Promise.resolve(vscode.commands.executeCommand(`${viewId}.toggleVisibility`)).catch(() => undefined);
      }
      await store.update('adoCode.wizardHiddenViews', []);
    }
  }

  /**
   * Request user consent for a mutating tool (inline mode). Renders an
   * Approve/Reject card in the chat webview and waits for the answer; falls
   * back to a native QuickPick when the webview is unavailable. The broker
   * times out and denies after 120s, and rejectAll() fires on chat clear /
   * turn abort / newer message, so the agentic loop can never hang on a
   * missed prompt. NOTE: webview dispose deliberately does NOT reject —
   * the LLM turn keeps running host-side while the view is hidden, and the
   * pending card is re-posted when the view is recreated.
   */
  async requestConsent(tool: string, args: Record<string, any>): Promise<boolean> {
    // Session-scoped approvals skip the prompt entirely: the user already
    // chose "Allow for Session" on an earlier card this session. This covers
    // BOTH tool-name approvals and exact terminal commands (inline mode
    // reaches this hook for run_terminal_command too — the executor's
    // command cache only gates act mode).
    if (isSessionAutoApproved(tool)) return true;
    // Batch-aware: a `commands` array is keyed by its joined commands, so a
    // previously session-approved batch (or single command) auto-approves.
    if (tool === 'run_terminal_command' && isCommandSessionApproved(terminalCommandKey(args))) return true;

    // 0.6.5: harmless-command auto-approval no longer uses a countdown timer —
    // when adoCode.consent.harmlessAutoApprove is on, harmless (read-only)
    // terminal commands never reach this hook (the executor's mode/consent
    // gate in src/llm/tools.ts returns 'run' for them). Commands that DO reach
    // this hook always present an approve/reject card (hard-deny backstop in
    // the broker), so no autoApproveMs is scheduled here anymore.

    const { requestId, decision, expiresAt } = this.consentBroker.request(
      { tool, args },
      undefined
    );
    // Created while the chat is hidden / a wizard is open? Freeze immediately
    // so the timer can't expire before the user ever sees the card.
    if (this.promptsPaused) this.consentBroker.pause();
    if (this._view || this._editorPanel) {
      this.postMessage({ type: 'consentRequest', requestId, tool, args: truncateConsentArgs(args).args, expiresAt });
    } else {
      // No webview (e.g. invoked before resolve or after disposal): native pick.
      const pick = await vscode.window.showQuickPick(['Approve', 'Reject'], {
        placeHolder: `Allow tool '${tool}' with ${JSON.stringify(args)}?`,
      });
      this.consentBroker.resolve(requestId, pick === 'Approve');
    }
    // A newer user message aborts the turn — the pending prompt must not
    // outlive it (the abort also kills the LLM fetch; this kills the wait).
    const abort = this.llmAbort;
    if (abort) {
      return await new Promise<boolean>((resolve) => {
        const onAbort = () => {
          this.consentBroker.resolve(requestId, false);
          resolve(false);
        };
        if (abort.signal.aborted) {
          onAbort();
          return;
        }
        abort.signal.addEventListener('abort', onAbort, { once: true });
        decision.then((approved) => {
          abort.signal.removeEventListener('abort', onAbort);
          resolve(approved);
        });
      });
    }
    return decision;
  }

  /**
   * Generic confirmation: renders an in-chat card with options and waits for
   * the user to pick one. Falls back to a native QuickPick when the webview
   * is unavailable. Returns the chosen value, or null on cancel/timeout.
   */
  async requestConfirmation(title: string, description: string, options: ConfirmationOption[]): Promise<string | null> {
    const { requestId, decision, expiresAt } = this.confirmBroker.request({ title, description, options });
    // Created while the chat is hidden / a wizard is open? Freeze immediately
    // so the timer can't expire before the user ever sees the card.
    if (this.promptsPaused) this.confirmBroker.pause();
    if (this._view || this._editorPanel) {
      this.postMessage({ ...this.turnStamp(), type: 'confirmationRequest', requestId, title, description, options, expiresAt });
    } else {
      // No webview: native QuickPick fallback.
      const pick = await vscode.window.showQuickPick(
        options.map(o => o.label),
        { placeHolder: `${title} — ${description}` }
      );
      const chosen = options.find(o => o.label === pick);
      this.confirmBroker.resolve(requestId, chosen?.value ?? '');
      return chosen?.value ?? null;
    }
    return decision;
  }

  /**
   * Full descendant subtree of a work item (children, grandchildren, …) as a
   * delivery checklist, excluding items already in a terminal state (Done /
   * Closed / Resolved / Removed). A fetch failure returns [] — children must
   * never block delegation.
   */
  private async fetchChildSubtree(project: string, parentId: number): Promise<ChildChecklistItem[]> {
    try {
      const items = await this.services.ado.getDescendantWorkItems(project, parentId);
      return items
        .filter(c => !isTerminalState(c.fields['System.State']))
        .map(c => ({
          id: c.id,
          type: c.fields['System.WorkItemType'] ?? '',
          state: c.fields['System.State'] ?? '',
          title: c.fields['System.Title'] ?? '',
        }));
    } catch {
      return [];
    }
  }

  /**
   * Post-run child completion sync for parent delegations. When a run that was
   * delegated WITH child items finishes, parse the agent's Delivery Report and
   * — if `adoCode.agents.autoCompleteChildren` is enabled — comment + transition
   * each DONE child to its terminal state, then close the parent once every
   * open child is done. With the setting off, the run only reports and comments.
   * Never touches ADO when the user skipped the children (no childIds on run).
   */
  public async syncDelegatedChildren(run: AgentRun): Promise<void> {
    // AD-03: a work-item-less run performs no ADO work at all (pure + tested).
    const completion = planRunCompletion(run);
    if (!completion.syncChildren) return;
    const childIds = completion.childIds;
    const workItemId = completion.workItemId!;
    let project: string;
    try {
      project = this.activeProject();
    } catch {
      return; // no active org — nothing to sync against
    }
    const auto = vscode.workspace.getConfiguration('adoCode').get<boolean>('agents.autoCompleteChildren', false);
    const runLine = `\`${run.id}\` (${run.agent})`;
    try {
      const children = await this.services.ado.getWorkItemsByIds(childIds);
      if (children.length === 0) return;

      const report = parseDeliveryReport(run.deliveryReport ?? '', childIds);
      const done: AdoWorkItem[] = [];
      const open: AdoWorkItem[] = [];
      for (const c of children) {
        if (isTerminalState(c.fields['System.State'])) continue; // already finished
        (report[c.id] === 'DONE' ? done : open).push(c);
      }

      if (run.status !== 'succeeded') {
        if (auto && (done.length > 0 || open.length > 0)) {
          await this.services.ado.addComment(project, workItemId,
            `ADO Code: delegated agent ${runLine} ended with status **${run.status}** — child items were NOT auto-completed.`);
        }
        this.refreshWorkItems();
        return;
      }

      if (done.length === 0 && open.length === 0) {
        this.refreshWorkItems();
        return; // everything already terminal — nothing to sync
      }

      if (auto) {
        for (const c of done) {
          const final = terminalStateForType(c.fields['System.WorkItemType']);
          await this.services.ado.addComment(project, c.id,
            `ADO Code: completed by delegated agent ${runLine}. Auto-transitioning to **${final}**.`);
          await this.services.ado.updateWorkItem(project, c.id, [
            { op: 'add', path: '/fields/System.State', value: final },
          ]);
        }
        if (open.length === 0 && done.length > 0) {
          // All children done → close the parent (routes through
          // updateWorkItemState so the changelog completion flow fires).
          const parent = await this.services.ado.getWorkItemDetail(project, workItemId);
          await this.updateWorkItemState(workItemId, terminalStateForType(parent.fields['System.WorkItemType']));
        } else if (open.length > 0) {
          const openList = open.map(c => `#${c.id}`).join(', ');
          await this.services.ado.addComment(project, workItemId,
            `ADO Code: delegated agent ${runLine} finished, but ${open.length} child item(s) are not done: ${openList}. Parent left open.`);
        }
      } else {
        await this.services.ado.addComment(project, workItemId,
          `ADO Code: delegated agent ${runLine} finished. Delivery report: ${done.length} child item(s) done, ${open.length} not done. ` +
          `Auto-completion is off — enable \`adoCode.agents.autoCompleteChildren\` to close them automatically.`);
      }
      this.refreshWorkItems();
    } catch (err) {
      vscode.window.showErrorMessage(`ADO Code: child completion sync failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Task 24 (M-4): delegate to an external agent; result streams async via webview. */
  async delegateToAgent(prompt: string, agent?: string): Promise<string> {
    if (!this.agentRunner) throw new Error('agent runner not wired');
    // AD-06: `adoCode.agents.requireWorkItem` restores the legacy guard when ON.
    const requireWorkItem = vscode.workspace.getConfiguration('adoCode').get<boolean>('agents.requireWorkItem', false);
    if (workItemRequired(requireWorkItem, this.activeWorkItem !== undefined)) {
      throw new Error('select a work item first');
    }
    // AD-01: delegation no longer requires an active work item or a selected
    // project — with neither, the agent runs on the prompt alone. Planning is
    // pure (src/shared/delegationPlan) and issues NO ADO call unless BOTH are
    // present, so the prompt-only path is provably ADO-free.
    const plan = await planDelegation({
      workItem: this.activeWorkItem
        ? { id: this.activeWorkItem.id, title: this.activeWorkItem.title }
        : undefined,
      project: this.activeProject() || undefined,
      fetchChildSubtree: (p, id) => this.fetchChildSubtree(p, id),
    });
    // Child delivery checklist — non-empty in work-item mode only; the subtree
    // is appended to the agent prompt so a parent delegation completes its
    // children too.
    const childTasks = plan.childTasks;

    if (childTasks.length > 0) {
      const childList = childTasks.map(c => `  #${c.id} [${c.state}] (${c.type}): ${c.title}`).join('\n');
      const choice = await this.requestConfirmation(
        'Child Tasks Found',
        `This work item has ${childTasks.length} child task(s):\n${childList}\n\nThese will be included in the agent's delivery checklist.`,
        [
          { label: 'Include Child Tasks & Continue', value: 'include' },
          { label: 'Continue Without Child Tasks', value: 'skip' },
          { label: 'Cancel', value: 'cancel', isDangerous: true },
        ]
      );
      if (choice === 'cancel' || !choice) {
        return JSON.stringify({ ok: false, reason: 'cancelled by user (child tasks warning)' });
      }
      // If user chose 'skip', clear the child tasks list
      if (choice === 'skip') {
        childTasks.length = 0;
      }
    }

    // Pass the work item TITLE so the agent worktree branch is slugged from
    // the ADO subject, not from the prompt's first line.
    const memory = this.buildAgentMemoryContext();
    let finalPrompt = memory ? `${prompt}\n\n${wrapMemoryContext(memory)}` : prompt;

    // Cached repository + work-item understanding — the same block the chat
    // system prompt gets, so a chat-delegated agent starts from the same
    // picture even when the model's own prompt is terse.
    const understanding = this.services.understanding?.toPromptString() ?? '';
    if (understanding) {
      finalPrompt += `\n\n${understanding}`;
    }

    // Append the child delivery checklist if the user chose to include them.
    if (childTasks.length > 0) {
      finalPrompt += `\n\n${buildChildChecklist(childTasks)}`;
    }

    // The run remembers which chat session delegated it, so progress and the
    // final outcome can be routed back into THAT session's thread + history
    // even after the user switches chats or starts another turn.
    const chatSessionId = this.getActiveSessionId() ?? undefined;
    const run = await this.agentRunner.delegate(
      plan.workItemId,
      finalPrompt,
      agent as any,
      plan.title,
      childTasks.map(c => c.id),
      chatSessionId
    );
    // Show delegation start in chat so the user has a conversation trail. The
    // bubble carries a stable id so later updates REPLACE it in place — the
    // thread keeps ONE evolving run card instead of freezing at "started"
    // while the run streams on in the panel.
    const agentDisplayName = agent || 'default agent';
    // AD-01: the card names the work item when the run is linked to one, and
    // says so explicitly when it is not (never `#undefined`).
    const startMsg = formatDelegationStartMessage({ agentDisplayName, plan, childCount: childTasks.length });
    this.postMessage({ type: 'assistantMessage', content: startMsg, done: true, id: `run:${run.id}`, replace: true });
    // Conversation trail marker (kept minimal — the full outcome replaces this
    // entry when the run completes). Only touches the buffer while the session
    // that delegated is still on screen.
    if (chatSessionId && chatSessionId === this.getActiveSessionId()) {
      this.conversation.push({ role: 'assistant', content: `[Agent delegation run:${run.id}] ${agentDisplayName} started for ${delegationTrailScope(plan)}. Output is streaming in the agent panel.` });
      // Avoid mid-turn array replacement (a running agentic loop holds its own
      // conversation reference) — trim only when no LLM turn is in flight.
      if (!this.runningTurnAbort) this.conversation = this.trimConversation(this.conversation);
    }
    // Result is delivered async via agentStatus/agentResult messages; return a
    // placeholder so the tool executor sees the run started.
    return JSON.stringify({ ok: true, runId: run.id, status: run.status });
  }

  // ── Agent run ↔ chat thread (evolving run card) ─────────────────────
  /** Last time an in-thread status update was posted per run (throttle). */
  private readonly runChatLastPost = new Map<string, number>();
  private static readonly RUN_CHAT_INTERVAL_MS = 10_000;

  private runElapsedLabel(run: AgentRun): string {
    const start = new Date(run.startedAt).getTime();
    const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
    const total = Math.max(0, end - start);
    const s = Math.floor(total / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const pad = (n: number) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m % 60)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  }

  private runCardText(run: AgentRun, summary?: string): string {
    const icon = run.status === 'succeeded' ? '✅' : run.status === 'failed' ? '❌' : run.status === 'cancelled' ? '⏹️' : run.status === 'interrupted' ? '⚠️' : '🤖';
    const wi = run.workItemId
      ? ` for #${run.workItemId}${run.title ? ` — ${run.title}` : ''}`
      : '';
    const head = `${icon} **Agent \`${run.agent}\` ${run.status === 'running' ? 'running' : run.status}**${wi} (${this.runElapsedLabel(run)})`;
    if (run.status === 'running') {
      return `${head}\n\n_Still working — full log streams in the agent panel; this card updates as it goes._`;
    }
    const tail = summary && summary.trim()
      ? `\n\n${summary.trim().slice(0, 3000)}`
      : '';
    const branch = run.branch ? `\n\n_Branch \`${run.branch}\` — full log in the agent panel._` : '';
    return `${head}${tail}${branch}`;
  }

  /** Live run progress → the in-thread delegation card (throttled). Posted
   *  only when the delegating session is still the one displayed, so a run
   *  never paints progress into a different session's chat. */
  public notifyAgentRunProgress(run: AgentRun): void {
    if (!run.chatSessionId) return;
    if (run.chatSessionId !== this.getActiveSessionId()) return;
    if (run.status !== 'running') return;
    const now = Date.now();
    const last = this.runChatLastPost.get(run.id) ?? 0;
    if (now - last < ChatViewProvider.RUN_CHAT_INTERVAL_MS) return;
    this.runChatLastPost.set(run.id, now);
    this.postMessage({ type: 'assistantMessage', content: this.runCardText(run), done: true, id: `run:${run.id}`, replace: true });
  }

  /** Run terminal state → replace the in-thread delegation card with the
   *  outcome AND persist the conclusion into the delegating session's history
   *  (the "started" marker entry is replaced, so reloads show the final
   *  result instead of a stale running line). */
  public notifyAgentRunComplete(run: AgentRun, summary: string): void {
    if (!run.chatSessionId) return;
    if (run.chatSessionId === this.getActiveSessionId()) {
      this.postMessage({ type: 'assistantMessage', content: this.runCardText(run, summary), done: true, id: `run:${run.id}`, replace: true });
    }
    // Persist into the delegating session regardless of which session is
    // currently displayed — the outcome belongs to the session that asked.
    const conv = this.conversationBySession.get(run.chatSessionId);
    if (!conv) return;
    const marker = `[Agent delegation run:${run.id}]`;
    const idx = conv.findIndex(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(marker));
    if (idx < 0) return;
    conv[idx] = { role: 'assistant', content: this.runCardText(run, summary) };
    void this.persistConversation(run.chatSessionId, conv);
  }

  /**
   * Assemble user + workspace memory as context for an EXTERNAL agent.
   * The executable hook keys (`agent.before` / `agent.after`) are excluded —
   * the runner executes those automatically around the run, so the agent
   * shouldn't re-run them by hand.
   */
  private buildAgentMemoryContext(): string {
    const parts: string[] = [];
    const budget = readMemoryBudget();

    const user = this.services.memory.toPromptString(budget);
    if (user.trim()) parts.push(user.trim());

    const wsKeys = this.services.workspaceMemory
      .list()
      .filter(k => k !== 'agent.before' && k !== 'agent.after');
    if (wsKeys.length > 0) {
      // Shared budget: the workspace block only gets what user memory left over.
      const wsBlock = renderMemoryBlock(
        '## Workspace Memory',
        wsKeys
          .map(key => ({ title: key, body: this.services.workspaceMemory.read(key) ?? '' }))
          .filter(entry => entry.body.trim().length > 0),
        remainingMemoryBudget(budget, user.trim().length)
      );
      if (wsBlock) parts.push(wsBlock);
    }

    return parts.join('\n\n');
  }

  /** Task 24: agent-related message handlers. */
  public async handleAgentMessage(message: WebviewToExtensionMessage): Promise<void> {
    switch (message.type) {
      case 'delegateToAgent':
        await this.delegateToAgent(message.prompt, message.agent);
        break;
      case 'agentFollowUp': {
        // Empty runId from the webview means "most recent run".
        let runId = message.runId;
        if (!runId) {
          const runs = this.agentRunner?.listRuns() ?? [];
          const last = runs[runs.length - 1];
          if (!last) break;
          runId = last.id;
        }
        await this.agentRunner?.followUp(runId, message.prompt);
        break;
      }
      case 'agentCancel':
        this.agentRunner?.cancel(message.runId);
        break;
      case 'dismissAgentRun':
        // Persist the dismissal so a later re-hydration (panel remount,
        // extension reload) does not re-show the finished run.
        this.agentRunner?.dismiss(message.runId);
        break;
      case 'reopenAgentOutput': {
        // Re-open the summary editor panel for a finished run (the user may
        // have closed it; the summary is persisted on the run record).
        const run = this.agentRunner?.listRuns().find(r => r.id === message.runId);
        if (run?.summary) {
          AgentSummaryPanel.show(this._context, run, run.summary);
        }
        break;
      }
      case 'openAgentProgress': {
        // Open the LIVE progress panel in the editor area — works for running
        // runs (streaming view) AND finished runs (summary inside the panel).
        const run = this.agentRunner?.listRuns().find(r => r.id === message.runId);
        if (run) {
          AgentProgressPanel.show(this._context, run, this.agentRunner?.getRunOutput(run.id));
        }
        break;
      }
      case 'listAgents': {
        const agents = await this.services.agents.detect();
        this.postMessage({ type: 'agentList', agents });
        // Auto-select agent if only one installed, or prompt for default if multiple
        const installed = agents.filter(a => a.installed);
        const cfg = vscode.workspace.getConfiguration('adoCode');
        const currentDefault = cfg.get<string>('agents.autoSelect', '');
        if (installed.length === 1 && !currentDefault) {
          // Only one agent installed — auto-select it
          await updateSettingRespectingScope(cfg, 'agents.autoSelect', installed[0].name);
        } else if (installed.length > 1 && !currentDefault) {
          // Multiple agents, no default set — prompt user
          const pick = await this.requestConfirmation(
            'Default Agent',
            'Multiple agents installed. Select a default for delegation:',
            [
              ...installed.map(a => ({ label: a.displayName, value: a.name })),
              { label: 'Skip', value: '', isDangerous: true },
            ]
          );
          if (pick) {
            await updateSettingRespectingScope(cfg, 'agents.autoSelect', pick);
          }
        }
        break;
      }
      case 'listAgentRuns': {
        const all = this.agentRunner?.listRuns() ?? [];
        // Dismissed runs stay hidden across re-hydration (panel remount, reload).
        const visible = all.filter(r => !this.agentRunner?.isDismissed(r.id));
        // Only send running + recently finished (last 5 completed)
        const active = visible.filter(r => r.status === 'running');
        const recent = visible
          .filter(r => r.status !== 'running')
          .sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
          .slice(0, 5);
        this.postMessage({ type: 'agentRunsList', runs: [...active, ...recent] });
        break;
      }
    }
  }

  /** H-4 fix: resolve the ACTIVE project from workspaceState (org switch). */
  private activeProject(): string {
    return getActiveOrg(this._context, getSettings()).project;
  }

  public async resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this._view = webviewView;
    // Do NOT reject pending consent here: the user may have switched away
    // while the LLM turn was running, and the agentic loop keeps executing
    // host-side. Force-denying a consent prompt mid-turn would fail the tool
    // call and stall the run. The broker's timeout already guarantees the
    // loop can never hang, and resolveWebviewView re-posts the pending card
    // so the user can still approve on return.
    // Confirmations are different: they are pre-processing interactions, so a
    // view close (dispose) should cancel them (never block forever). While a
    // view is merely HIDDEN the timeouts pause instead (see updatePromptPause),
    // so a detour to another view never burns the user's decision time.
    webviewView.onDidDispose(() => {
      this.confirmBroker.rejectAll();
      // A consent prompt paused while the view was hidden/wizard-open must
      // not stay frozen forever now that its card is gone — release it so
      // the deny backstop can unblock the agentic loop.
      if (this.consentBroker.paused) this.consentBroker.resume();
    });

    // When the view becomes visible again, re-announce the loading state
    // so the "Thinking…" indicator re-appears.  With retainContextWhenHidden
    // the React state is preserved, but the browser may have suspended CSS
    // animations while the frame was hidden.  Re-postting loading:true is
    // idempotent if the state was already correct. Also pause/resume prompt
    // timeouts: a detour to another view must never burn decision time.
    webviewView.onDidChangeVisibility(() => {
      this.viewHidden = !webviewView.visible;
      this.updatePromptPause();
      if (webviewView.visible && this.workingActive) {
        this.postMessage({ type: 'loading', loading: true });
      }
    });
    this.viewHidden = !webviewView.visible;
    this.updatePromptPause();

    // retainContextWhenHidden keeps the React app alive when the user
    // switches away from Chat, so streaming responses aren't lost.
    // The property exists at runtime but is missing from the
    // WebviewOptions TypeScript type — cast to satisfy the compiler.
    (webviewView.webview.options as any) = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
      retainContextWhenHidden: true,
    };

    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    // Task 19: React app decides welcome-vs-chat from the sanitized config payload
    this.postConfig();
    if (this._editorPanel) {
      webviewView.webview.postMessage({ type: 'chatMovedToEditor', inEditor: true });
    }

    // Task 2: migrate legacy history, send session list, restore active session
    // Wrap in try-catch so a migration/session error never breaks the webview.
    try {
      await this.migrateProjectScopedSessions();
      await this.migrateFromLegacyHistory();
      // Recover anything a hard shutdown dropped from workspaceState before the
      // active session is loaded into the webview.
      await this.ensureRestored();
      this.sendSessionList();
      const activeId = this.getActiveSessionId();
      if (activeId) {
        await this.loadSession(activeId);
      }
    } catch (err) {
      logger.error('Chat: session init failed', err);
    }

    // The agentic loop may still be running from before the view was hidden,
    // waiting on a consent card. Re-post the pending request so the user can
    // approve (or reject) the in-flight tool call on return.
    const pendingConsent = this.consentBroker.pending;
    if (pendingConsent) {
      // Re-post with the ORIGINAL deadlines so the card countdown reflects the
      // true remaining time (the broker's timers kept running host-side).
      this.postMessage({
        type: 'consentRequest',
        requestId: pendingConsent.requestId,
        tool: pendingConsent.tool,
        args: truncateConsentArgs(pendingConsent.args).args,
        autoApproveMs: pendingConsent.autoApproveMs,
        expiresAt: pendingConsent.expiresAt,
      });
    }

    // Restore the active work item detail so the task panel is visible after
    // a webview refresh or tab switch. Re-fetch from ADO to get complete fields
    // (assignedTo, workItemType, etc.) that WorkItemContext alone lacks.
    await this.restoreActiveWorkItemDetail();

    // Auto-refresh work items — only when dirty, view is active, and idle.
    // The timer checks every minute; the actual refresh fires only when all
    // three conditions are satisfied (dirty flag, VS Code focused, idle > 5 min).
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => {
      const s = getSettings();
      const active = getActiveOrg(this._context, s);
      if (!active.name || !active.project || !active.pat) return;
      if (!this._dirty) return;
      if (!vscode.window.state.focused) return;
      if (Date.now() - this._lastUserInteraction < ChatViewProvider.IDLE_THRESHOLD_MS) return;
      this._dirty = false;
      void this.refreshWorkItems();
    }, 60_000);

    // Check workspace state: empty dir, git init, AGENTS.md
    this.checkWorkspaceInit();

    // Handle messages from webview
    webviewView.webview.onDidReceiveMessage(
      async (message: WebviewToExtensionMessage) => {
        await this.handleWebviewMessage(message);
      },
      undefined,
      []
    );

  }

  private async handleWebviewMessage(message: WebviewToExtensionMessage): Promise<void> {
    try {
      switch (message.type) {
          case 'userMessage':
            this.touchIdle();
            await this.handleUserMessage(message.content, message.images);
            break;
          case 'draftQueueUpdate':
            this.workItemDrafts.update(message.id, message.patch);
            break;
          case 'draftQueueAction':
            // accept/reject only STAGE a decision (see WorkItemDraftQueue), so
            // both are reversible through 'undo' until 'finalize' commits them.
            if (message.action === 'accept' || message.action === 'retry') {
              this.workItemDrafts.accept(message.ids);
            } else if (message.action === 'reject') {
              this.workItemDrafts.reject(message.ids);
            } else if (message.action === 'undo') {
              this.workItemDrafts.undo(message.ids);
            } else if (message.action === 'finalize') {
              this.workItemDrafts.finalize();
            } else {
              this.workItemDrafts.clearCreated();
            }
            break;
          case 'steerMessage':
            // Steer mode: the user typed while a turn was running. Do NOT start
            // a new turn (that would abort the in-flight run); buffer the text so
            // the active agentic loop injects it on its NEXT iteration.
            // Steer text is only ever meant for the run on screen — a run in
            // another session must never receive it.
            if (foreignRunningTurn(this.runningTurnSession, this.getActiveSessionId())) {
              break;
            }
            this.touchIdle();
            this.pendingSteer.push(message.content);
            // Interrupt-on-message: cancel any tool currently in flight so the
            // steer is injected promptly (next iteration) rather than after a
            // long-running command finishes. The turn itself is NOT aborted.
            this.interruptRunningTool();
            this.postMessage({ type: 'steeringQueued', content: message.content });
            break;
          case 'sendMessage':
            // Choice-card answers (AI asked a question, user picked an option)
            // arrive here — same turn path as a typed message. Without this
            // case the message was silently dropped and the chat went stale
            // (spinner on, no LLM turn ever started).
            this.touchIdle();
            if (typeof message.choiceRequestId === 'string' && message.choiceRequestId) {
              // The desktop answered a mirrored card: close it on the phone
              // too, or the console keeps offering an answer already given.
              this.resolveChoiceCard(message.choiceRequestId, message.content, 'host');
            }
            await this.handleUserMessage(message.content);
            break;
          case 'fetchWorkItems':
            await this.refreshWorkItems();
            break;
          case 'getConfig':
            this.postConfig();
            if (this._editorPanel) {
              this._view?.webview.postMessage({ type: 'chatMovedToEditor', inEditor: true });
            }
            break;
          case 'getFullConfig':
            this.postMessage({ type: 'fullConfig', config: this._allSettings() });
            break;
          case 'enterPortal':
            await this.handleEnterPortal(message);
            break;
          case 'saveConfig': {
            // Apply each setting to VS Code configuration. Per-key try/catch:
            // one invalid/undeclared value must never abort the loop and
            // silently drop the remaining keys (a rejected update on an early
            // key used to prevent adoPat — and everything after it — from ever
            // being written, while the page still showed "✓ Saved").
            const cfg = vscode.workspace.getConfiguration('adoCode');
            // Previous settings — used below to detect which fields the page
            // actually changed (the page echoes the GLOBAL values, which may
            // differ from this workspace's deliberate per-workspace override).
            const prevSettings = getSettings();
            // Failures are COLLECTED, not fatal: a key VS Code refuses must never
            // drop the remaining keys on the floor (the per-key try/catch below
            // only helps if the loop keeps going after a rejection).
            const saveFailures: string[] = [];
            let staleManifest = false;
            // Stage 4: validate the payload before writing. Unknown keys and
            // non-JSON values are reported and skipped — never aborting, per the
            // per-key rule above. `modelCapabilities` is a derived value and is
            // dropped silently by design.
            const parsed = parseSaveConfigPayload(message.config);
            if (!parsed.ok) {
              this.postMessage({ type: 'error', message: `Failed to save: ${parsed.reason}` });
              break;
            }
            for (const { key, reason } of parsed.ignored) {
              if (key === 'modelCapabilities') continue;
              console.warn(`[ado-code] saveConfig ignored "${key}" (${reason})`);
            }
            for (const [key, value] of parsed.entries) {
              try {
                await updateSettingRespectingScope(cfg, key, value);
              } catch (err) {
                saveFailures.push(`"${key}": ${err instanceof Error ? err.message : String(err)}`);
                if (isUnregisteredSettingError(err)) staleManifest = true;
              }
            }
            if (saveFailures.length > 0) {
              const [first, ...rest] = saveFailures;
              const more = rest.length > 0 ? ` (+${rest.length} more setting${rest.length === 1 ? '' : 's'})` : '';
              this.postMessage({ type: 'error', message: `Failed to save ${first}${more}` });
              // "…is not a registered configuration" is not a value problem: the
              // window's settings registry predates the running bundle (an update
              // was installed while this window stayed open). No retry can fix it —
              // only re-reading the manifest can — so offer the reload.
              if (staleManifest) {
                await this.offerReloadForStaleSettings();
              }
              break;
            }
            // Keep the workspaceState active-org/project bindings in sync for
            // fields the page actually edited: getActiveOrg consults them FIRST,
            // so a stale binding (or one left from a wizard save that stored '')
            // would otherwise shadow the settings just written and ADO would
            // keep resolving the old org/project. Non-empty wins; clearing the
            // field clears the binding so the settings default applies.
            const posted = message.config as Record<string, unknown>;
            if (typeof posted.adoOrganization === 'string' && posted.adoOrganization !== prevSettings.adoOrganization) {
              await this._context.workspaceState.update('adoCode.activeOrgName', posted.adoOrganization || undefined);
            }
            if (typeof posted.adoProject === 'string' && posted.adoProject !== prevSettings.adoProject) {
              await this._context.workspaceState.update('adoCode.activeProject', posted.adoProject || undefined);
            }
            const sc = this._sanitizedConfig();
            this.postMessage({ type: 'config', config: sc });
            this.markDirty();
            if (sc.configured && sc.adoConfigured) {
              await this.refreshWorkItems();
            }
            break;
          }
          case 'updateConfig':
            await this.applyConfigUpdate(message.config);
            { const sc = this._sanitizedConfig();
              this.postMessage({ type: 'config', config: sc });
              this.markDirty();
              // Auto-fetch work items after config save if the LLM AND ADO are
              // configured — with ADO skipped, there is nothing to fetch and
              // refreshWorkItems would only warn about missing credentials.
              if (sc.configured && sc.adoConfigured) {
                await this.refreshWorkItems();
              }
            }
            break;
          case 'delegateToAgent':
          case 'agentFollowUp':
          case 'agentCancel':
          case 'dismissAgentRun':
          case 'reopenAgentOutput':
          case 'openAgentProgress':
          case 'listAgents':
          case 'listAgentRuns':
            await this.handleAgentMessage(message);
            break;
          case 'clearConversation': {
            // Full reset: abort any in-flight LLM stream and clear the loading
            // state too — a stuck spinner must not leave the input bar dead
            // after clearing. Any pending consent prompt is denied as well.
            this.llmAbort?.abort();
            // Interrupt-on-message: a new turn supersedes any tool still in flight from
            // the previous one — cancel it so a blocking command does not linger.
            this.toolInterrupt?.abort();
            this.consentBroker.rejectAll();
            this.confirmBroker.rejectAll();
            // "Allow for Session" approvals are scoped to this chat — a
            // cleared chat must not keep auto-approving tools.
            clearSessionAutoApprovals();
            this.conversation = [];
            const clearedSessionId = this.getActiveSessionId();
            if (clearedSessionId) this.conversationBySession.set(clearedSessionId, this.conversation);
            this.resetConversationCaches();
            // An explicit clear is the ONE write allowed to empty a transcript.
            this.allowEmptyPersist = true;
            try {
              await this.persistConversation();
            } finally {
              this.allowEmptyPersist = false;
            }
            this.postMessage({ type: 'historyRestored', messages: [] });
            this.postMessage({ type: 'loading', loading: false });
            this.markDirty();
            break;
          }
          case 'stopGeneration':
            // Abort any in-flight LLM stream and deny pending consent prompts
            // so the agentic loop can finish instead of blocking on a missed
            // prompt. The loading spinner is cleared immediately.
            this.llmAbort?.abort();
            this.consentBroker.rejectAll();
            this.confirmBroker.rejectAll();
            this.postMessage({ type: 'loading', loading: false });
            logger.info('Chat: generation stopped by user');
            break;
          case 'recordTurnTrace':
            // The turn finished; the webview hands back the Thinking/Tools
            // record it rendered (only the webview knows the chronological
            // interleaving). Capped on entry so a verbose turn can never bloat
            // workspaceState.
            await this.recordTurnTrace(message.entries, message.content);
            break;
          case 'reviewTaskDetail':
            await this.reviewTaskDetail(message.workItemId);
            break;
          case 'requestClarification':
            try {
              await this.requestClarification(message.workItemId, message.question, message.mentionCreator);
            } catch (err) {
              this.postMessage({ type: 'error', message: `Failed to post clarification: ${err instanceof Error ? err.message : err}` });
            }
            break;
          case 'checkTaskReplies':
            try {
              await this.checkTaskReplies(message.workItemId);
            } catch (err) {
              this.postMessage({ type: 'error', message: `Failed to check replies: ${err instanceof Error ? err.message : err}` });
            }
            break;
          case 'getEditorContext':
            this.postMessage({ type: 'editorContext', text: this.buildEditorContext() ?? '' });
            break;
          case 'pickFiles':
            await this.pickFilesForChat();
            break;
          case 'searchFiles': {
            const query = message.query.toLowerCase();
            const workspaceFolders = vscode.workspace.workspaceFolders;
            if (!workspaceFolders) {
              this.postMessage({ type: 'fileSearchResults', results: [] });
              break;
            }
            const files = await vscode.workspace.findFiles('**/*', '**/node_modules/**', 200);
            const results = files
              .map(uri => {
                const relativePath = vscode.workspace.asRelativePath(uri, false);
                const name = relativePath.split('/').pop() || '';
                return { path: relativePath, name };
              })
              .filter(f => f.name.toLowerCase().includes(query) || f.path.toLowerCase().includes(query))
              .slice(0, 10);
            this.postMessage({ type: 'fileSearchResults', results });
            break;
          }
          case 'pickMode':
            await this.pickMode();
            break;
          case 'rerunWizard': {
            // Force the welcome screen back for a re-run, but remember whether
            // the install was actually configured: whoever opened this from the
            // menu must be able to close it again without saving. A first run
            // has nothing to fall back to, so there the wizard stays modal.
            const beforeRerun = this._sanitizedConfig();
            this.postMessage({
              type: 'config',
              config: { ...beforeRerun, configured: false, wizardDismissable: Boolean(beforeRerun.configured) },
            });
            break;
          }
          // Startup recovery. The What's New panel and the output channel are
          // independent of services and of this webview, so they answer even when
          // the host is still starting, and the reload is the last resort.
          case 'showChangelog':
            await vscode.commands.executeCommand('adoCode.showChangelog');
            break;
          case 'openLog':
            await vscode.commands.executeCommand('adoCode.showLog');
            break;
          case 'reloadWindow':
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
            break;

          case 'openSettings':
            // The chat kebab "Configuration…" opens the IN-WEBVIEW
            // Configuration page (the full-page wizard) — posting back to the
            // webview lets it maximize itself (sibling views collapse via the
            // webview's maximizeWizard message).
            this.postMessage({ type: 'openSettings' });
            break;
          case 'showRemoteQr':
            // Configuration → Remote Oversight: reuse the command so the QR
            // panel, URL resolution and "not enabled" guidance stay in one place.
            await vscode.commands.executeCommand('adoCode.remote.showQr');
            break;
          case 'copyRemoteUrl':
            await vscode.commands.executeCommand('adoCode.remote.copyUrl');
            break;
          case 'maximizeWizard':
            // A full-page wizard opened/closed in the chat webview — collapse
            // the sibling views so the wizard gets the whole container, and
            // pause/resume prompt timeouts while the wizard hides them.
            this.wizardOpen = Boolean((message as { active?: boolean }).active);
            void this.setWizardFocus(this.wizardOpen);
            this.updatePromptPause();
            break;
          case 'cycleMode': {
            const modes = ['inline', 'plan', 'act', 'yolo'] as const;
            const current = getSettings().mode;
            const next = modes[(modes.indexOf(current) + 1) % modes.length];
            if (next === 'yolo' && !await this.confirmYoloMode()) break;
            await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', next);
            this.executor?.setMode(next);
            this.postMessage({ type: 'modeChanged', mode: next });
            break;
          }
          case 'selectMode': {
            const selected = message.mode;
            if (selected === 'yolo' && !await this.confirmYoloMode()) break;
            await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', selected);
            this.executor?.setMode(selected);
            this.postMessage({ type: 'modeChanged', mode: selected });
            this.markDirty();
            break;
          }
          case 'validateAdo': {
            // The wizard asks for org + PAT only — the project is chosen per chat
            // session from the header switcher — so this probe answers "is the ADO
            // configuration usable" and nothing else.
            this.postMessage({ type: 'adoValidation', ...await this.validateAdo(message) });
            break;
          }
          case 'fetchProjects': {
            try {
              const projects = await this.fetchProjects(message);
              this.postMessage({
                type: 'projectList',
                projects: projects.map(p => ({ id: p.id, name: p.name, state: p.state })),
              });
            } catch (err) {
              this.postMessage({ type: 'error', message: `Failed to fetch projects: ${err instanceof Error ? err.message : err}` });
            }
            break;
          }
          case 'fetchModels': {
            try {
              const models = await this.fetchModels(message);
              this.postMessage({ type: 'modelList', models });
            } catch (err) {
              this.postMessage({ type: 'error', message: `Failed to fetch models: ${err instanceof Error ? err.message : err}` });
            }
            break;
          }
          case 'selectProject': {
            await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'adoProject', message.projectName);
            // Keep workspaceState in sync: getActiveOrg (used by
            // refreshWorkItems) reads 'adoCode.activeProject' from
            // workspaceState FIRST — after the org-switcher command has run,
            // a stale stored value would silently override the setting.
            await this._context.workspaceState.update('adoCode.activeProject', message.projectName || undefined);
            this.postMessage({ type: 'config', config: this._sanitizedConfig() });
            // Re-check workspace binding after project switch
            const root = this.services.git.workspaceRoot;
            if (root) this.checkProjectBinding(root);
            // Auto-refresh work items with new project (or clear if none)
            if (message.projectName) {
              await this.refreshWorkItems();
            } else {
              this.postMessage({ type: 'workItems', items: [] });
              this.onItemsFetched?.([], '');
            }
            this.markDirty();
            break;
          }
          case 'consentResponse': {
            this.applyConsentScope(message.approved ? message.scope : undefined);
            this.consentBroker.resolve(message.requestId, message.approved);
            this.broadcastResolved(message.requestId, message.approved ? 'approved' : 'denied', 'host');
            break;
          }
          case 'confirmationResponse': {
            this.confirmBroker.resolve(message.requestId, message.value);
            this.broadcastResolved(message.requestId, 'approved', 'host');
            break;
          }
          // Task 2: session management
          case 'listSessions': {
            this.sendSessionList();
            const activeId = this.getActiveSessionId();
            if (activeId) {
              await this.loadSession(activeId);
            }
            if (this.activeWorkItem) {
              void this.restoreActiveWorkItemDetail();
            }
            break;
          }
          case 'switchSession':
            // Switching sessions DETACHES the in-flight turn instead of aborting
            // it: the run keeps streaming into ITS OWN session buffer (the
            // post-gate hides it while that session is off-screen) and persists
            // when it finishes, so switching back shows the live/completed
            // thread. Agent runs are separate and continue unaffected.
            await this.loadSession(message.sessionId);
            // Re-arm the spinner when we switched BACK to a session whose turn
            // is still running in the background — its live stream resumes.
            this.postMessage({ type: 'loading', loading: this.isSessionRunning(message.sessionId) });
            break;
          case 'newSession':
            // Same rule as switching: an in-flight turn keeps running in the
            // background while the fresh session is displayed.
            await this.createNewSession();
            break;
          case 'renameSession': {
            const allSessions = this.getSessions();
            const target = allSessions.find(s => s.id === message.sessionId);
            if (target) {
              target.name = message.name;
              await this.saveSessions(allSessions);
              // Keep the to-do list's stored session name in step with the chat.
              this.services.todos.rename(message.sessionId, message.name);
              this.sendSessionList();
            }
            break;
          }
          case 'deleteSession': {
            // Ask for confirmation before deleting the session
            const delSession = this.getSessions().find(s => s.id === message.sessionId);
            const delConfirmOptions: ConfirmationOption[] = [
              { label: '🗑️ Delete Session', value: 'confirm', isDangerous: true },
              { label: '❌ Cancel', value: 'cancel' },
            ];
            const delDecision = await this.requestConfirmation(
              'Delete Session',
              `Delete "${delSession?.name ?? 'this session'}"? This cannot be undone.`,
              delConfirmOptions,
            );
            if (delDecision !== 'confirm') break;
            // A running turn for the deleted session has nowhere left to
            // persist — stop it so its late chunks can't post into a thread
            // whose session no longer exists.
            if (this.runningTurnSession === message.sessionId) this.stopRunningTurn();
            this.conversationBySession.delete(message.sessionId);
            const updatedSessions = this.getSessions().filter(s => s.id !== message.sessionId);
            await this.saveSessions(updatedSessions);
            // The session is gone — its to-do list AND its archived goals go
            // with it (a plain to-do "Clear" keeps the archive).
            this.services.todos.removeSession(message.sessionId);
            // If we deleted the active session, switch to the last remaining one
            if (this.getActiveSessionId() === message.sessionId) {
              const fallback = updatedSessions[updatedSessions.length - 1];
              if (fallback) {
                await this.loadSession(fallback.id);
              } else {
                await this.setActiveSessionId('');
                this.conversation = [];
                this.syncTodoSession();
                this.postMessage({ type: 'historyRestored', messages: [] });
              }
            }
            this.sendSessionList();
            break;
          }
          case 'clearAllSessions': {
            // Ask for confirmation before wiping all sessions
            const confirmOptions: ConfirmationOption[] = [
              { label: '🗑️ Delete All Sessions', value: 'confirm', isDangerous: true },
              { label: '❌ Cancel', value: 'cancel' },
            ];
            const decision = await this.requestConfirmation(
              'Delete All Sessions',
              'This will permanently delete all chat sessions. This cannot be undone.',
              confirmOptions,
            );
            if (decision !== 'confirm') break;
            // Abort any in-flight LLM stream and clear pending approvals
            this.llmAbort?.abort();
            this.consentBroker.rejectAll();
            this.confirmBroker.rejectAll();
            clearSessionAutoApprovals();
            // Wipe all sessions
            await this.saveSessions([]);
            await this.setActiveSessionId('');
            this.conversation = [];
            this.conversationBySession.clear();
            // …and every to-do list, which belongs to a session.
            this.services.todos.removeAll();
            this.syncTodoSession();
            this.postMessage({ type: 'historyRestored', messages: [] });
            this.postMessage({ type: 'loading', loading: false });
            this.sendSessionList();
            this.markDirty();
            break;
          }
          // Skill management
          case 'getSkillCatalog':
            this.postMessage({
              type: 'skillCatalog',
              skills: this.services.skills.getAllSkills(),
            });
            break;
          case 'installSkill': {
            const installResult = this.services.skills.installSkill(message.skill);
            this.postMessage({
              type: 'skillInstalled',
              skillId: message.skillId,
              success: installResult,
            });
            break;
          }
          case 'uninstallSkill': {
            const uninstallResult = this.services.skills.uninstallSkill(message.skillId);
            this.postMessage({
              type: 'skillUninstalled',
              skillId: message.skillId,
              success: uninstallResult,
            });
            break;
          }
          case 'enableSkill':
            this.services.skills.enableSkill(message.skillId);
            this.postMessage({
              type: 'skillEnabled',
              skillId: message.skillId,
              enabled: true,
            });
            break;
          case 'disableSkill':
            this.services.skills.disableSkill(message.skillId);
            this.postMessage({
              type: 'skillEnabled',
              skillId: message.skillId,
              enabled: false,
            });
            break;
          case 'executeSkill': {
            // Inject the skill's prompt as a user message into the chat
            const skill = this.services.skills.getSkill(message.request.skillId);
            if (skill && skill.enabled) {
              const rawPrompt = skill.prompt || skill.knowledge || '';
              const skillCap = capSkillContent(rawPrompt, { maxChars: readSkillBudget(), skillName: skill.name });
              const prompt = skillCap.content;
              if (prompt) {
                // Build the content with skill context
                const skillContent = `[Skill: ${skill.name}]\n\n${prompt}`;
                await this.handleUserMessage(skillContent);
              } else {
                this.postMessage({
                  type: 'error',
                  message: `Skill "${skill.name}" has no prompt or knowledge content to execute.`,
                });
              }
            } else if (skill && !skill.enabled) {
              this.postMessage({
                type: 'error',
                message: `Skill "${skill.name}" is disabled. Enable it first.`,
              });
            } else {
              this.postMessage({
                type: 'error',
                message: `Skill "${message.request.skillId}" not found.`,
              });
            }
            break;
          }
          case 'getSkillDetail': {
            const skill = this.services.skills.getSkill(message.skillId);
            this.postMessage({
              type: 'skillDetail',
              skill: skill || null,
            });
            break;
          }
          case 'importSkillFromDisk': {
            // Open file picker for .json, .md, .tar.gz, .tgz, .zip skill files
            const uris = await vscode.window.showOpenDialog({
              canSelectFiles: true,
              canSelectFolders: false,
              canSelectMany: false,
              filters: {
                'Skill Files': ['json', 'md', 'tar.gz', 'tgz', 'zip'],
                'JSON Skills': ['json'],
                'SKILL.md': ['md'],
                'Skill Archives': ['tar.gz', 'tgz', 'zip'],
              },
              title: 'Import Skill',
            });
            if (!uris || uris.length === 0) {
              this.postMessage({ type: 'skillImportResult', success: false, error: 'No file selected' });
              break;
            }

            const filePath = uris[0].fsPath;
            const ext = filePath.toLowerCase();

            try {
              let importedSkill: any = null;

              if (ext.endsWith('.json')) {
                // ── JSON skill file ─────────────────────────────
                const raw = await vscode.workspace.fs.readFile(uris[0]);
                const text = Buffer.from(raw).toString('utf-8');
                const parsed = JSON.parse(text);
                if (!parsed.id || !parsed.name || !parsed.description) {
                  this.postMessage({
                    type: 'skillImportResult',
                    success: false,
                    error: 'Invalid skill file: missing required fields (id, name, description)',
                  });
                  break;
                }
                importedSkill = {
                  id: parsed.id,
                  name: parsed.name,
                  description: parsed.description,
                  version: parsed.version || '1.0.0',
                  author: parsed.author || 'Custom',
                  category: parsed.category || 'custom',
                  tags: parsed.tags || [],
                  icon: parsed.icon || '🧩',
                  prompt: parsed.prompt,
                  toolChain: parsed.toolChain,
                  knowledge: parsed.knowledge,
                  installed: true,
                  enabled: true,
                  builtin: false,
                  source: 'local' as const,
                  config: parsed.config,
                };

              } else if (ext.endsWith('.md')) {
                // ── SKILL.md file ───────────────────────────────
                const raw = await vscode.workspace.fs.readFile(uris[0]);
                const text = Buffer.from(raw).toString('utf-8');
                const parsed = parseSkillMd(text);
                const partial = skillFromParsedMd(parsed);
                importedSkill = {
                  ...partial,
                  installed: true,
                  enabled: true,
                  builtin: false,
                  source: 'local' as const,
                };

              } else if (ext.endsWith('.tar.gz') || ext.endsWith('.tgz') || ext.endsWith('.zip')) {
                // ── Archive (.tar.gz / .tgz / .zip) ─────────────
                const { dir } = await extractSkillArchive(filePath);
                let extractedSkill: any = null;

                // Try SKILL.md first, then .json
                const skillMdPath = findSkillMd(dir);
                if (skillMdPath) {
                  const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(skillMdPath));
                  const text = Buffer.from(raw).toString('utf-8');
                  const parsed = parseSkillMd(text);
                  const partial = skillFromParsedMd(parsed);
                  extractedSkill = {
                    ...partial,
                    installed: true,
                    enabled: true,
                    builtin: false,
                    source: 'local' as const,
                  };
                } else {
                  const jsonPath = findSkillJson(dir);
                  if (jsonPath) {
                    const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(jsonPath));
                    const text = Buffer.from(raw).toString('utf-8');
                    const parsed = JSON.parse(text);
                    extractedSkill = {
                      id: parsed.id || slugify(parsed.name || 'imported'),
                      name: parsed.name || 'Imported Skill',
                      description: parsed.description || 'No description',
                      version: parsed.version || '1.0.0',
                      author: parsed.author || 'Custom',
                      category: parsed.category || 'custom',
                      tags: parsed.tags || [],
                      icon: parsed.icon || '🧩',
                      prompt: parsed.prompt,
                      toolChain: parsed.toolChain,
                      knowledge: parsed.knowledge,
                      installed: true,
                      enabled: true,
                      builtin: false,
                      source: 'local' as const,
                      config: parsed.config,
                    };
                  }
                }

                // Collect included files for reference
                const files = collectFiles(dir);
                if (extractedSkill && files.length > 0) {
                  extractedSkill._archiveFiles = files;
                  extractedSkill._archiveDir = dir;
                } else {
                  cleanupTempDir(dir);
                }

                importedSkill = extractedSkill;

              } else {
                this.postMessage({
                  type: 'skillImportResult',
                  success: false,
                  error: `Unsupported file type: ${ext}. Use .json, .md, .tar.gz, .tgz, or .zip`,
                });
                break;
              }

              if (!importedSkill) {
                this.postMessage({
                  type: 'skillImportResult',
                  success: false,
                  error: 'Could not find a valid skill definition in the file or archive',
                });
                break;
              }

              const ok = this.services.skills.installSkill(importedSkill);
              if (ok) {
                this.postMessage({ type: 'skillImportResult', success: true, skill: importedSkill });
                // Refresh the catalog
                this.postMessage({
                  type: 'skillCatalog',
                  skills: this.services.skills.getAllSkills(),
                });
              } else {
                this.postMessage({
                  type: 'skillImportResult',
                  success: false,
                  error: `Skill "${importedSkill.id}" already exists`,
                });
              }
            } catch (err: any) {
              this.postMessage({
                type: 'skillImportResult',
                success: false,
                error: `Failed to import: ${err.message || String(err)}`,
              });
            }
            break;
          }
          // Skill registry — fetch remote skills
          case 'getRegistrySkills': {
            try {
              const results =
                await this.services.skillRegistry.fetchAllRegistries();
              const registrySkills =
                await this.services.skillRegistry.entriesToSkills(results);
              // Mark already-installed ones
              const installedIds = new Set(
                this.services.skills.getAllSkills().map((s) => s.id),
              );
              const skills = registrySkills.map((s) => ({
                ...s,
                installed: installedIds.has(s.id),
                enabled: installedIds.has(s.id),
              }));
              this.postMessage({ type: 'registrySkills', skills });
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(`ChatViewProvider: getRegistrySkills failed: ${msg}`);
              this.postMessage({ type: 'registrySkills', skills: [] });
            }
            break;
          }
          // Skill registry — install a skill from registry
          case 'installRegistrySkill': {
            try {
              const entry = message.entry;
              const sources = this.services.skillRegistry.getRegistryUrls();
              const sourceLabel = sources[0]?.label || 'Registry';
              const skill = await this.services.skillRegistry.downloadSkill(
                entry,
                sourceLabel,
              );
              if (!skill) {
                this.postMessage({
                  type: 'registryInstallResult',
                  success: false,
                  error: 'Failed to download skill from registry',
                });
                break;
              }
              skill.installed = true;
              skill.enabled = true;
              const ok = this.services.skills.installSkill(skill);
              if (ok) {
                this.postMessage({
                  type: 'registryInstallResult',
                  success: true,
                  skill,
                });
                // Refresh the catalog
                this.postMessage({
                  type: 'skillCatalog',
                  skills: this.services.skills.getAllSkills(),
                });
              } else {
                this.postMessage({
                  type: 'registryInstallResult',
                  success: false,
                  error: `Skill "${skill.id}" already exists`,
                });
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              this.postMessage({
                type: 'registryInstallResult',
                success: false,
                error: msg,
              });
            }
            break;
          }
          case 'saveBinary':
            await promptAndSaveBinary(message.request);
            break;
          case 'exportDocumentation': {
            // Gathers disk-side sources only; rendering stays in the webview.
            const payload = await collectDocumentationExport(message.request);
            this.postMessage({
              type: 'documentationExportPayload',
              requestId: message.requestId,
              payload,
            });
            break;
          }
          case 'saveSvg':
            await promptAndSaveSvg(message.content, message.defaultName);
            break;
          // Project creation wizard
          case 'dependencyCheck': {
            // Wizard "Dependencies" step: probe this machine for the toolchain the
            // selected template needs. Never throws — a broken probe rides the
            // report's `error` field so the wizard degrades to a soft warning.
            logger.info('ChatViewProvider: dependencyCheck received');
            const report = await checkProjectDependencies(
              message.templateId,
              message.templateOptions ?? {},
              { gitInit: message.gitInit !== false },
            );
            this.postMessage({ type: 'dependencyCheckResult', requestId: message.requestId, report });
            break;
          }
          case 'projectWizardCreate': {
            logger.info('ChatViewProvider: projectWizardCreate received');
            const request = message.request;
            // The webview sends targetPath:'' ("host will resolve") — resolve it
            // to the open workspace folder (blank dirs included), or ask the
            // user to pick a folder when none is open.
            let targetPath =
              (request.targetPath || '').trim() ||
              vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
              '';
            if (!targetPath) {
              const picked = await vscode.window.showOpenDialog({
                canSelectFolders: true,
                canSelectFiles: false,
                canSelectMany: false,
                openLabel: 'Create project here',
                title: 'Select the folder where the new project will be created',
              });
              targetPath = picked?.[0]?.fsPath || '';
            }
            if (!targetPath) {
              this.postMessage({
                type: 'projectWizardCreated',
                success: false,
                path: '',
                error: 'No target folder selected — project not created.',
              });
              break;
            }
            const projectResult = await this.services.projectCreation.createProject({ ...request, targetPath });
            // Dependencies, autonomous half: the wizard already probed the
            // machine, so when the user left "install project dependencies"
            // ticked the host runs the template's package install itself
            // (npm/pip/composer/…). A failure becomes a warning, never a
            // creation failure — the scaffold is already on disk.
            if (projectResult.success && request.installDependencies) {
              if (!projectResult.warnings) projectResult.warnings = [];
              const projectWarnings: string[] = projectResult.warnings;
              try {
                const plan = planForTemplate(request.templateId, request.templateOptions as any, {
                  gitInit: request.gitInit,
                });
                const outcomes = await runAutoInstalls(projectResult.path, plan.autoInstall, {
                  fileExists: (rel: string) => fs.existsSync(path.join(projectResult.path, rel)),
                });
                projectWarnings.push(...autoInstallWarnings(outcomes));
              } catch (err) {
                projectWarnings.push(
                  `Dependency install skipped: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            // ADO integration: create a work item for the scaffolded project.
            // Non-fatal — the project is already on disk; failures become a note.
            let adoNote = '';
            if (projectResult.success && request.adoIntegration) {
              try {
                const active = getActiveOrg(this._context, getSettings());
                if (active.name && active.project && active.pat) {
                  const wi = await this.services.ado.createWorkItem(
                    active.project,
                    request.adoWorkItemType || 'Task',
                    {
                      title: `Scaffold project: ${request.projectName}`,
                      description: request.projectDescription || undefined,
                      areaPath: request.adoAreaPath || undefined,
                    }
                  );
                  adoNote = ` · work item #${wi.id} created`;
                } else {
                  adoNote = ' · ADO integration skipped (no organization/PAT configured)';
                }
              } catch (err) {
                adoNote = ` · ADO integration failed: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
            this.postMessage({
              type: 'projectWizardCreated',
              success: projectResult.success,
              path: projectResult.path,
              error: projectResult.error,
              warnings: projectResult.warnings,
              templateId: request.templateId,
              projectName: request.projectName,
              documents: projectResult.documents,
              postCreateSteps: projectResult.postCreateSteps,
            });
            if (projectResult.success && projectResult.warnings?.length) {
              // Post-create steps (Flutter's native runners) get their own
              // wizard step; the remaining notes (KRiSA coercions, skipped
              // arming) still ride a toast so they survive the wizard closing.
              void vscode.window.showWarningMessage(
                `ADO Code: documentation project created with ${projectResult.warnings.length} note(s) — ${projectResult.warnings
                  .slice(0, 3)
                  .join(' · ')}`
              );
            }
            if (projectResult.success) {
              vscode.window.showInformationMessage(
                `ADO Code: project "${request.projectName}" created at ${projectResult.path}${adoNote}`
              );
              // A freshly scaffolded monorepo should offer `/new-service` right
              // away; the gate lives in the config the webview already holds.
              this.postConfig();
            }
            break;
          }
          case 'moveChatToEditor':
            await this.openChatInEditor();
            break;
          case 'moveChatToSidebar':
            this.moveChatToSidebar();
            break;
        }
      } catch (err) {
        logger.error('ChatViewProvider: message handler failed', err);
      }
    }

  // ── Remote approval bridge (mobile console) ──────────────────────────
  /** Downstream sink into the remote console (SSE). Installed by activate(). */
  private remoteBridge: ((event: RemoteDownstreamEvent) => void) | null = null;

  /**
   * The choice card waiting for an answer, if any.
   *
   * A console answers a card by posting plain text (POST /chat): the phone does
   * not have to prove which card it tapped. Remembering the id here lets that
   * plain text close the right desktop card — while a console that names an
   * OLDER card still wins, because it knows better than this field does.
   */
  private pendingChoiceRequestId: string | null = null;

  /**
   * The session that ASKED the question in `pendingChoiceRequestId`, plus the
   * frame posted for it.
   *
   * A turn keeps running when the user switches chats, so its card belongs to
   * the session that OWNS the run — never to whatever session happens to be on
   * screen when the question is raised. Keeping the frame lets loadSession()
   * re-post the card when the user comes back (the webview may have been
   * reloaded, or the card may never have been seen at all).
   */
  private pendingChoiceSessionId: string | null = null;
  private pendingChoiceFrame: any = null;

  /**
   * Turn-terminal frames (failures) raised while their session was off screen.
   * Re-posted by loadSession() so a detached turn's failure is not swallowed by
   * the chat that happened to be on screen at the time.
   */
  private pendingTurnNotices = new Map<string, any[]>();

  /**
   * Install the sink that mirrors approval cards to the mobile console.
   * Null when remote access is off: no bridge, no mirroring, no surface.
   */
  setRemoteBridge(sink: ((event: RemoteDownstreamEvent) => void) | null): void {
    this.remoteBridge = sink;
  }

  /**
   * The chat turn that is generating right now — the built-in agentic loop.
   *
   * Agent runs reach the console as `agentStatus`; a plain chat turn is not an
   * AgentRun at all, so without this the phone showed "no agent runs" while
   * the loop was streaming and calling tools. Snapshot form, for consoles that
   * join or reload mid-turn (`GET /turn`); live changes go out as `turnStatus`.
   */
  activeTurnSnapshot(): RemoteTurnInfo | null {
    const info = sessionRunInfo(this.runningTurnSession, this.getActiveSessionId());
    if (!info) {
      return null;
    }
    const session = this.getSessions().find(s => s.id === info.id);
    const name = session?.name?.trim();
    return {
      sessionId: info.id,
      title: (name || info.title).slice(0, 120),
      startedAt: this.turnStartedAt ?? Date.now(),
      background: info.background,
    };
  }

  /** Push the current turn state to every connected console (live, not replay). */
  private broadcastTurnStatus(): void {
    this.remoteBridge?.({ type: 'turnStatus', turn: this.activeTurnSnapshot() });
  }

  /**
   * The active session's goal + to-do list — the two surfaces the To-do view
   * shows on the desktop, mirrored to the phone.
   *
   * Read straight from the TodoStore instead of keeping a copy: the console
   * must never show a plan the desktop has already moved past.
   */
  public planSnapshot(): RemotePlanEvent {
    const sessionId = this.getActiveSessionId() || null;
    let list: { goal?: { text?: string }; items?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }> } | null = null;
    try {
      list = sessionId ? this.services.todos.read(sessionId) : null;
    } catch {
      list = null;
    }
    const todos = (list?.items ?? []).map(item => ({
      content: item.content,
      status: item.status,
      ...(item.activeForm ? { activeForm: item.activeForm } : {}),
    }));
    return {
      type: 'plan',
      sessionId,
      goal: (list?.goal?.text ?? '').trim(),
      todos,
      total: todos.length,
      completed: todos.filter(item => item.status === 'completed').length,
      inProgress: todos.filter(item => item.status === 'in_progress').length,
    };
  }

  /**
   * Mirror the plan to every connected console.
   *
   * Fires on every store write (`set_goal` / `update_todo_list` plus each
   * automatic tick) — an SSE frame is tiny and the console patches in place.
   */
  private broadcastPlan(): void {
    const sink = this.remoteBridge;
    if (!sink) {
      return;
    }
    try {
      sink(this.planSnapshot());
    } catch (err) {
      logger.error('remote plan mirror failed', err);
    }
  }

  /** Mirror a card-creating (or card-clearing) webview message to the phone. */
  private mirrorApproval(message: any): void {
    const sink = this.remoteBridge;
    if (!sink || !message || typeof message !== 'object') return;
    // `remote: true` marks messages we posted ourselves after answering on
    // the phone: they clear the desktop card but must not be mirrored back
    // (the resolution was already broadcast with source: remote).
    if (message.remote === true) return;
    switch (message.type) {
      case 'consentRequest':
        sink({
          type: 'consentRequest',
          requestId: message.requestId,
          tool: message.tool,
          args: message.args ?? {},
          expiresAt: message.expiresAt,
        });
        break;
      case 'confirmationRequest':
        sink({
          type: 'confirmationRequest',
          requestId: message.requestId,
          title: message.title ?? '',
          description: message.description ?? '',
          options: message.options ?? [],
          expiresAt: message.expiresAt,
        });
        break;
      case 'promptExpired':
        sink({ type: 'approvalResolved', requestId: message.requestId, outcome: 'expired', source: 'host' });
        break;
    }
  }

  /** Broadcast a resolution so every surface drops the card. */
  private broadcastResolved(requestId: string, outcome: 'approved' | 'denied' | 'expired', source: 'host' | 'remote'): void {
    this.remoteBridge?.({ type: 'approvalResolved', requestId, outcome, source });
  }

  /**
   * Apply an approved scope to the in-flight consent request. Must run BEFORE
   * resolving, because the broker clears `pending` on resolve. Shared by the
   * desktop card and the phone card, so a remote approval widens exactly the
   * same allowlists a desktop approval would.
   */
  private applyConsentScope(scope?: string): void {
    if (!scope || scope === 'once') return;
    const pending = this.consentBroker.pending;
    if (!pending) return;
    if (scope === 'session') {
      // Allow for Session: exact command(s) (terminal, batch-aware) or tool name.
      if (pending.tool === 'run_terminal_command') {
        addSessionCommandApproval(terminalCommandKey(pending.args));
      } else {
        addSessionToolApproval(pending.tool);
      }
    } else if (scope === 'permanent' && pending.tool === 'run_terminal_command') {
      // Fire-and-forget: add EVERY command of a batch to the allowlist.
      for (const cmd of terminalCommandList(pending.args)) {
        addToTerminalAllowlist(cmd).catch(err =>
          logger.error(`[tool-approval] failed to update allowlist: ${err}`),
        );
      }
    }
  }

  /** Pending approvals — for a console that connects while a card is open. */
  pendingApprovals(): RemoteDownstreamEvent[] {
    const out: RemoteDownstreamEvent[] = [];
    const consent = this.consentBroker.pending;
    if (consent) {
      out.push({
        type: 'consentRequest',
        requestId: consent.requestId,
        tool: consent.tool,
        args: consent.args ?? {},
        expiresAt: consent.expiresAt,
      });
    }
    const confirm = this.confirmBroker.pending as {
      requestId: string;
      title?: string;
      description?: string;
      options?: { label: string; value: string; isDangerous?: boolean }[];
      expiresAt?: number;
    } | null;
    if (confirm) {
      out.push({
        type: 'confirmationRequest',
        requestId: confirm.requestId,
        title: confirm.title ?? '',
        description: confirm.description ?? '',
        options: confirm.options ?? [],
        expiresAt: confirm.expiresAt,
      });
    }
    return out;
  }

  /**
   * Answer an in-flight consent request from the remote console.
   *
   * Race safety: the decision is applied only while the supplied requestId is
   * STILL the pending one, so a duplicate tap, a second phone or a card that
   * was already answered fails with 409 instead of deciding the next request.
   */
  async handleRemoteConsent(payload: {
    requestId: string;
    approved: boolean;
    scope?: string;
  }): Promise<{ status: number; body?: unknown }> {
    const pending = this.consentBroker.pending;
    if (!pending || pending.requestId !== payload.requestId) {
      return { status: 409, body: { error: 'no longer pending' } };
    }
    const scope = payload.approved ? (payload.scope as RemoteConsentScope | undefined) : undefined;
    this.applyConsentScope(scope);
    this.consentBroker.resolve(payload.requestId, payload.approved);
    this.broadcastResolved(payload.requestId, payload.approved ? 'approved' : 'denied', 'remote');
    // Close the desktop card with the DECISION, not a timeout. `promptExpired`
    // only cleared the confirmation map and left the card on screen, so the
    // same question could be answered a second time (or linger forever).
    this.postMessage({
      type: 'approvalResolved',
      requestId: payload.requestId,
      outcome: payload.approved ? 'approved' : 'denied',
      source: 'remote',
      remote: true,
    });
    return { status: 200, body: { ok: true } };
  }

  /** Answer an in-flight confirmation request from the remote console. */
  async handleRemoteConfirmation(payload: {
    requestId: string;
    value?: string;
  }): Promise<{ status: number; body?: unknown }> {
    const value = payload.value ?? '';
    const pending = this.confirmBroker.pending as {
      requestId: string;
      options?: { value: string }[];
    } | null;
    if (!pending || pending.requestId !== payload.requestId) {
      return { status: 409, body: { error: 'no longer pending' } };
    }
    if (!value || !(pending.options ?? []).some(option => option.value === value)) {
      return { status: 400, body: { error: 'unknown option value' } };
    }
    this.confirmBroker.resolve(payload.requestId, value);
    this.broadcastResolved(payload.requestId, 'approved', 'remote');
    // Same reason as the consent path: the card closes on a decision. The
    // picked value travels along, because "approved" alone cannot render what
    // the user chose on the other surface.
    this.postMessage({
      type: 'approvalResolved',
      requestId: payload.requestId,
      outcome: 'approved',
      answer: value,
      source: 'remote',
      remote: true,
    });
    return { status: 200, body: { ok: true } };
  }

  /**
   * The chat thread as the desktop webview shows it, mirrored for the phone.
   *
   * Fed from `postMessage` (one choke point for everything the webview
   * receives) and from `handleUserMessage` (where a user turn enters), so the
   * console renders the choice block the model just emitted instead of a
   * stream of approvals with no conversation around them.
   */
  /**
   * The tool calls the agent made, for the remote console's activity feed.
   *
   * The transcript mirror covers messages and approvals cover the calls that
   * stopped to ask — but a consent-free call (read_file, search_files, a `yolo`
   * turn) is invisible on the phone, which is exactly when the console should
   * be showing that the agent is doing something.
   *
   * Fed from the SAME `postMessage` choke point as the transcript, so the phone
   * learns what the desktop was already told and never more: under
   * `chat.showToolCalls=false` the loop posts the call with `arguments: {}`, so
   * the console renders the tool's NAME and status but no payload.
   */
  private readonly toolFeed = new ToolActivityFeed(event => this.remoteBridge?.(event));

  /**
   * The files those calls changed, for the console's Changes view.
   *
   * Fed from the same choke point and for the same reason: a `yolo` edit
   * never raises an approval card, so the approval routes alone would leave the
   * phone unable to answer "what did it touch?".
   */
  private readonly changedFiles = new ChangedFilesTracker(event => this.remoteBridge?.(event));

  /** Mirror one webview-bound message into the tool feed (no-op for others). */
  private mirrorTool(message: {
    type?: string;
    call?: { id?: string; name?: string; arguments?: unknown };
    callId?: string;
    content?: string;
  }): void {
    if (!message || typeof message.type !== 'string') { return; }
    if (message.type === 'toolCall') {
      const call = message.call ?? {};
      const id = String(call.id ?? '').trim();
      if (!id) { return; }
      const started = this.toolFeed.start(id, String(call.name ?? 'tool'), summariseToolArguments(call.arguments));
      // The thread shows the call under the message that asked for it; the feed
      // is only the rolling window of what is running now.
      if (started) { this.transcriptMirror.noteTool(started); }
      // Paths come from the RAW arguments, never from the clipped digest: the
      // Changes view has to name the file, not a 100-character preview of it.
      this.changedFiles.start(id, String(call.name ?? 'tool'), call.arguments);
      return;
    }
    if (message.type === 'toolResult') {
      if (message.callId) {
        const settled = this.toolFeed.finishWithResult(String(message.callId), message.content);
        if (settled) { this.transcriptMirror.noteTool(settled); }
        this.changedFiles.settle(String(message.callId), settled ? settled.status : 'ok');
      }
      return;
    }
    // `chat.showToolCalls=false` posts completion as a bare tick with no result
    // body — the call still clearly finished, it just carries no verdict.
    if (message.type === 'toolCallDone' && message.callId) {
      const settled = this.toolFeed.finish(String(message.callId), 'ok');
      if (settled) { this.transcriptMirror.noteTool(settled); }
      this.changedFiles.settle(String(message.callId), 'ok');
    }
  }

  /** The tool feed for GET /tools (a console that connected mid-turn). */
  toolActivitySnapshot(): unknown {
    return this.toolFeed.event();
  }

  /** The changed files for GET /files (a console that connected mid-turn). */
  public changedFilesSnapshot(): RemoteFilesEvent {
    return this.changedFiles.snapshot();
  }

  private readonly transcriptMirror = new TranscriptMirror(
    event => this.remoteBridge?.(event),
    () => this.getActiveSessionId(),
  );

  /** Full transcript for `GET /transcript` — replay on every (re)connect. */
  public transcriptSnapshot(): RemoteTranscriptEvent {
    return this.transcriptMirror.snapshot();
  }

  /**
   * Close the choice card `requestId` names — or the pending one when the
   * answer arrived as bare text from the phone.
   *
   * `source` decides whether the webview hears about it. A DESKTOP answer is
   * already on screen there: echoing it back would re-close a card the user
   * has just dismissed. A CONSOLE answer must reach it, because otherwise the
   * desktop card stays live for a question that was already answered.
   */
  public resolveChoiceCard(
    requestId: string | undefined,
    answer: string,
    source: 'host' | 'remote',
  ): void {
    const id = (requestId ?? this.pendingChoiceRequestId ?? '').trim();
    if (id) {
      // The mirror is the phone's copy of the thread: closing the block there
      // is what makes a SECOND console drop buttons that can no longer land.
      this.transcriptMirror.resolveChoice(id, answer, source);
    }
    if (id && source === 'remote') {
      this.postMessage({ type: 'choiceAnswered', requestId: id, answer, source, remote: true });
    }
    if (!id || id === this.pendingChoiceRequestId) {
      this.pendingChoiceRequestId = null;
      this.pendingChoiceSessionId = null;
      this.pendingChoiceFrame = null;
    }
  }

  /**
   * Report a turn failure to the session that OWNS the turn.
   *
   * A detached turn (the user switched chats mid-run) must not drop its failure
   * into the chat that happens to be on screen — but it must not lose it
   * either: the frame is stamped and, while the owning session is off screen,
   * queued for loadSession() to re-post when the user comes back.
   */
  private postTurnError(turnSessionId: string | undefined, message: string): void {
    const frame: { type: 'error'; message: string; sessionId?: string } = { type: 'error', message };
    if (turnSessionId) frame.sessionId = turnSessionId;
    this.postMessage(frame);
    if (!turnSessionId || turnSessionId === this.getActiveSessionId()) return;
    const queued = this.pendingTurnNotices.get(turnSessionId) ?? [];
    queued.push(frame);
    this.pendingTurnNotices.set(turnSessionId, queued);
  }

  /**
   * The stamp a turn-owned prompt frame carries: the session that owns the
   * running turn (the session on screen when no turn is in flight).
   */
  private turnStamp(): { sessionId?: string } {
    const id = this.runningTurnSession ?? this.getActiveSessionId();
    return id ? { sessionId: id } : {};
  }

  /**
   * Re-post what the freshly loaded session still owes the user: a decision its
   * running turn is waiting on, or a failure that happened while another chat
   * was on screen.
   */
  private replayPendingTurnFrames(sessionId: string): void {
    const notices = this.pendingTurnNotices.get(sessionId);
    if (notices?.length) {
      this.pendingTurnNotices.delete(sessionId);
      for (const notice of notices) this.postMessage(notice);
    }
    // Same requestId ⇒ re-posting is idempotent: the webview overwrites its
    // card for that session instead of stacking a second one.
    if (this.pendingChoiceFrame && this.pendingChoiceSessionId === sessionId) {
      this.postMessage(this.pendingChoiceFrame);
    }
  }

  /**
   * Why a message typed on the phone must be refused right now, or null when it
   * can be accepted. ONE source of truth with the guard in `handleUserMessage`:
   * `remoteSendMessage` asks it BEFORE recording the answer, so an answer the
   * host will refuse never closes the card on both screens.
   */
  private remoteTurnRefusal(): string | null {
    const foreignTurn = foreignRunningTurn(this.runningTurnSession, this.getActiveSessionId());
    if (!foreignTurn) return null;
    return remoteRefusalNotice(this.getSessions().find(s => s.id === foreignTurn)?.name);
  }

  /**
   * A message typed on the phone. Deliberately the SAME entry point as the
   * webview's `sendMessage`, so slash commands, the busy/steering guard and
   * turn bookkeeping behave exactly as they do on the desktop.
   */
  public async remoteSendMessage(
    text: string,
    choiceRequestId?: string,
  ): Promise<{ status: number; body?: unknown }> {
    const trimmed = (text ?? '').trim();
    if (!trimmed) {
      return { status: 400, body: { error: 'text must be a non-empty string' } };
    }
    // The console answers a mirrored question by sending the option text, so
    // this POST IS the answer to the card the phone showed. Pin the id NOW: the
    // turn about to run may offer a NEW question and move the pending id off
    // the block the phone just answered.
    const answeredCard = (choiceRequestId ?? this.pendingChoiceRequestId ?? '').trim();
    // 409: the host refuses while another session is generating. Asked here,
    // BEFORE the answer is recorded, so a refused answer leaves the card
    // answerable on both sides (the console shows the reason in its banner
    // instead of parking the POST behind a desktop modal nobody can answer).
    const refusal = this.remoteTurnRefusal();
    if (refusal) {
      return { status: 409, body: { error: refusal } };
    }
    // Accepted — close the desktop card NOW, not when the turn finishes: a run
    // can stream for minutes, and all that while the desktop would keep
    // offering options for a question already answered on the phone (and let a
    // second answer overtake the first).
    if (answeredCard) {
      this.resolveChoiceCard(answeredCard, trimmed, 'remote');
    }
    // The POST is an ACKNOWLEDGEMENT, not a receipt. `handleUserMessage` only
    // resolves once the WHOLE agentic turn is over — minutes on a real task —
    // and holding the phone's HTTP request open that long is what made the
    // console look broken: through a tunnel the edge gives up first (Cloudflare
    // answers 524 after ~100 s), so a reply that HAD been received and answered
    // was reported as failed, and the send button sat in "Sending" until the
    // turn ended.
    //
    // Race the turn against a short grace window instead. A fast refusal (the
    // session went busy, a slash command said no, the LLM is unconfigured)
    // still reaches the phone with its real status; anything slower is accepted
    // with 202 and its output arrives over SSE like every other turn event.
    const turn = this.handleUserMessage(trimmed, undefined, 'remote').then(
      (accepted): RemoteChatAck => (accepted.ok
        ? { status: 200, body: { ok: true } }
        : { status: 409, body: { error: accepted.error ?? 'the message was not accepted' } }),
      (error: unknown): RemoteChatAck => ({
        status: 500,
        body: { error: error instanceof Error ? error.message : String(error) },
      }),
    );
    const early = await settlesWithin(turn, REMOTE_CHAT_ACK_GRACE_MS);
    if (early) {
      return early;
    }
    // A turn that fails AFTER the ACK has no HTTP response left to report it,
    // so log it — the phone sees the turn stop, the desk sees why.
    void turn.then((late) => {
      if (late.status >= 400) {
        console.warn(`[ado-code] remote chat turn failed after the send was accepted: ${JSON.stringify(late.body)}`);
      }
    });
    return { status: 202, body: { ok: true, accepted: true, running: true } };
  }

  /** Webview frames that carry chat text (everything else is local to the UI). */
  private mirrorTranscript(message: any): void {
    if (message?.type === 'assistantMessage' && typeof message.content === 'string') {
      this.transcriptMirror.noteAssistant(
        typeof message.id === 'string' ? message.id : undefined,
        message.content,
        message.done === true,
        { thinking: message.isThinking === true },
      );
      return;
    }
    if (message?.type === 'historyRestored' && Array.isArray(message.messages)) {
      this.transcriptMirror.reset(message.messages);
    }
  }

  public postMessage(message: any) {
    if (message?.type === 'historyRestored' && Array.isArray(message.messages) && message.messages.length === 0) {
      // Clearing the chat view is the ONE message that can drop a transcript from
      // the screen; log who asked for it so a "the messages vanished" report is
      // traceable instead of a guess.
      const caller = (new Error().stack || '').split('\n').slice(2, 4).map(l => l.trim()).join(' <- ');
      console.warn(`[ado-code] chat: clearing the chat view (${caller})`);
    }
    this._view?.webview.postMessage(message);
    this._editorPanel?.webview.postMessage(message);
    this.mirrorApproval(message);
    this.mirrorTool(message);
    this.mirrorTranscript(message);
  }

  /**
   * Insert text into the chat draft from an external source (right-click
   * context menu). Shows the chat panel if hidden, then posts the text.
   */
  public sendTextToChat(text: string): void {
    this.focus();
    this.postMessage({ type: 'insertText', text });
  }

  /**
   * Attach a file to the chat draft from the right-click context menu.
   * Uses the same `attachedFiles` message as the input-bar "Attach files"
   * button so the webview shows the [Attached file: ...] indicator.
   */
  public sendFileToChat(fileName: string, content: string): void {
    this.focus();
    this.postMessage({ type: 'attachedFiles', files: [{ name: fileName, content }] });
  }

  /** Mark content as changed — the next idle refresh cycle will pick it up. */
  private markDirty(): void {
    this._dirty = true;
  }

  /**
   * The window has not registered settings contributed by the running bundle
   * (typical right after an extension update: the new code is live, the settings
   * registry still holds the old package.json). Only a reload re-reads it.
   */
  private async offerReloadForStaleSettings(): Promise<void> {
    const reload = 'Reload Window';
    const pick = await vscode.window.showWarningMessage(STALE_SETTINGS_MANIFEST_HINT, reload);
    if (pick === reload) {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  }

  /** Record user interaction — resets the idle timer. */
  private touchIdle(): void {
    this._lastUserInteraction = Date.now();
  }

  /**
   * Prove the wizard's ADO configuration. The wizard no longer asks for a project
   * (that is picked per chat session from the header switcher), so the check is
   * "can we list this organization's projects" — the cheapest call that exercises
   * BOTH the organization name and the token. Never throws: the wizard renders the
   * verdict, so a bad PAT comes back as `{ ok: false, error }` instead of a red
   * banner somewhere else in the UI.
   */
  private async validateAdo(message: { organization?: string; pat?: string }): Promise<{ ok: boolean; organization?: string; projectCount?: number; error?: string }> {
    const s = getSettings();
    const active = getActiveOrg(this._context, s);
    const organization = message.organization || active.name;
    const pat = message.pat || active.pat;
    if (!organization || !pat) {
      return { ok: false, error: 'Organization and Personal Access Token are both required.' };
    }
    try {
      const projects = await new AdoClient(organization, pat).getProjects();
      return { ok: true, organization, projectCount: projects.length };
    } catch (err) {
      return { ok: false, organization, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Resolve the org project list. The welcome wizard types org+PAT BEFORE
   * saving them, so `services.ado` (built from saved settings) would throw
   * "AdoClient requires organization and PAT". When the webview supplies
   * unsaved credentials, fetch with a temporary client built from those;
   * otherwise fall back to the configured client.
   */
  private async fetchProjects(message: { organization?: string; pat?: string }) {
    if (message.organization && message.pat) {
      const temp = new AdoClient(message.organization, message.pat);
      return temp.getProjects();
    }
    const s = getSettings();
    const active = getActiveOrg(this._context, s);
    if (!active.name || !active.pat) {
      return [];
    }
    return this.services.ado.getProjects();
  }

  /**
   * Resolve model ids for the wizard's model picker. Like fetchProjects, the
   * wizard types provider/URL/key BEFORE saving them, so use the typed values
   * when supplied; otherwise fall back to saved settings. Also caches the
   * returned capability hints so _sanitizedConfig can use LIVE gateway data
   * (OpenRouter/Ollama) for the active model instead of the heuristic alone.
   */
  private async fetchModels(message: { provider?: string; apiUrl?: string; apiKey?: string }): Promise<ModelInfo[]> {
    const s = getSettings();
    const config = {
      provider: (message.provider as LlmProviderType) || s.llmProvider,
      apiUrl: message.apiUrl || s.llmApiUrl,
      apiKey: message.apiKey || s.llmApiKey,
      model: s.llmModel,
    };
    const models = await new LlmClient(config).listModels();
    this.lastModelInfos = models;

    // Update context manager with live context window data if available
    const activeModel = models.find(m => m.id === config.model);
    if (activeModel?.contextWindow && activeModel.contextWindow > 0) {
      this.contextManager.setMaxTokens(activeModel.contextWindow);
    }

    return models;
  }

  /**
   * Configuration payload for the webview. NEVER throws.
   *
   * Task 19: adoPat/llmApiKey never reach the webview — secrets stay in the host.
   *
   * WHY: this used to be able to throw (malformed `adoCode.organizations`, a
   * settings read that fails on an odd workspace), and it is called before the
   * first `config` message is posted. A throw rejected `resolveWebviewView`
   * before the webview had ever heard from the host, so the chat view sat on its
   * pre-config spinner forever — indistinguishable from "the extension never
   * loaded", with no error and no way out. The fallback payload carries
   * `startupError`, so the webview can explain itself and offer a way forward.
   */
  private _sanitizedConfig(isEditor: boolean = false) {
    try {
      return this._buildConfig(isEditor);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('config: could not build the webview configuration', message);
      return { configured: false, startupError: message } as any;
    }
  }

  /**
   * Is the open folder a microservices repo? False for a folder-less window.
   */
  private isMicroservicesWorkspace(): boolean {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return !!root && this.services.projectCreation.isMicroservicesWorkspace(root);
  }

  private _buildConfig(isEditor: boolean = false) {
    const s = getSettings();
    const active = getActiveOrg(this._context, s);
    return {
      adoOrganization: active.name,
      adoProject: active.project,
      llmProvider: s.llmProvider,
      llmApiUrl: s.llmApiUrl,
      llmModel: s.llmModel,
      mode: s.mode,
      chatInputWhileBusy: s.chatInputWhileBusy,
      chatSuggestDelegation: s.chatSuggestDelegation,
      chatDensity: s.chatDensity,
      chatShowThinking: s.chatShowThinking,
      chatShowToolCalls: s.chatShowToolCalls,
      configured: Boolean(s.llmApiKey),
      // F1: the webview never receives the secrets themselves, so it has to
      // know WHICH ones the host already stores. Without this the re-opened
      // wizard showed two empty secret fields and kept Save disabled until the
      // user retyped the API key — even though it was still configured.
      secretConfigured: { adoPat: Boolean(active.pat), llmApiKey: Boolean(s.llmApiKey) },
      // ADO is optional: `configured` (LLM) gates the welcome wizard, but ADO
      // features only activate once the org + project + PAT are present.
      adoConfigured: Boolean(active.name && active.project && active.pat),
      adoConnectionConfigured: Boolean(active.name && active.pat),
      // Capabilities of the ACTIVE model — the webview gates image pasting
      // (vision) and warns when tool calling is unavailable. Precedence:
      // user override > LIVE gateway hints (cached from the last /models
      // fetch — OpenRouter and Ollama expose them) > id heuristic.
      modelCapabilities: getModelCapabilities(s.llmModel, this.liveHintsFor(s.llmModel), s.llmCapabilityOverrides),
      // The chat autocomplete hides `/new-service` unless the repo can grow one.
      microservices: this.isMicroservicesWorkspace(),
      isEditor,
    };
  }

  /** Broadcast configuration to the sidebar view (isEditor: false) and editor panel (isEditor: true). */
  public postConfig(overrides?: Record<string, any>): void {
    if (this._view) {
      this._view.webview.postMessage({ type: 'config', config: { ...this._sanitizedConfig(false), ...overrides } });
    }
    if (this._editorPanel) {
      this._editorPanel.webview.postMessage({ type: 'config', config: { ...this._sanitizedConfig(true), ...overrides } });
    }
  }

  /** Restore active work item detail into the webview (task panel). */
  private async restoreActiveWorkItemDetail(): Promise<void> {
    if (!this.activeWorkItem) return;
    try {
      const project = this.activeProject();
      const { detail, comments } = await this.services.ado.getWorkItemWithDiscussion(project, this.activeWorkItem.id);
      this.postMessage({
        type: 'workItemDetail',
        item: await this.resolveWorkItemImages({
          id: detail.id,
          title: detail.fields['System.Title'],
          state: detail.fields['System.State'],
          assignedTo: detail.fields['System.AssignedTo']?.displayName ?? '',
          workItemType: detail.fields['System.WorkItemType'],
          description: detail.fields['System.Description'] || '',
          acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '',
          tags: detail.fields['System.Tags'] || '',
          areaPath: detail.fields['System.AreaPath'] ?? '',
          iterationPath: detail.fields['System.IterationPath'] ?? '',
          creator: detail.fields['System.CreatedBy']?.displayName ?? '',
          comments: comments.map(c => ({ id: c.id, text: c.text, createdBy: c.createdBy.displayName, createdDate: c.createdDate })),
        }),
      });
    } catch (err) {
      logger.error('Chat: failed to restore active work item detail', err);
    }
  }

  /** Live capability hints for a model id from the last /models fetch. */
  private liveHintsFor(modelId: string): { vision?: boolean; tools?: boolean } | undefined {
    const info = this.lastModelInfos.find(m => m.id === modelId);
    if (!info) return undefined;
    const hints: { vision?: boolean; tools?: boolean } = {};
    if (info.vision !== undefined) hints.vision = info.vision;
    if (info.tools !== undefined) hints.tools = info.tools;
    return Object.keys(hints).length > 0 ? hints : undefined;
  }

  /** Return all VS Code settings for the Configuration page. */
  private _allSettings(): ConfigSettingsMap {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    // Iterate the canonical key list (src/shared/configSchema) rather than a
    // local copy: the hand-maintained duplicate silently dropped 5 settings
    // once, so a Save would clobber their real values (mcp.servers).
    const result: ConfigSettingsMap = {};
    for (const key of CONFIG_SETTING_KEYS) {
      result[key] = cfg.get(key);
    }
    // NOTE: modelCapabilities is deliberately NOT included — saveConfig
    // writes every key back to settings, and a derived value must never be
    // persisted. The page consumes the shared heuristic (src/shared/modelCapabilities.ts).
    return result;
  }

  /** Task 19: persist config from the welcome screen (never echo secrets back). */
  private async applyConfigUpdate(config: unknown): Promise<void> {
    const payload =
      config && typeof config === 'object' && !Array.isArray(config)
        ? (config as Record<string, unknown>)
        : {};
    const cfg = vscode.workspace.getConfiguration('adoCode');
    // R7: validate the untrusted wizard payload key-by-key (unknown props are
    // ignored, non-JSON values are dropped) instead of the old `any` passthrough.
    const { entries, ignored } = parseWizardConfigPayload(config);
    if (ignored.length > 0) {
      console.warn(`[ado-code] wizard config: ignoring invalid values for ${ignored.join(', ')}`);
    }
    // F2: the wizard cannot show the stored secrets, so a blank adoPat /
    // llmApiKey is "I could not see it / unchanged" — NOT a request to clear.
    // Writing '' here wiped the stored credentials on every re-open of the
    // wizard. Every other key keeps empty-means-empty semantics.
    const { writable, kept } = splitBlankWriteOnlySecrets(entries);
    if (kept.length > 0) {
      console.log(`[ado-code] wizard config: keeping stored ${kept.join(', ')} (left blank)`);
    }
    // Fail-soft, key by key. One rejected write must NOT abort the rest of the
    // save: the wizard only closes once the host republishes a config, and that
    // needs `llmApiKey` to land. A failing `adoPat` write (stale settings
    // manifest, read-only workspace settings) used to throw straight out of this
    // method BEFORE the key was written AND before the refreshed config went
    // out, so "Save & Continue" looked completely dead — the only trace was an
    // output-channel log the user never opens.
    const failures: string[] = [];
    let staleManifest = false;
    for (const [settingKey, value] of writable) {
      try {
        await updateSettingRespectingScope(cfg, settingKey, value);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        failures.push('"' + settingKey + '": ' + reason);
        // "…is not a registered configuration" is not a value problem: the
        // running window predates this manifest, so retyping cannot help.
        if (isUnregisteredSettingError(err)) staleManifest = true;
        logger.error('config: could not save ' + settingKey, reason);
      }
    }
    // The workspace-state bindings are bookkeeping: a failure there must not
    // abort the save either — it would skip the config republish below and
    // leave the wizard latched on "Saving…".
    try {
      if (payload.adoOrganization !== undefined) {
        const org = payload.adoOrganization as string;
        await this._context.workspaceState.update('adoCode.activeOrgName', org || undefined);
      }
      if (payload.adoProject !== undefined) {
        const proj = payload.adoProject as string;
        await this._context.workspaceState.update('adoCode.activeProject', proj || undefined);
        // Re-check workspace binding after config save
        const root = this.services.git.workspaceRoot;
        if (root) this.checkProjectBinding(root);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failures.push('"activeOrgName/activeProject": ' + reason);
      logger.error('config: could not persist the active org/project binding', reason);
    }
    // The wizard is the one surface with no output channel of its own — say on
    // screen which keys did not land instead of failing in silence.
    if (failures.length > 0) {
      const [first, ...rest] = failures;
      const more = rest.length > 0 ? ' (+' + rest.length + ' more setting' + (rest.length === 1 ? '' : 's') + ')' : '';
      this.postMessage({ type: 'error', message: 'Failed to save ' + first + more });
      if (staleManifest) await this.offerReloadForStaleSettings();
    }
  }

  /** True while an LLM turn or a delegated agent run is in flight. Anything
   *  that is not turn lifecycle (work-item refresh, ADO reads) must consult
   *  this before posting on the chat channel's `loading` flag — those posts
   *  used to clear the turn spinner while the loop kept calling tools. */
  private isBusyProcessing(): boolean {
    return !!this.runningTurnSession || this.workingDepth > 0;
  }

  async refreshWorkItems(): Promise<void> {
    // C10 fix: resolve the ACTIVE org from workspaceState (getActiveOrg), not raw settings.
    const active = getActiveOrg(this._context, getSettings());
    if (!active.name || !active.pat || !active.project) {
      if (!active.project && active.name && active.pat) {
        this.postMessage({ type: 'workItems', items: [] });
        this.onItemsFetched?.([], '');
        return;
      }
      vscode.window.showWarningMessage('ADO Code: configure organization, project and PAT first.');
      return;
    }
    // Paired with the guard at the end of this method (see below).
    if (!this.isBusyProcessing()) this.postMessage({ type: 'loading', loading: true });
    // The signed-in user's display name (lazy, cached) — lets the sidebar
    // tree color-code items as mine / someone else's / unassigned.
    const currentUserPromise = this.getCurrentUserDisplayName();
    // The merged tree shows ONE dataset at a time (mode: mine / all /
    // unassigned) — fetch that mode's base list, then hierarchy-expand it
    // (parents + children fetched) so the tree renders real nesting
    // (Feature → User Story → Task) instead of flat roots for items whose
    // parents aren't in the same assignment group.
    try {
      const basePromise = this.workItemsMode === 'mine'
        ? this.services.ado.getWorkItemsAssignedTo(active.project)
        : this.workItemsMode === 'unassigned'
          ? this.services.ado.getUnassignedWorkItems(active.project)
          : this.services.ado.getAllWorkItems(active.project);
      const { items, baseIds } = await this.fetchHierarchy(active.project, basePromise);
      // M5 fix: map AdoWorkItem → WorkItemSummary (protocol shape) before posting.
      const summaries: WorkItemSummary[] = items.map(i => ({
        id: i.id,
        title: i.fields['System.Title'] ?? '',
        state: i.fields['System.State'] ?? '',
        assignedTo: i.fields['System.AssignedTo']?.displayName ?? '',
        workItemType: i.fields['System.WorkItemType'] ?? '',
        parentId: parentIdOf(i.fields as Record<string, unknown>),
        // Hierarchy-expanded items (parents/children of the base set) are context.
        isContext: !baseIds.has(i.id),
      }));
      // To webview (chat / task list)
      this.postMessage({ type: 'workItems', items: summaries });
      // To the sidebar tree view (built in Task 9) — via injected callback (C7)
      this.onItemsFetched?.(summaries, await currentUserPromise);
    } catch (err) {
      this.postMessage({ type: 'error', message: `Failed to fetch ${workItemsModeLabel(this.workItemsMode)}: ${err instanceof Error ? err.message : err}` });
    }

    // A work-item refresh is not part of a chat turn: never touch the turn
    // spinner while a turn or a delegated run is still in flight.
    if (!this.isBusyProcessing()) this.postMessage({ type: 'loading', loading: false });
  }

  /** Display name of the signed-in user, fetched once and cached. */
  private currentUserDisplayName = '';

  private async getCurrentUserDisplayName(): Promise<string> {
    if (this.currentUserDisplayName) return this.currentUserDisplayName;
    try {
      const me = await this.services.ado.getMe();
      this.currentUserDisplayName = me.displayName ?? '';
    } catch {
      // Identity unknown — the tree falls back to "assigned to someone
      // else" for every assigned item; not worth erroring over.
    }
    return this.currentUserDisplayName;
  }

  /**
   * Fetch a base work item set and hierarchy-expand it for the sidebar trees.
   * Expansion is best-effort: if it fails (network blip etc.) the base set is
   * returned unchanged so the trees still populate.
   */
  private async fetchHierarchy(
    project: string,
    basePromise: Promise<AdoWorkItem[]>
  ): Promise<{ items: AdoWorkItem[]; baseIds: Set<number> }> {
    const base = await basePromise;
    const baseIds = new Set(base.map(i => i.id));
    if (base.length === 0) return { items: [], baseIds };
    try {
      const items = await this.services.ado.expandHierarchy(project, base);
      // Log the expansion so a flat tree can be diagnosed from the Output
      // channel — e.g. "42 items (5 base, 37 context)" means expansion ran.
      logger.info(`Work item hierarchy: ${items.length} items (${base.length} base, ${items.length - base.length} context)`);
      if (!this._parentSampleLogged) {
        this._parentSampleLogged = true;
        // Raw System.Parent value of the first base item — tells us which
        // serialization shape this ADO org uses ({id} vs bare number).
        logger.info(`System.Parent raw sample: ${JSON.stringify(base[0]?.fields?.['System.Parent'])}`);
      }
      return { items, baseIds };
    } catch (err) {
      logger.warn('Work item hierarchy expansion failed — showing the base list', err);
      if (!this._hierarchyFallbackWarned) {
        this._hierarchyFallbackWarned = true;
        vscode.window.showWarningMessage('ADO Code: could not expand the work item hierarchy (see Output → ADO Code). Showing the base list.');
      }
      return { items: base, baseIds };
    }
  }

  // C-4 fix: declared HERE (Task 10), once — Tasks 11/13 refine it but must
  // NOT re-declare (TS2300 duplicate member).
  private activeWorkItem?: WorkItemContext;
  // Which dataset the merged Work Items tree shows (persisted per workspace).
  private workItemsMode: WorkItemsMode = 'mine';
  // One-time warning when hierarchy expansion falls back to the base list.
  private _hierarchyFallbackWarned = false;
  // One-time raw System.Parent sample (diagnoses serialization shape).
  private _parentSampleLogged = false;

  // ── Workspace project binding ──────────────────────────────────────
  /** Reads .ado-code/config.json (workspace-level ADO project binding). */
  private readWorkspaceConfig(root: string): { adoProject?: string; adoOrganization?: string } | null {
    try {
      const configPath = path.join(root, '.ado-code', 'config.json');
      if (!fs.existsSync(configPath)) return null;
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Writes .ado-code/config.json to bind this workspace to an ADO project. */
  private writeWorkspaceConfig(root: string, config: { adoProject: string; adoOrganization: string }): void {
    const dir = path.join(root, '.ado-code');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  }

  /**
   * Check if the current ADO project is bound to this workspace.
   * If not bound, offer to bind. If bound to a different project, warn.
   */
  private async checkProjectBinding(root: string): Promise<void> {
    const settings = getSettings();
    const active = getActiveOrg(this._context, settings);
    const currentProject = active.project;
    const currentOrg = active.name;
    if (!currentProject || !currentOrg) return;

    const stored = this.readWorkspaceConfig(root);

    if (!stored) {
      // Not bound yet — offer to bind
      const choice = await this.requestConfirmation(
        'Bind ADO Project',
        `Bind this workspace to ADO project "${currentProject}" (${currentOrg})? This prevents accidentally working on items from the wrong project.`,
        [
          { label: `Bind to ${currentProject}`, value: 'bind' },
          { label: 'Skip', value: 'skip', isDangerous: true },
        ]
      );
      if (choice === 'bind') {
        this.writeWorkspaceConfig(root, { adoProject: currentProject, adoOrganization: currentOrg });
        vscode.window.showInformationMessage(`ADO Code: workspace bound to ${currentOrg}/${currentProject}.`);
      }
      return;
    }

    // Bound — check for mismatch
    if (stored.adoProject !== currentProject || stored.adoOrganization !== currentOrg) {
      const choice = await this.requestConfirmation(
        'Project Mismatch',
        `This workspace is bound to "${stored.adoProject}" (${stored.adoOrganization}), but your active ADO project is "${currentProject}" (${currentOrg}). Working on items from the wrong project can cause issues.`,
        [
          { label: `Switch to ${currentProject}`, value: 'switch' },
          { label: `Keep ${stored.adoProject}`, value: 'keep' },
          { label: 'Unbind', value: 'unbind', isDangerous: true },
        ]
      );
      if (choice === 'switch') {
        this.writeWorkspaceConfig(root, { adoProject: currentProject, adoOrganization: currentOrg });
        vscode.window.showInformationMessage(`ADO Code: workspace re-bound to ${currentOrg}/${currentProject}.`);
      } else if (choice === 'unbind') {
        fs.unlinkSync(path.join(root, '.ado-code', 'config.json'));
        vscode.window.showInformationMessage('ADO Code: workspace project binding removed.');
      }
      // 'keep' — do nothing, continue with current project
    }
  }

  /**
   * Workspace init checks: empty directory, git init, AGENTS.md generation.
   * Runs once on webview init — non-blocking.
   */
  private async checkWorkspaceInit(): Promise<void> {
    try {
      const root = this.services.git.workspaceRoot;
      if (!root) return;

      // 0) Bind ADO project to this workspace
      await this.checkProjectBinding(root);

      // 1) Empty directory — help user create a new project
      const entries = fs.readdirSync(root, { withFileTypes: true });
      const meaningful = entries.filter(e =>
        !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '__pycache__'
      );
      if (meaningful.length === 0) {
        await this.handleEmptyDirectory();
        return;
      }

      // 2) Not a git repo — offer to init
      const isGit = await this.services.git.isGitRepo();
      if (!isGit) {
        await this.offerGitInit();
      }

      // 3) AGENTS.md — generate when missing; offer a sync when the
      // repository understanding (.ado-code/understanding) shows the file
      // is outdated (build commands, structure, or LLM summary changed).
      await this.checkAgentsMd(root);

      // 4) .ado-code not ignored — offer to add it to .gitignore/.dockerignore
      await this.checkDotAdoCodeIgnored(root);
    } catch (err) {
      logger.error('Chat: workspace init check failed', err);
    }
  }

  /** Handle an empty workspace — ask what the user wants to build. */
  private async handleEmptyDirectory(): Promise<void> {
    const choice = await this.requestConfirmation(
      'Empty Workspace',
      'This directory is empty. Would you like to set up a new project?',
      [
        { label: 'Create New Project', value: 'create' },
        { label: 'Open Existing Folder', value: 'open' },
        { label: 'Skip', value: 'skip', isDangerous: true },
      ]
    );

    if (choice === 'create') {
      // Route through the full wizard — it resolves this directory as the
      // target path and covers ALL templates (the legacy inline scaffolders
      // only covered 6 types and duplicated ProjectCreationService).
      this.postMessage({ type: 'openProjectWizard' });
    } else if (choice === 'open') {
      vscode.commands.executeCommand('workbench.action.files.openFolder');
    }
  }

  /** Offer to initialize git in the workspace. */
  private async offerGitInit(): Promise<void> {
    const choice = await this.requestConfirmation(
      'Initialize Git',
      'This workspace is not a git repository. Initialize one?',
      [
        { label: 'git init', value: 'init' },
        { label: 'Skip', value: 'skip', isDangerous: true },
      ]
    );
    if (choice !== 'init') return;

    try {
      const exec = execFile;
      await new Promise<void>((resolve, reject) => {
        exec('git', ['init'], { cwd: this.services.git.workspaceRoot }, (err: any) => err ? reject(err) : resolve());
      });
      vscode.window.showInformationMessage('ADO Code: git repository initialized.');
    } catch (err) {
      vscode.window.showErrorMessage(`ADO Code: git init failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * AGENTS.md lifecycle, powered by the repository understanding:
   *  - missing  → offer to generate a starter file (the cached LLM summary
   *    is folded in when one exists);
   *  - outdated → offer to sync. "Outdated" means the derived facts
   *    (description, build/test/lint commands, top-level structure) or the
   *    cached LLM repo summary no longer match what AGENTS.md says. The
   *    managed block between the `<!-- ado-code:managed -->` markers is
   *    replaced in place; edits outside it are always preserved.
   *
   * The generate-when-missing offer always runs (as before this rework);
   * sync offers are gated by `adoCode.understanding.agentsMdSync`. Declines
   * are remembered per workspace against the exact candidate, so the offer
   * only reappears when something actually changed.
   */
  public async checkAgentsMd(root?: string): Promise<void> {
    try {
      const wsRoot = root ?? this.services.git.workspaceRoot;
      if (!wsRoot) return;
      const settings = getSettings();

      // Understanding input for generation + drift: cheap reads after a
      // fingerprint-only refresh — never blocks on the paid summarizer.
      let summary = '';
      const understanding = this.services.understanding;
      if (settings.understandingEnabled && understanding) {
        try { await understanding.ensureFresh(); } catch { /* best effort */ }
        summary = understanding.getRepoSummary().trim();
      }

      const decision = evaluateAgentsMdSync(wsRoot, { summary }, this.agentsMdPrior());
      switch (decision.kind) {
        case 'none':
          return;
        case 'missing':
          await this.offerGenerateAgentsMd(wsRoot, decision);
          return;
        case 'update':
        case 'adopt': {
          if (!settings.agentsMdSync) return;
          await this.offerSyncAgentsMd(wsRoot, decision);
          return;
        }
      }
    } catch (err) {
      logger.debug('Chat: AGENTS.md sync check failed', err);
    }
  }

  /** Re-run the AGENTS.md sync check after the user refreshes understanding. */
  public notifyUnderstandingRefreshed(): void {
    void this.checkAgentsMd();
  }

  /** Offer to generate AGENTS.md when missing. */
  private async offerGenerateAgentsMd(root: string, decision: AgentsMdSyncDecision): Promise<void> {
    const keepsSync = getSettings().agentsMdSync;
    const choice = await this.requestConfirmation(
      'Missing AGENTS.md',
      keepsSync
        ? 'No AGENTS.md found. This file helps coding agents (Claude, Codex, Hermes, Pi) understand your project — build commands, structure, conventions — and ADO Code keeps it in sync as the repository changes. Generate it now?'
        : 'No AGENTS.md found. This file helps coding agents (Claude, Codex, Hermes, Pi) understand your project — build commands, structure, conventions. Generate it now?',
      [
        { label: 'Generate AGENTS.md', value: 'generate' },
        { label: 'Skip', value: 'skip', isDangerous: true },
      ]
    );
    if (choice === 'generate') {
      this.applyAgentsMdSync(root, decision);
      logger.info('Chat: AGENTS.md generated from workspace + understanding');
      void vscode.window.showInformationMessage('ADO Code: AGENTS.md generated.');
      await this.rememberAgentsMdDecision({ blockSig: decision.blockSig, factsSig: decision.factsSig, declines: 0 });
    } else if (choice === 'skip') {
      await this.declineAgentsMdSync(decision);
    }
  }

  /** Offer to bring an outdated AGENTS.md back in sync with the repo. */
  private async offerSyncAgentsMd(root: string, decision: AgentsMdSyncDecision): Promise<void> {
    const adopt = decision.kind === 'adopt';
    const title = adopt ? 'AGENTS.md out of sync' : 'AGENTS.md outdated';
    const description = adopt
      ? decision.reasons.join(' ')
      : `AGENTS.md no longer matches the repository understanding: ${decision.reasons.join('; ').toLowerCase()}. Updating rewrites only the generated section between the markers — anything you added elsewhere (Conventions, notes, …) is preserved.`;

    const choice = await this.requestConfirmation(title, description, [
      { label: adopt ? 'Sync AGENTS.md' : 'Update AGENTS.md', value: 'update' },
      { label: 'Preview changes', value: 'preview' },
      { label: 'Keep as-is', value: 'keep', isDangerous: true },
    ]);

    if (choice === 'update') {
      this.applyAgentsMdSync(root, decision);
      logger.info(`Chat: AGENTS.md ${adopt ? 'synced' : 'updated'} (${decision.reasons.join('; ')})`);
      void vscode.window.showInformationMessage(`ADO Code: AGENTS.md ${adopt ? 'synced' : 'updated'}.`);
      await this.rememberAgentsMdDecision({ blockSig: decision.blockSig, factsSig: decision.factsSig, declines: 0 });
    } else if (choice === 'preview') {
      // Preview consumes the card; ask again once the diff is open.
      const agentsMdPath = path.join(root, 'AGENTS.md');
      const existing = fs.readFileSync(agentsMdPath, 'utf8');
      const candidateFull = adopt
        ? decision.candidate
        : replaceManagedBlock(existing, decision.candidate);
      this.openAgentsMdPreview(agentsMdPath, candidateFull);
      const apply = await this.requestConfirmation(
        'Apply AGENTS.md sync?',
        'A diff of the proposed AGENTS.md is open in the editor. Apply the changes now?',
        [
          { label: adopt ? 'Sync AGENTS.md' : 'Update AGENTS.md', value: 'update' },
          { label: 'Keep as-is', value: 'keep', isDangerous: true },
        ]
      );
      if (apply === 'update') {
        this.applyAgentsMdSync(root, decision);
        logger.info(`Chat: AGENTS.md ${adopt ? 'synced' : 'updated'} after preview`);
        await this.rememberAgentsMdDecision({ blockSig: decision.blockSig, factsSig: decision.factsSig, declines: 0 });
      } else if (apply === 'keep') {
        await this.declineAgentsMdSync(decision);
      }
    } else if (choice === 'keep') {
      await this.declineAgentsMdSync(decision);
    }
    // choice === null → card dismissed without a decision; re-offer next load.
  }

  /**
   * Write the candidate — full file for missing/adopt, in-place for update. The
   * write is content-guarded (ADO-27359): a sync that changes nothing must not
   * touch the file, so a no-op sync produces no mtime, facts or artifact churn.
   */
  private applyAgentsMdSync(root: string, decision: AgentsMdSyncDecision): void {
    const agentsMdPath = path.join(root, 'AGENTS.md');
    const next =
      decision.kind === 'update'
        ? replaceManagedBlock(
            fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, 'utf8') : '',
            decision.candidate
          )
        : decision.candidate;
    if (!writeManagedFileIfChanged(agentsMdPath, next)) {
      logger.debug('Chat: AGENTS.md already up to date — sync is a no-op');
    }
  }

  /** Remember that the user declined THIS candidate — stop re-offering it. */
  private async declineAgentsMdSync(decision: AgentsMdSyncDecision): Promise<void> {
    const prior = this.agentsMdPrior() ?? { declines: 0 };
    const sameFacts = prior.factsSig === decision.factsSig;
    await this.rememberAgentsMdDecision({
      blockSig: decision.blockSig,
      factsSig: decision.factsSig,
      declines: sameFacts ? (prior.declines ?? 0) + 1 : 1,
    });
    logger.debug('Chat: AGENTS.md sync declined (remembered per workspace)');
  }

  /** Per-workspace memory of declined AGENTS.md sync offers. */
  private agentsMdPrior(): AgentsMdSyncPrior | undefined {
    try {
      return this._context.workspaceState?.get<AgentsMdSyncPrior>(AGENTS_MD_SYNC_KEY);
    } catch {
      return undefined;
    }
  }

  private async rememberAgentsMdDecision(prior: AgentsMdSyncPrior): Promise<void> {
    try {
      await this._context.workspaceState?.update(AGENTS_MD_SYNC_KEY, prior);
    } catch { /* best effort */ }
  }

  /** Open a read-only diff of the proposed AGENTS.md against the current file. */
  private openAgentsMdPreview(currentPath: string, candidate: string): void {
    const tmp = path.join(os.tmpdir(), `ado-code-agentsmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`);
    try {
      fs.writeFileSync(tmp, candidate, 'utf8');
      void vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(currentPath),
        vscode.Uri.file(tmp),
        'AGENTS.md — ADO Code sync (preview)'
      );
      // The diff tab keeps its own buffer copy — clean the temp file later.
      const t = setTimeout(() => { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }, 30 * 60_000);
      t.unref?.();
    } catch (err) {
      logger.debug('Chat: AGENTS.md preview failed', err);
    }
  }

  /**
   * Offer to list `.ado-code` in .gitignore/.dockerignore so per-user
   * workspace data (memory, checkpoints, agent runs) is never committed or
   * baked into a Docker image. Gated by `adoCode.ignore.dotAdoCode` (default
   * on); a declined offer is remembered per workspace (workspaceState) so we
   * don't nag on every load. A git repo with no .gitignore yet gets one
   * synthesized — that is exactly the repo where .ado-code would be committed.
   */
  private async checkDotAdoCodeIgnored(root: string): Promise<void> {
    if (!getSettings().ignoreDotAdoCode) return;
    if (this._context.workspaceState.get<boolean>(IGNORE_DISMISS_KEY)) return;

    const missing = missingIgnoreTargets(root, DOT_ADO_CODE);
    const hasGitignore = fs.existsSync(path.join(root, '.gitignore'));
    if (!hasGitignore && (await this.services.git.isGitRepo())) {
      missing.push('.gitignore');
    }
    if (missing.length === 0) return;

    const choice = await this.requestConfirmation(
      'Ignore .ado-code',
      `ADO Code stores per-user workspace data in ".ado-code" (memory, checkpoints, agent runs). It is not listed in ${missing.join(' and ')}. Add it so it is never committed or baked into a Docker image?`,
      [
        { label: `Add to ${missing.join(' and ')}`, value: 'add' },
        { label: 'Skip', value: 'skip', isDangerous: true },
      ]
    );

    if (choice === 'add') {
      const added: string[] = [];
      for (const name of missing) {
        if (ensureEntryInIgnoreFile(path.join(root, name), DOT_ADO_CODE)) {
          added.push(name);
        }
      }
      if (added.length > 0) {
        logger.info(`Chat: added .ado-code to ${added.join(', ')}`);
        vscode.window.showInformationMessage(`ADO Code: added ".ado-code" to ${added.join(' and ')}.`);
      }
    } else if (choice === 'skip') {
      // Remember the user's choice so the offer does not reappear on every load.
      await this._context.workspaceState.update(IGNORE_DISMISS_KEY, true);
      logger.info('Chat: user declined to ignore .ado-code (remembered per workspace)');
    }
    // choice === null → card dismissed without a decision; re-offer next load.
  }

  /** H3: git pre-flight shared by startTask (Task 10) and startTaskWithAgent (Task 25).
   *  Returns true if it's safe to proceed.
   *
   *  Bug #26935: the title is a PARAMETER, not `this.activeWorkItem?.title`.
   *  `startTaskWithAgent` runs this pre-flight before it activates the item, so
   *  the ambient read slugged the task branch from whichever work item was
   *  active BEFORE the handoff (or from the `Work item <id>` fallback on a fresh
   *  session), while the runner was handed the correct title — the task branch
   *  and the run's worktree branch disagreed. */
  private async ensureGitReady(workItemId: number, title: string): Promise<boolean> {
    const settings = getSettings();
    // Task 28 (M16): pre-flight guard — underspecified task warning FIRST.
    const specified = await this.ensureTaskSpecified(workItemId);
    if (!specified) return false;
    // 1) Git repo required?
    if (settings.gitRequireGitRepo && !(await this.services.git.isGitRepo())) {
      vscode.window.showWarningMessage('ADO Code requires a git-enabled workspace. Open a folder inside a git repository to pick up tasks.');
      return false;
    }
    // 2) Uncommitted changes?
    if (settings.gitRequireCleanTree && await this.services.git.hasUncommittedChanges()) {
      const choice = await this.requestConfirmation(
        'Uncommitted Changes',
        'You have uncommitted changes. Switch branches anyway?',
        [
          { label: 'Switch Branch', value: 'yes' },
          { label: 'Cancel', value: 'cancel', isDangerous: true },
        ]
      );
      if (choice !== 'yes') return false;
    }
    // 3) Create the task branch (title passed in — see this method's note above)
    if (settings.gitCreateBranchOnTaskStart) {
      const created = await this.services.git.createTaskBranch(workItemId, title);
      this.postMessage({ type: 'gitStatus', isGitRepo: true, currentBranch: await this.services.git.getCurrentBranch(), branchCreated: created });
    }
    return true;
  }

  async startTask(workItemId: number, title: string): Promise<void> {
    // Fetch full detail so we can show the task panel and know the current state.
    const project = this.activeProject(); // H-4
    let detail;
    let comments;
    try {
      const result = await this.services.ado.getWorkItemWithDiscussion(project, workItemId);
      detail = result.detail;
      comments = result.comments;
    } catch (err) {
      this.postMessage({ type: 'error', message: `Failed to fetch work item: ${err instanceof Error ? err.message : err}` });
      return;
    }

    const currentState = detail.fields['System.State'] as string;
    const choice = await this.requestConfirmation(
      `Start ADO-${workItemId}`,
      `"${title}" — status will change from "${currentState}" to "Active" and a feature branch will be created.`,
      [
        { label: 'Start Task', value: 'start' },
        { label: 'Cancel', value: 'cancel', isDangerous: true },
      ]
    );
    if (choice !== 'start') return;

    // 0.6.5: one session per work item — starting a SECOND work item in a
    // session that already processed another one asks first (a fresh session
    // is offered). Aborts here on cancel, so no ADO state changes are made.
    if (!(await this.bindWorkItemToSession(workItemId, title))) return;

    // Change ADO status to Active
    await this.services.ado.updateWorkItem(project, workItemId, [
      { op: 'add', path: '/fields/System.State', value: 'Active' },
    ]);
    await this.services.ado.addComment(project, workItemId, 'ADO Code: state changed to **Active**.');

    // Set active work item with full detail
    this.activeWorkItem = {
      id: detail.id,
      // Same title decision point as the branch above (bug #26935): never
      // `undefined` in the task panel when System.Title is missing.
      title: resolveWorkItemTitle(detail.fields, workItemId),
      description: detail.fields['System.Description'] || '',
      acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '',
      tags: detail.fields['System.Tags'] || '',
      comments: comments.map(c => ({ author: c.createdBy.displayName, text: c.text, date: c.createdDate })),
    };
    this.cacheActiveWorkItem(detail.fields['System.ChangedDate']);

    // Git pre-flight (repo check, clean tree, branch creation). The task branch
    // is named from the detail just fetched, never from ambient active-item
    // state (bug #26935).
    const ok = await this.ensureGitReady(workItemId, resolveWorkItemTitle(detail.fields, workItemId));
    if (!ok) return;

    // Show task detail panel in the chat
    this.postMessage({ type: 'workItemDetail', item: await this.resolveWorkItemImages({
      id: this.activeWorkItem.id,
      title: this.activeWorkItem.title,
      state: 'Active',
      assignedTo: detail.fields['System.AssignedTo']?.displayName ?? '',
      workItemType: detail.fields['System.WorkItemType'],
      description: this.activeWorkItem.description,
      acceptanceCriteria: this.activeWorkItem.acceptanceCriteria,
      tags: this.activeWorkItem.tags,
      areaPath: detail.fields['System.AreaPath'] ?? '',
      iterationPath: detail.fields['System.IterationPath'] ?? '',
      creator: detail.fields['System.CreatedBy']?.displayName ?? '',
      comments: this.activeWorkItem.comments ?? [],
    })});

    vscode.window.showInformationMessage(`ADO Code: task ADO-${workItemId} picked up. Happy coding!`);
  }

  /** Task 25: one-click handoff — fetch detail+thread, git pre-flight, build prompt, delegate. */
  async startTaskWithAgent(workItemId: number, agent?: string): Promise<void> {
    // 1) Fetch the full work item + discussion thread (clarification Q&A
    //    included). Bug #26935: this read-only fetch has to happen BEFORE the git
    //    pre-flight, because the task branch is slugged from the title of the
    //    item being started — `this.activeWorkItem` is still the previously
    //    active item (or unset) until step 3 activates this one. Nothing mutates
    //    before the pre-flight's cancel path, so aborting still leaves no trace.
    const project = this.activeProject(); // H-4
    const { detail, comments } = await this.services.ado.getWorkItemWithDiscussion(project, workItemId);
    const wiTitle = resolveWorkItemTitle(detail.fields, workItemId);

    // 2) Git: repo check + branch creation (reuse Task 10 flow)
    const gitOk = await this.ensureGitReady(workItemId, wiTitle);
    if (!gitOk) return;

    // 3) Activate the work item — 0.6.5: one session per work item, so a second
    //    work item in the same session offers a fresh session before the
    //    delegation binds to it.
    if (!(await this.bindWorkItemToSession(workItemId, wiTitle))) return;
    // Bug #26935: hold the context in a local as well as in the field. The steps
    // below await user input (child-task choice, git confirmation), and
    // `this.activeWorkItem` can be reassigned by another handler in the
    // meantime — the prompt must describe the item being started, not whichever
    // item happens to be active when the prompt is finally built. The title
    // carries the neutral fallback, never `undefined`.
    const activeItem: WorkItemContext = {
      id: detail.id,
      title: wiTitle,
      state: detail.fields['System.State'],
      description: detail.fields['System.Description'] || '',
      acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '',
      tags: detail.fields['System.Tags'] || '',
      comments: comments.map(c => ({ author: c.createdBy.displayName, text: c.text, date: c.createdDate })),
    };
    this.activeWorkItem = activeItem;
    this.cacheActiveWorkItem(detail.fields['System.ChangedDate']);

    // 4) Fetch the full descendant subtree (children, grandchildren, …) —
    //    warn and include them as a delivery checklist in the agent prompt.
    const childTasks = await this.fetchChildSubtree(project, workItemId);

    if (childTasks.length > 0) {
      const childList = childTasks.map(c => `  #${c.id} [${c.state}] (${c.type}): ${c.title}`).join('\n');
      const choice = await this.requestConfirmation(
        'Child Tasks Found',
        `This work item has ${childTasks.length} child task(s):\n${childList}\n\nThese will be included in the agent's delivery checklist.`,
        [
          { label: 'Include Child Tasks & Continue', value: 'include' },
          { label: 'Continue Without Child Tasks', value: 'skip' },
          { label: 'Cancel', value: 'cancel', isDangerous: true },
        ]
      );
      if (choice === 'cancel' || !choice) return;
      if (choice === 'skip') childTasks.length = 0;
    }

    // 5) Build the prompt — includes the thread, so the agent gets the
    //    clarified spec the developer collected via Task 28
    const branch = await this.services.git.getCurrentBranch();
    // Inject the cached repository + work-item understanding so all agents
    // (including Pi, which doesn't auto-read project files) understand the
    // codebase. When understanding is available, it supersedes the raw
    // AGENTS.md dump (the facts/summary sections already cover it).
    const understanding = this.services.understanding?.toPromptString() ?? '';
    let projectContext: string | undefined;
    if (!understanding) {
      try {
        const agentsMd = path.join(this.services.git.workspaceRoot, 'AGENTS.md');
        projectContext = fs.readFileSync(agentsMd, 'utf8');
      } catch {
        // No AGENTS.md — agents still get the work item context.
      }
    }
    let prompt = buildAgentPrompt(
      activeItem,
      branch ?? 'unknown',
      projectContext,
      this.buildAgentMemoryContext(),
      understanding
    );

    // Append the child delivery checklist if the user chose to include them.
    if (childTasks.length > 0) {
      prompt += `\n\n${buildChildChecklist(childTasks)}`;
    }

    // 6) Delegate (Task 24) — status + result stream back to the webview.
    // H-3 fix: the runner is wired via setAgentRunner (Task 24), NOT on Services.
    // Pass the work item TITLE so the worktree branch is slugged from the ADO
    // subject (same as delegateToAgent), not from the prompt's first line.
    // Pass childIds so the post-run completion sync knows which items to close.
    if (!this.agentRunner) throw new Error('agent runner not wired yet (Task 24)');
    await this.agentRunner.delegate(
      workItemId,
      prompt,
      agent as any,
      wiTitle, // fetched title — not `this.activeWorkItem?.title` (bug #26935)
      childTasks.map(c => c.id)
    );
  }

  /** Task 13: real detail fetch + thread → activeWorkItem → system prompt. */
  async selectWorkItem(workItemId: number): Promise<void> {
    try {
      const project = this.activeProject(); // H-4
      const { detail, comments } = await this.services.ado.getWorkItemWithDiscussion(project, workItemId);
      // 0.6.5: one session per work item — selecting a DIFFERENT item into a
      // session that already processed another one asks first.
      const title = resolveWorkItemTitle(detail.fields, workItemId);
      if (!(await this.bindWorkItemToSession(workItemId, title))) return;
      this.activeWorkItem = {
        id: detail.id,
        title: detail.fields['System.Title'],
        description: detail.fields['System.Description'] || '',
        acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '',
        tags: detail.fields['System.Tags'] || '',
        comments: comments.map(c => ({ author: c.createdBy.displayName, text: c.text, date: c.createdDate })),
      };
      this.cacheActiveWorkItem(detail.fields['System.ChangedDate']);
      this.postMessage({ type: 'workItemDetail', item: await this.resolveWorkItemImages({
        id: this.activeWorkItem.id,
        title: this.activeWorkItem.title,
        state: detail.fields['System.State'],
        assignedTo: detail.fields['System.AssignedTo']?.displayName ?? '',
        workItemType: detail.fields['System.WorkItemType'],
        description: this.activeWorkItem.description,
        acceptanceCriteria: this.activeWorkItem.acceptanceCriteria,
        tags: this.activeWorkItem.tags,
        areaPath: detail.fields['System.AreaPath'] ?? '',
        iterationPath: detail.fields['System.IterationPath'] ?? '',
        creator: detail.fields['System.CreatedBy']?.displayName ?? '',
        comments: this.activeWorkItem.comments ?? [],
      })});
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: 'error', message });
    }
  }

  /** Clear the active work item selection. */
  clearActiveWorkItem(): void {
    this.activeWorkItem = undefined;
    this.services.understanding?.clearWorkItem();
    this.postMessage({ type: 'workItemDetail', item: null });
  }

  /**
   * Push the current active work item into the repository-understanding cache
   * (keyed by System.ChangedDate, so unchanged re-selections are no-ops).
   * Defensive: understanding is best-effort and must never break selection.
   */
  private cacheActiveWorkItem(changedDate?: string): void {
    try {
      if (this.activeWorkItem) {
        this.services.understanding?.setWorkItem(this.activeWorkItem, changedDate);
      }
    } catch {
      // Understanding cache failures are non-critical.
    }
  }

  /**
   * 0.6.5: "Review Task Detail" hands the work item to the AI. Fetches the
   * item + discussion thread, binds it to the chat session (one-session-per-
   * work-item guard), opens it in the detail panel, then runs a NORMAL chat
   * turn that asks the model to review the task — the review streams into the
   * chat like any AI answer (it may read the repo to ground the review, but
   * never mutates anything on its own).
   */
  async reviewTaskDetail(workItemId: number): Promise<void> {
    this.postMessage({ type: 'loading', loading: true });
    let proceedToReview = false;
    try {
      const project = this.activeProject(); // H-4
      const { detail, comments, creator } = await this.services.ado.getWorkItemWithDiscussion(project, workItemId);
      const title = resolveWorkItemTitle(detail.fields, workItemId);
      // 0.6.5: one work item per session — reviewing a DIFFERENT item in a
      // session that already processed another one asks first.
      if (!(await this.bindWorkItemToSession(workItemId, title))) return;
      proceedToReview = true;
      this.activeWorkItem = {
        id: detail.id,
        title,
        description: detail.fields['System.Description'] || '',
        acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '',
        tags: detail.fields['System.Tags'] || '',
        comments: comments.map(c => ({ author: c.createdBy.displayName, text: c.text, date: c.createdDate })),
      };
      this.cacheActiveWorkItem(detail.fields['System.ChangedDate']);
      this.postMessage({
        type: 'workItemDetail',
        item: {
          id: detail.id,
          title,
          state: detail.fields['System.State'],
          assignedTo: detail.fields['System.AssignedTo']?.displayName ?? '',
          workItemType: detail.fields['System.WorkItemType'],
          description: detail.fields['System.Description'] ?? '',
          acceptanceCriteria: detail.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? '',
          tags: detail.fields['System.Tags'] ?? '',
          areaPath: detail.fields['System.AreaPath'] ?? '',
          iterationPath: detail.fields['System.IterationPath'] ?? '',
          creator: creator?.displayName ?? '',
          comments: this.activeWorkItem.comments ?? [],
          reproSteps: detail.fields['Microsoft.VSTS.TCM.ReproSteps'] ?? '',
          systemInfo: detail.fields['Microsoft.VSTS.TCM.SystemInfo'] ?? '',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: 'error', message });
    } finally {
      // Only the pre-review phase is done — the review turn itself manages the
      // spinner through its streamed chunks.
      if (!proceedToReview) this.postMessage({ type: 'loading', loading: false });
    }
    if (!proceedToReview || !this.activeWorkItem) return;

    // The AI review turn: same session/system-prompt/tool pipeline as a user
    // message (see runChatTurn). Read-only guidance only — the model must not
    // change state or create anything during a review.
    try {
      await this.runChatTurn(this.buildReviewRequest(this.activeWorkItem));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.postMessage({ type: 'error', message });
    }
  }

  /** Compose the user message that drives the AI review of the bound work item. */
  private buildReviewRequest(item: WorkItemContext): string {
    const lines = [
      '[AI task review requested]',
      `Please review the ADO work item shown above (#${item.id} — "${item.title}") critically.`, // eslint-disable-line max-len
      '',
      'Produce a concise, structured review covering:',
      '1. **Clarity & completeness** — is the description and acceptance criteria specific enough to implement AND verify? What is missing, ambiguous, or contradictory?',
      '2. **Risks & blockers** — technical or process risks, dependencies, and open questions (including anything unresolved in the discussion thread).',
      '3. **Suggested approach** — high-level implementation steps and anything worth confirming before coding.',
      '4. **Recommendation** — is this task ready to start, or does it need clarification / breaking into smaller items first?',
      '',
      'You may inspect the repository (read/search only) to ground the review in the actual codebase. ', // eslint-disable-line max-len
      'This is a review — do NOT modify files, change work item state, comment on ADO, or create anything.',
    ];
    return lines.join('\n');
  }

  /** Task 28: ask the creator (or whoever) for clarification on the discussion thread. */
  async requestClarification(workItemId: number, question: string, mentionCreator = true): Promise<void> {
    const project = this.activeProject(); // H-4
    const { creator } = await this.services.ado.getWorkItemWithDiscussion(project, workItemId);

    // Mention syntax: ADO renders `<@uniqueName>` as a clickable @mention in the
    // web UI discussion. Fall back to plain displayName + email if mention fails.
    const mention = creator && mentionCreator
      ? `@${creator.displayName} <@${creator.uniqueName}>`
      : '';

    const text = [
      mention ? `**Clarification requested from ${creator?.displayName ?? 'the task owner'}:**` : '**Clarification requested:**',
      ``,
      // The mention itself must be IN the comment for the @-notification to fire.
      mention,
      question,
      ``,
      `_Requested via ADO Code — please reply on this thread._`,
    ].join('\n');

    await this.services.ado.addComment(project, workItemId, text);

    // Optionally move to a "needs info" state so it shows up in triage
    const needsInfoState = vscode.workspace.getConfiguration('adoCode').get<string>('ado.clarificationState', 'Blocked');
    if (needsInfoState) {
      try {
        // C9 fix: System.History is read-only; only patch System.State.
        await this.services.ado.updateWorkItem(project, workItemId, [
          { op: 'add', path: '/fields/System.State', value: needsInfoState },
        ]);
      } catch (err) {
        // State change is best-effort (may not be a valid transition for this
        // work item type/process template); the comment is the source of truth.
        vscode.window.showWarningMessage(`ADO Code: comment posted, but state change to '${needsInfoState}' failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    vscode.window.showInformationMessage(`ADO Code: clarification request posted to ADO-${workItemId}.`);
  }

  /** Task 28: check back for replies on the thread. */
  async checkTaskReplies(workItemId: number): Promise<void> {
    const project = this.activeProject(); // H-4
    const comments = await this.services.ado.getComments(project, workItemId);
    this.postMessage({ type: 'taskReplies', workItemId, comments });
    // Refresh the active work item's thread so the next system prompt / agent
    // prompt picks up the clarification Q&A that just arrived.
    if (this.activeWorkItem?.id === workItemId) {
      this.activeWorkItem.comments = comments.map(c => ({ author: c.createdBy.displayName, text: c.text, date: c.createdDate }));
      // The thread changed — refresh the cached work item context too. The
      // newest comment's date serves as the fingerprint (ADO's ChangedDate
      // moved with the reply, but we don't refetch the detail here).
      this.cacheActiveWorkItem(comments[0]?.createdDate);
    }
  }

  /** Task 28 (M16): warn before starting an underspecified task (no desc AND no AC). */
  private async ensureTaskSpecified(workItemId: number): Promise<boolean> {
    const settings = getSettings();
    if (!settings.adoWarnOnSparseTask) return true;
    const detail = await this.services.ado.getWorkItemDetail(this.activeProject(), workItemId).catch(() => undefined); // H-4
    const hasDesc = !!detail?.fields['System.Description']?.trim();
    const hasAc = !!detail?.fields['Microsoft.VSTS.Common.AcceptanceCriteria']?.trim();
    if (hasDesc || hasAc) return true;
    const choice = await this.requestConfirmation(
      'Underspecified Task',
      'This task has no description or acceptance criteria. What would you like to do?',
      [
        { label: 'Review Detail', value: 'review' },
        { label: 'Request Clarification', value: 'clarify' },
        { label: 'Start Anyway', value: 'start' },
        { label: 'Cancel', value: 'cancel', isDangerous: true },
      ]
    );
    if (choice === 'review') { await this.reviewTaskDetail(workItemId); return false; }
    if (choice === 'clarify') {
      const q = await vscode.window.showInputBox({ prompt: 'What do you need clarified?', ignoreFocusOut: true });
      if (q) await this.requestClarification(workItemId, q);
      return false;
    }
    return choice === 'start'; // Cancel/null → false
  }

  // ── Task 13: LLM wiring ────────────────────────────────────────────
  private llmAbort?: AbortController;
  // Steering buffer (chat.inputWhileBusy = 'steer'): user text typed while a
  // turn is in flight. Drained by the active agentic loop at the top of each
  // iteration and injected as a `user` turn — the run is NOT aborted.
  private pendingSteer: string[] = [];
  // `conversation` is extended in Task 26 (multi-turn); declared here for Task 24.
  private conversation: LlmMessage[] = [];
  // Per-session conversation buffers. A chat turn is bound to the session that
  // was active when it started and reads/writes ONLY that session's buffer, so
  // switching chats mid-turn can never bleed another session's messages into
  // the visible thread or into the wrong persisted session. `conversation`
  // mirrors the ACTIVE session's buffer (same array identity as its map entry).
  private readonly conversationBySession = new Map<string, LlmMessage[]>();
  // Session + abort controller of the single in-flight LLM turn (one turn runs
  // at a time extension-wide). Session switches stop the running turn cleanly
  // IN ITS OWN session; these fields identify whose turn it is for that stop.
  private runningTurnSession?: string;
  private runningTurnAbort?: AbortController;
  // Interrupt-on-message: the AbortController handed to the tool currently in
  // flight. A steer/user message typed mid-turn aborts it so a long-running
  // tool (e.g. run_terminal_command) stops immediately instead of blocking the
  // turn until the iteration boundary. Recreated per tool call by getToolSignal.
  private toolInterrupt?: AbortController;
  /**
   * 0.6.7: Thinking/Tools records that arrived before their answer was written
   * to the session message list, keyed `${sessionId}\n${answerText}`. Typically
   * empty — recordTurnTrace attaches directly when the answer is already
   * persisted — and drained on the next persistConversation pass. In-memory
   * only: a record that never lands is simply not restored.
   */
  private pendingTurnTraces = new Map<string, StoredTurnTrace>();

  /**
   * Return the in-memory conversation buffer for a session, seeding it from
   * the persisted session record the first time the session is touched this
   * activation. Every load/save/turn flow goes through the map so writes
   * always land on the array the session owns.
   */
  private sessionConversationFor(sessionId: string): LlmMessage[] {
    const cached = this.conversationBySession.get(sessionId);
    if (cached && cached.length > 0) return cached;
    const session = this.getSessions().find(s => s.id === sessionId);
    if (session && session.messages.length > 0) {
      // The cache is either absent or an untouched empty seed (fresh session) —
      // while storage carries history (written by an earlier flow/activation),
      // the persisted copy is authoritative: load it.
      const seeded = session.messages.map(m => ({ role: m.role as LlmMessage['role'], content: m.content }));
      this.conversationBySession.set(sessionId, seeded);
      return seeded;
    }
    if (!cached) {
      const empty: LlmMessage[] = [];
      this.conversationBySession.set(sessionId, empty);
      return empty;
    }
    return cached;
  }

  /** Replace a session's buffer (post-condense/truncate) and keep the active
   *  mirror pointer in sync when that session is on screen. */
  private replaceSessionConversation(sessionId: string, conversation: LlmMessage[]): void {
    this.conversationBySession.set(sessionId, conversation);
    if (sessionId === this.getActiveSessionId()) this.conversation = conversation;
  }

  /** Task 2: persist conversation to the active session in workspaceState. */
  private async persistConversation(sessionId?: string, conversation?: LlmMessage[]): Promise<void> {
    const targetId = sessionId ?? this.getActiveSessionId();
    if (!targetId) return;
    // Snapshot the transcript NOW (the caller may keep mutating the live buffer
    // while this write is queued) and chain it behind any write in flight.
    const target = conversation ?? this.conversation;
    const previous = this.persistQueue.get(targetId) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(() => this.writeConversation(targetId, target));
    this.persistQueue.set(targetId, write);
    try {
      await write;
    } finally {
      if (this.persistQueue.get(targetId) === write) this.persistQueue.delete(targetId);
    }
  }

  /** Write a session's transcript (ordering/serialisation: persistConversation). */
  private async writeConversation(targetId: string, target: LlmMessage[]): Promise<void> {
    const sessions = this.getSessions();
    const applied = this.applyConversation(targetId, target, sessions);
    if (!applied) return;
    // Prune old sessions beyond the configured limit
    const maxSessions = vscode.workspace.getConfiguration('adoCode').get<number>('sessions.maxPerProject', 20);
    if (sessions.length > maxSessions) {
      // Sort oldest-first, keep the most recent `maxSessions` (always keep the
      // session being written AND the active session)
      const sorted = [...sessions].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      const toKeep = new Set(sorted.slice(-maxSessions).map(s => s.id));
      toKeep.add(targetId);
      const activeId = this.getActiveSessionId();
      if (activeId) toKeep.add(activeId);
      const pruned = sessions.filter(s => toKeep.has(s.id));
      await this.saveSessions(pruned);
    } else {
      await this.saveSessions(sessions);
    }
    // A freshly auto-assigned name must reach the UI the moment the turn's
    // record lands — push the list rather than waiting for a session switch.
    if (applied.renamed) this.sendSessionList();
  }

  /**
   * Fold an in-memory transcript into its session record.
   *
   * Synchronous on purpose: the deactivate flush (flushPendingWrites) has to get
   * the transcript into the durable mirror before the process can be torn down, so
   * this cannot wait on a promise. Returns undefined when the session is gone,
   * otherwise whether the session was auto-named (the caller refreshes the list).
   */
  private applyConversation(targetId: string, target: LlmMessage[], sessions: Session[]): { renamed: boolean } | undefined {
    const session = sessions.find(s => s.id === targetId);
    if (!session) return undefined;
    // 0.6.7: a turn's Thinking/Tools record (recordTurnTrace) lives OUTSIDE the
    // LLM message path — the provider never stores it on LlmMessage. Carry the
    // already-stored traces over, matched by assistant content, so rewriting
    // the message list never drops them.
    const priorTraces = new Map<string, StoredTurnTrace>();
    for (const m of session.messages) {
      if (m.role === 'assistant' && m.trace) priorTraces.set(m.content, m.trace);
    }
    const persistedMessages = trimConversationToPairs(target, ChatViewProvider.MAX_PERSISTED_PAIRS);
    // Never let a stale or empty live buffer erase a transcript that is already
    // stored: at startup the mirror restore, the first webview paint and the
    // queued Memento writes overlap, and an empty persist here used to wipe the
    // conversation seconds after it had been rendered.
    if (persistedMessages.length === 0 && session.messages.length > 0 && !this.allowEmptyPersist) {
      console.warn(`[ado-code] chat: skipped empty persist for ${session.id} (kept ${session.messages.length} messages)`);
      return undefined;
    }
    session.messages = persistedMessages
      .map(m => {
        const content = typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('') || '(image attached)';
        let trace = m.role === 'assistant' ? priorTraces.get(content) : undefined;
        // A record that arrived before its answer was written to the session.
        if (!trace && m.role === 'assistant') {
          const pendingKey = `${targetId}\n${content}`;
          const pending = this.pendingTurnTraces.get(pendingKey);
          if (pending) {
            trace = pending;
            this.pendingTurnTraces.delete(pendingKey);
          }
        }
        return { role: m.role, content, ...(trace ? { trace } : {}) };
      });
    // Auto-name from the first user message as soon as the topic is known. The
    // webview is notified by the caller so the header/dropdown update immediately —
    // instead of leaving "New Session" until the user switches away and back.
    const nameBefore = session.name;
    if (session.name === 'New Session') {
      const firstUser = session.messages.find(m => m.role === 'user');
      if (firstUser) {
        session.name = firstUser.content.slice(0, 60) + (firstUser.content.length > 60 ? '…' : '');
      }
    }
    return { renamed: session.name !== nameBefore };
  }

  /**
   * Last-chance flush of everything this provider holds in memory.
   *
   * `deactivate()` is the only notification we get before the extension host goes
   * away, and an in-flight turn lives only in memory (its messages are pushed onto
   * the session buffer long before the model round returns). So: mirror the live
   * transcripts SYNCHRONOUSLY first — a shutdown can cut the returned promise short,
   * and the fsync'd mirror is the copy that survives the lid closing — then await
   * the queued workspaceState writes, which is best effort by nature.
   */
  async flushPendingWrites(): Promise<void> {
    this.mirrorLiveConversations();
    // One drained write can chain another (checkpoint -> final answer), so drain
    // until the per-session chain is empty instead of awaiting a single batch.
    for (let pass = 0; pass < 3 && this.persistQueue.size > 0; pass++) {
      await Promise.all([...this.persistQueue.values()].map(p => p.catch(() => undefined)));
    }
    // A drained write persisted ITS snapshot; take one more with whatever the live
    // buffers hold now, so the mirror never trails the in-memory truth.
    this.mirrorLiveConversations();
  }

  /**
   * Push every live transcript into its session record and mirror the result.
   * Synchronous by design (see flushPendingWrites).
   */
  private mirrorLiveConversations(): void {
    const sessions = this.getSessions();
    if (sessions.length === 0) return;
    for (const [id, buffer] of this.conversationBySession) {
      if (buffer.length === 0) continue;
      const session = sessions.find(s => s.id === id);
      // Storage holding MORE messages means this buffer is a stale seed — never
      // shorten a transcript on the way out.
      if (!session || buffer.length < session.messages.length) continue;
      this.applyConversation(id, buffer, sessions);
    }
    this.sessionMirror.write(sessions, this.getActiveSessionId());
  }

  /**
   * Synchronous, best-effort durable flush: fold every live conversation buffer
   * into its session record and fsync it to the mirror. Deliberately skips the
   * `workspaceState` write and the queued-write drain, because an exit handler
   * cannot await them.
   */
  public flushSync(): void {
    try {
      this.mirrorLiveConversations();
    } catch (err) {
      logger.warn(`Session flush on process exit failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Register the pre-shutdown flush hooks. `deactivate()` only covers an orderly
   * quit: a forced teardown (crash, killed window, lid closed on a suspended
   * machine) never unwinds the host, so the deactivate flush can be skipped
   * outright. Two extra signals are wired up:
   *
   *  - `window.onDidChangeWindowState` — stable API, and the hook that actually
   *    fires today. A closing lid blurs the window first, and that blur is the
   *    last event we are guaranteed to observe before the machine goes down
   *    without a graceful shutdown.
   *  - `process.on('exit')` — the extension host's own final teardown. Exit
   *    handlers run synchronously and may only run synchronously, which is exactly
   *    what `flushSync()` provides; it still covers the case where `deactivate()`
   *    threw before flushing or was skipped by the host.
   *
   * Every hook funnels into the same synchronous mirror write, so the transcript
   * reaches disk even when the returned promise is never awaited.
   */
  public registerSaveStateFlush(): vscode.Disposable[] {
    const disposables: vscode.Disposable[] = [];
    // Never let an unexpected shape abort activation: keep only real disposables.
    const keep = (sub: vscode.Disposable | undefined): void => {
      if (sub && typeof (sub as { dispose?: unknown }).dispose === 'function') disposables.push(sub);
    };

    const window = vscode.window as unknown as {
      onDidChangeWindowState?: (listener: (e: { focused?: boolean }) => unknown) => vscode.Disposable;
    };
    if (typeof window.onDidChangeWindowState === 'function') {
      keep(window.onDidChangeWindowState(e => {
        if (e && e.focused === false) this.flushForSaveState('windowBlur');
      }));
    }

    // Last link in the chain: the host's own exit. Synchronous by construction,
    // so the mirror write is all we can do here — and all that is needed.
    const onExit = (): void => this.flushSync();
    process.on('exit', onExit);
    disposables.push({ dispose: () => process.off('exit', onExit) });
    return disposables;
  }

  /** Fire-and-forget flush for a hook that cannot await us, and may outlive us. */
  private flushForSaveState(trigger: string): void {
    void this.flushPendingWrites().catch(err => {
      logger.warn(`Session flush on ${trigger} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * 0.6.7: store a finished turn's Thinking/Tools record against the session's
   * last assistant message. The webview renders the chronological interleaving
   * (the host only sees flat tool/progress events), so it hands the record back
   * once the turn completes. Entries are capped on entry; a trace with nothing
   * left after capping is dropped rather than written empty.
   */
  private async recordTurnTrace(entries: TraceEntry[], content: string): Promise<void> {
    const sessionId = this.getActiveSessionId();
    if (!sessionId) return;
    const stored = capTurnTrace(entries ?? []);
    if (!stored || stored.entries.length === 0) return;
    const sessions = this.getSessions();
    const session = sessions.find(s => s.id === sessionId);
    if (!session) return;
    // Match by the turn's final answer text: the record is keyed to the answer
    // it produced, so it survives re-persisting/re-trimming the message list
    // (and the condenser). A not-yet-written answer is remembered and attached
    // by persistConversation on its next pass — which is also what this call
    // triggers, since the record arriving is the moment the turn's session
    // record is final.
    const target = content
      ? [...session.messages].reverse().find(m => m.role === 'assistant' && m.content === content)
      : undefined;
    if (target) {
      target.trace = stored;
    } else if (content) {
      // Bound the pending map: an answer the host rewrote (e.g. the forced
      // empty-response notice) never matches, and must not grow unbounded.
      if (this.pendingTurnTraces.size >= 50) {
        const oldest = this.pendingTurnTraces.keys().next().value;
        if (oldest !== undefined) this.pendingTurnTraces.delete(oldest);
      }
      this.pendingTurnTraces.set(`${sessionId}\n${content}`, stored);
    }
    // Persist the answer + record. NEVER persist an EMPTY conversation here:
    // persistConversation rewrites the session message list from what it is
    // given, so an empty buffer would erase the session's history (it can be
    // empty when the turn's messages normally arrive as an LlmMessage push).
    const conversation = this.sessionConversationFor(sessionId);
    if (conversation.length > 0) await this.persistConversation(sessionId, conversation);
  }

  /**
   * Task 2: load a session's messages into the conversation and post to webview.
   */
  private async loadSession(sessionId: string): Promise<void> {
    const sessions = this.getSessions();
    const session = sessions.find(s => s.id === sessionId);
    if (!session) return;
    this.conversation = this.sessionConversationFor(sessionId);
    this.resetConversationCaches();
    await this.setActiveSessionId(sessionId);
    // The To-do view follows the session on screen.
    this.syncTodoSession();
    this.postMessage({ type: 'historyRestored', messages: withStoredTraces(this.conversation, session.messages) });
    // Anything a running turn owes THIS session (a decision card, a failure)
    // follows the history — the user is back where the turn lives.
    this.replayPendingTurnFrames(sessionId);
  }

  /** Backward-compatible wrapper for extension.ts / tests that pass raw history. */
  public restoreConversation(history: LlmMessage[]): void {
    this.conversation = trimConversationToPairs(history, ChatViewProvider.MAX_PERSISTED_PAIRS);
    // Keep the per-session map coherent with the active session after a direct
    // restore (tests / external callers) so isolation still holds afterwards.
    const activeId = this.getActiveSessionId();
    if (activeId) this.conversationBySession.set(activeId, this.conversation);
    this.resetConversationCaches();
    this.postMessage({ type: 'historyRestored', messages: this.conversation });
  }

  /** Task 2: create a new empty session, set it active, and clear the conversation. */
  public async createNewSession(): Promise<void> {
    const session: Session = {
      id: this.newSessionId(),
      name: 'New Session',
      createdAt: new Date().toISOString(),
      messages: [],
      project: this.activeProject() || undefined,
    };
    const sessions = this.getSessions();
    sessions.push(session);
    await this.saveSessions(sessions);
    await this.setActiveSessionId(session.id);
    // Seed the per-session buffer for the fresh chat. The previous session's
    // buffer stays alive in the map, so a turn still running there keeps
    // streaming into IT (background run) and never writes into this new
    // session's thread.
    this.conversation = this.sessionConversationFor(session.id);
    this.resetConversationCaches();
    // A new session is a fresh chat — "Allow for Session" approvals from the
    // previous session must not leak into it.
    clearSessionAutoApprovals();
    this.postMessage({ type: 'historyRestored', messages: [] });
    this.sendSessionList();
    // A brand-new session starts with an empty to-do list.
    this.syncTodoSession();
  }

  /**
   * Session-tracking fix: ensure an active session exists before a chat turn
   * is persisted. Previously a fresh user who never clicked "New Session"
   * chatted into the void — persistConversation bailed on the missing active
   * id and the history dropdown stayed "No sessions yet". Named from the
   * first message; preserves any in-memory conversation.
   */
  private async ensureSession(firstMessage: string): Promise<void> {
    if (this.getActiveSessionId()) return;
    const sessions = this.getSessions();
    const session: Session = {
      id: this.newSessionId(),
      name: (firstMessage || 'New Session').slice(0, 60),
      createdAt: new Date().toISOString(),
      messages: [],
      project: this.activeProject() || undefined,
    };
    sessions.push(session);
    await this.saveSessions(sessions);
    await this.setActiveSessionId(session.id);
    this.conversationBySession.set(session.id, this.conversation);
    this.sendSessionList();
    this.syncTodoSession();
  }

  /** Task 2: post the full session list + active ID to the webview. */
  public sendSessionList(): void {
    const sessions = this.getSessions();
    const activeId = this.getActiveSessionId();
    // `running` drives the session-list running badge: which session still owns
    // the in-flight turn and whether it is a background run.
    this.postMessage({
      type: 'sessionList',
      sessions,
      activeId,
      running: sessionRunInfo(this.runningTurnSession, activeId),
    });
  }

  /**
   * Light push so the session list can show/hide its running badge the moment a
   * turn starts or finishes — without re-sending the whole list (and every
   * session's messages) just to flip one flag.
   */
  private postSessionRunState(): void {
    this.postMessage({
      type: 'sessionRunState',
      running: sessionRunInfo(this.runningTurnSession, this.getActiveSessionId()),
    });
  }

  // ── 0.6.5: one work item per session ──────────────────────────────
  // Sessions are chat histories; when a user processes SEVERAL ADO work
  // items in a single session their context (system-prompt work-item block,
  // clarification Q&A, tool chatter) mixes and the model drifts. Each session
  // therefore records the work item ids bound to it (persisted on the Session
  // record), the UI shows them as chips, and binding a DIFFERENT item into a
  // session that already has history offers to start a fresh session.

  /** Work item ids recorded on a session (empty when none bound yet). */
  private sessionWorkItemIds(sessionId: string): number[] {
    const session = this.getSessions().find(s => s.id === sessionId);
    return session?.workItemIds ?? [];
  }

  /** Persist a work item binding on a session and refresh the history list. */
  private async recordSessionWorkItem(sessionId: string, workItemId: number, title: string): Promise<void> {
    if (!sessionId) return;
    const sessions = this.getSessions();
    const session = sessions.find(s => s.id === sessionId);
    if (!session) return;
    if (!session.workItemIds) session.workItemIds = [];
    if (!session.workItemTitles) session.workItemTitles = {};
    if (!session.workItemIds.includes(workItemId)) {
      session.workItemIds.push(workItemId);
      session.workItemTitles[String(workItemId)] = title;
      await this.saveSessions(sessions);
      this.sendSessionList();
    }
  }

  /**
   * Guard: the active session is about to process a work item. When the
   * session ALREADY processed a DIFFERENT work item (and has chat history),
   * alert the user that one session should focus on ONE work item and offer
   * to continue in a fresh session (recommended). Returns true when the
   * caller should proceed — i.e. the item may be bound to the session:
   *  - same item again, first item, or a session without history → true;
   *  - user picked "Start a New Session" → a fresh session is created+bound → true;
   *  - user picked "Stay in This Session" → bound here → true;
   *  - user cancelled → false (caller aborts the action).
   */
  private async bindWorkItemToSession(workItemId: number, title: string): Promise<boolean> {
    const sessionId = this.getActiveSessionId();
    if (!sessionId) return true; // no session yet — nothing to warn about
    const sessions = this.getSessions();
    const session = sessions.find(s => s.id === sessionId);
    const prior = this.sessionWorkItemIds(sessionId);
    if (prior.length === 0 || prior.includes(workItemId)) {
      await this.recordSessionWorkItem(sessionId, workItemId, title);
      return true;
    }
    // The session has already processed a DIFFERENT work item. Only alert
    // when it also holds chat history — a freshly-opened empty session must
    // not nag before its first real use.
    if (!session || session.messages.length === 0) {
      await this.recordSessionWorkItem(sessionId, workItemId, title);
      return true;
    }
    const priorList = prior.map(id => `#${id}`).join(', ');
    const choice = await this.requestConfirmation(
      'Multiple Work Items in One Session',
      `This session has already been used for ${prior.length} other work item${prior.length === 1 ? '' : 's'} (${priorList}). `
        + 'Mixing several work items into one chat blends their context and confuses the AI. '
        + 'ADO Code works best with a SEPARATE SESSION PER WORK ITEM.',
      [
        { label: '🗂 Start a New Session (recommended)', value: 'new-session' },
        { label: 'Stay in This Session', value: 'stay' },
        { label: 'Cancel', value: 'cancel', isDangerous: true },
      ]
    );
    if (choice === 'new-session') {
      await this.createNewSession();
      const fresh = this.getActiveSessionId();
      if (fresh) await this.recordSessionWorkItem(fresh, workItemId, title);
      return true;
    }
    if (choice === 'stay') {
      await this.recordSessionWorkItem(sessionId, workItemId, title);
      return true;
    }
    return false; // cancelled — the caller must not process the item here
  }

  /**
   * Refresh the context manager's fixed per-request overhead (system prompt +
   * tool schemas) so truncation/status reflect true token cost. Called before
   * any budget decision; tool set is mode-filtered, so recompute per call.
   */
  private syncContextOverhead(): void {
    const toolSchemas = this.executor?.tools ?? [];
    // Serialized tool JSON is roughly proportional to the tokens the provider
    // pays for the tool definitions on every request.
    const toolTokens = countTokens(JSON.stringify(toolSchemas));
    // 0.6.5: size the overhead from the REAL last system prompt (memory,
    // understanding, work-item context …) instead of the flat constant — the
    // fixed estimate undercounted turns with large injected context, so
    // truncation started later than the API window actually allowed.
    const systemTokens = this.systemPromptTokens();
    this.contextManager.setOverheadTokens(systemTokens + toolTokens);
  }

  /** Trim a conversation using ContextManager's priority-based truncation.
   *  Returns the (possibly replaced) array; when the trimmed array is the
   *  active conversation the mirror pointer + per-session map stay in sync. */
  private trimConversation(conv?: LlmMessage[]): LlmMessage[] {
    const target = conv ?? this.conversation;
    // B1: keep the budget in sync with the ACTIVE model's window. setMaxTokens
    // is otherwise only updated when the model picker's /models fetch returns
    // live context data (which many gateways omit) — on a 64k model the
    // hardcoded 128k default would let the conversation overflow the API.
    const model = llmConfigFromSettings(this.executor?.mode).model;
    this.contextManager.setMaxTokens(estimateContextWindow({ apiModelId: model }, this.lastModelInfos));
    // Track current usage (including per-request system prompt + tool schemas)
    this.syncContextOverhead();
    this.contextManager.trackMessages(target);

    let result = target;
    if (this.contextManager.shouldTruncate()) {
      const before = target.length;
      result = this.contextManager.truncateMessages(target);
      const removed = before - result.length;
      if (removed > 0) {
        logger.debug(`Chat: context overflow — removed ${removed} message(s) via priority truncation`);
      }
    }

    if (target === this.conversation) {
      this.conversation = result;
      const activeId = this.getActiveSessionId();
      if (activeId) this.conversationBySession.set(activeId, result);
    }

    // Update the status bar with accurate token counts
    this.updateTokenStatusBar();
    return result;
  }

  /**
   * A3: summarize older messages via LLM when the conversation exceeds the
   * condenser threshold (75% of the context window) — run BEFORE priority
   * truncation so context is preserved (summarized) rather than silently
   * dropped. Fails gracefully: on error the conversation is left uncondensed
   * and trimConversation() (80% hard drop) remains the safety net.
   */
  private async maybeCondenseConversation(conv?: LlmMessage[]): Promise<LlmMessage[]> {
    const target = conv ?? this.conversation;
    if (!this.condenser.shouldCondense(target)) return target;
    logger.debug('Chat: context full — triggering conversation condensation');
    try {
      const client = this.llmClient();
      let summaryText = '';
      const condensed = await this.condenser.condense(target, async (text) => {
        let result = '';
        for await (const chunk of client.streamChat([
          { role: 'system', content: 'Summarize the following conversation concisely. Preserve: file paths changed, key decisions, errors encountered, and current task state. Output only the summary, no preamble.' },
          { role: 'user', content: text },
        ])) {
          result += chunk.content;
        }
        summaryText = result;
        return result;
      });
      logger.debug(`Chat: condensation complete — ${condensed.length} messages remaining`);
      // Distill the condensation into the durable repository-understanding
      // knowledge store, so the learning survives session close and reaches
      // new chat sessions AND delegated agents.
      if (summaryText.trim()) {
        try {
          this.services.understanding?.appendKnowledge(`[Conversation condensation]\n${summaryText.trim()}`);
        } catch {
          // Knowledge capture is best-effort.
        }
      }
      if (target === this.conversation) {
        this.conversation = condensed;
        const activeId = this.getActiveSessionId();
        if (activeId) this.conversationBySession.set(activeId, condensed);
      }
      return condensed;
    } catch (err) {
      logger.debug('Chat: condensation failed, continuing with uncondensed conversation', err);
      return target;
    }
  }

  /**
   * B3: reconcile the conversation when a turn is stopped (Stop button or a
   * newer message replacing it), so the conversation never keeps a dangling
   * unanswered user message:
   * - still the latest turn → append a marker so alternation stays clean
   *   (consecutive user messages get merged on Anthropic and look stale);
   * - superseded by a newer message → drop THIS turn's user message (the new
   *   turn owns the conversation from here on). Object identity keeps the
   *   splice correct even if condensation re-indexed the array.
   */
  private async reconcileStoppedTurn(abort: AbortController, pushedUser: LlmMessage, sessionId: string, conversation: LlmMessage[]): Promise<void> {
    // The conversation this turn wrote to may no longer be the session's live
    // buffer (chat cleared / session deleted while the turn was stopping) —
    // in that case there is nothing to reconcile: the reset already won, and
    // persisting here would resurrect history the user just cleared.
    if (this.conversationBySession.get(sessionId) !== conversation) return;
    if (this.llmAbort === abort) {
      const stopped = '(generation stopped)';
      conversation.push({ role: 'assistant', content: stopped });
      // Only surface the marker in the thread if its session is still the one
      // on screen — a session switch stops the turn but must never draw a
      // "stopped" bubble in another session's chat.
      if (sessionId === this.getActiveSessionId()) {
        this.postMessage({ type: 'assistantMessage', content: stopped, done: true });
      }
    } else {
      const idx = conversation.indexOf(pushedUser);
      if (idx >= 0) conversation.splice(idx, 1);
    }
    await this.persistConversation(sessionId, conversation);
  }

  /** True while the given session owns the (single) in-flight LLM turn — used to
   *  re-arm the spinner when that session is displayed again. */
  private isSessionRunning(sessionId: string): boolean {
    return !!this.runningTurnSession && this.runningTurnSession === sessionId;
  }

  /** Abort the single in-flight LLM turn (if any). Called for EXPLICIT stops
   *  (Stop button, deleting the owning session, a newer message in the same
   *  session) — NOT for switching sessions, which DETACHES the run so it keeps
   *  going in the background. The stopped turn reconciles into ITS OWN session
   *  (marker + persist — see reconcileStoppedTurn); agent runs are separate and
   *  continue unaffected. */
  /**
   * Signal for the tool ABOUT to run. Recreates the controller once a previous
   * signal was consumed by an interrupt, so a later tool in the same turn is not
   * born already-cancelled. Returns undefined when no turn is running.
   */
  private toolSignalForRun(): AbortSignal | undefined {
    if (!this.toolInterrupt || this.toolInterrupt.signal.aborted) {
      this.toolInterrupt = new AbortController();
    }
    return this.toolInterrupt.signal;
  }

  /**
   * Interrupt-on-message: cancel the tool currently in flight (if any) WITHOUT
   * aborting the turn. The tool resolves with an interrupted result, the loop
   * finishes the iteration, and the queued steer message is injected on the
   * next iteration — a user reply is honored promptly instead of waiting for a
   * long-running command to finish.
   */
  private interruptRunningTool(): void {
    this.toolInterrupt?.abort();
  }

  private stopRunningTurn(): void {
    // Interrupt-on-message: also cancel any tool currently in flight so a
    // blocking command stops at once, not just the LLM stream.
    this.toolInterrupt?.abort();
    const abort = this.runningTurnAbort ?? this.llmAbort;
    abort?.abort();
  }

  /** Update the token-usage status bar with accurate token counts. */
  private updateTokenStatusBar(): void {
    if (!this.tokenStatusBar) return;
    try {
      // Instant display from the local heuristic (conversation + system + tools).
      const toolTokens = this.toolSchemaTokens();
      const heuristic = countMessageTokens(this.conversation) + this.systemPromptTokens() + toolTokens;
      this.renderTokenStatus(heuristic);
      // Kick off a throttled provider-native count for accuracy (fire-and-forget).
      // A1: Anthropic's /count_tokens endpoint is free — always on. OpenAI-
      // compatible gateways bill a tiny request per count (the whole prompt),
      // so native counting there is opt-in via adoCode.llm.useNativeTokenCounting.
      const settings = getSettings();
      if (settings.useNativeTokenCounting || settings.llmProvider === 'anthropic') {
        this.maybeNativeTokenCount(heuristic, toolTokens);
      }
    } catch {
      // Token counting is best-effort; don't crash on errors
    }
  }

  /** Serialized size of the current (mode-filtered) tool schemas in tokens. */
  private toolSchemaTokens(): number {
    return countTokens(JSON.stringify(this.executor?.tools ?? []));
  }

  /** Render the token status bar for a given `used` count. */
  private renderTokenStatus(used: number): void {
    if (!this.tokenStatusBar) return;
    const model = llmConfigFromSettings(this.executor?.mode).model;
    const maxTokens = estimateContextWindow({ apiModelId: model }, this.lastModelInfos);
    const remaining = Math.max(0, maxTokens - used);
    const percentage = Math.min(100, Math.round((used / maxTokens) * 100));
    this.tokenStatusBar.text = `$(pulse) Tokens: ${used.toLocaleString()}/${maxTokens.toLocaleString()}`;
    this.tokenStatusBar.tooltip = `Token usage: ${used.toLocaleString()} used, ${remaining.toLocaleString()} remaining (${percentage}%)`;
  }

  /**
   * Fire a (throttled) provider-native token count and re-render the status
   * bar when it resolves. The native count includes the system prompt, so the
   * tool-schema overhead is added on top. Degrades silently to the heuristic
   * when the provider reports none.
   */
  private maybeNativeTokenCount(heuristic: number, toolTokens: number): void {
    const now = Date.now();
    if (now - this.nativeTokenCount.at < ChatViewProvider.NATIVE_COUNT_INTERVAL_MS) return;
    this.nativeTokenCount.at = now; // coarse in-flight throttle
    // Count the conversation WITH the per-turn system prompt — providers bill
    // it on every request, so leaving it out undercounts the status bar.
    const counted: LlmMessage[] = this.lastSystemPrompt
      ? [{ role: 'system', content: this.lastSystemPrompt }, ...this.conversation]
      : this.conversation;
    const tools = this.executor?.tools;
    void this.llmClient().countTokens(counted, tools).then((native) => {
      if (typeof native !== 'number' || native < 0) return; // provider has no native counting
      this.nativeTokenCount.tokens = native;
      const totalUsed = tools && tools.length > 0 ? native : native + toolTokens;
      if (this.tokenStatusBar) this.renderTokenStatus(totalUsed);
      logger.debug(`native token count: ${native.toLocaleString()} (heuristic ~${heuristic.toLocaleString()})`);
    }).catch(() => {
      // Ignore — status bar keeps the heuristic value.
    });
  }

  /** Token cost of the per-turn system prompt: the ACTUAL last prompt when one
   *  has been built (memory/understanding/work-item context included), else the
   *  conservative flat estimate used before the first turn. */
  private systemPromptTokens(): number {
    return this.lastSystemPrompt ? countTokens(this.lastSystemPrompt) : SYSTEM_PROMPT_OVERHEAD_TOKENS;
  }

  /** Current fixed per-request overhead (system prompt + tool schemas). */
  private contextOverhead(): number {
    const toolTokens = countTokens(JSON.stringify(this.executor?.tools ?? []));
    return this.systemPromptTokens() + toolTokens;
  }

  /** Fresh client from current settings (avoids stale config after changes). */
  private llmClient(): LlmClient {
    return new LlmClient(llmConfigFromSettings(this.executor?.mode));
  }

  /**
   * Roadmap #8: run the nested read-only search subagent (explore_codebase).
   *
   * A separate, narrowed executor on purpose: the child gets only read tools,
   * cannot consume the parent's session-approval cache, and a runaway search
   * cannot change the parent's mode. The abort signal is the turn's, so pressing
   * Stop kills the child too.
   */
  private async runSearchSubagent(task: string, signal?: AbortSignal): Promise<string> {
    const child = createToolExecutor(this.services, this._context, {
      allowedTools: SUBAGENT_TOOL_ALLOWLIST,
    });
    const result = await runSubagent(this.llmClient(), child, task, { signal });
    logger.debug(
      `Subagent: ${result.iterations} iteration(s), ${result.signals.toolCalls} tool call(s), timedOut=${result.timedOut}`
    );
    return result.report;
  }

  /**
   * Drain any buffered steer messages (chat.inputWhileBusy = 'steer') into the
   * turn conversation and return them for injection into the next agentic
   * iteration. Called by the loop at the top of each iteration.
   */
  private takePendingSteer(turnConversation: LlmMessage[]): string[] {
    if (this.pendingSteer.length === 0) return [];
    const drained = this.pendingSteer;
    this.pendingSteer = [];
    for (const text of drained) {
      turnConversation.push({ role: 'user', content: text });
    }
    return drained;
  }

  private async handleUserMessage(
    content: string,
    images?: ImageAttachment[],
    /** 'remote' = typed on the phone: no desktop modal may block the request. */
    origin: 'local' | 'remote' = 'local',
  ): Promise<{ ok: boolean; error?: string }> {
    this.transcriptMirror.noteUser(content);
    // Task 14: slash-command parsing BEFORE sending to the LLM.
    // Delegates to executeSlashCommand() which handles all commands.
    const parsed = parseSlashCommand(content);
    if (parsed) {
      await this.executeSlashCommand(parsed.command.name, parsed.args);
      // Clear the loading spinner — slash commands are not LLM calls, so the
      // "Thinking…" state set by the webview on send must be resolved here.
      this.postMessage({ type: 'loading', loading: false });
      return { ok: true }; // do not send slash command to the LLM
    }

    // Task 16: inject active file + selection context into the user message.
    // A2: only when the editor context CHANGED since the last turn — the
    // model already saw the previous context in history, so re-sending it
    // verbatim just burns tokens.
    const contextBlock = this.buildEditorContextCached();

    // ── A background run must not be silently aborted ─────────────────────
    // Only ONE LLM turn runs at a time (a single abort slot drives the loop),
    // so sending here while a DIFFERENT session is still generating would kill
    // that run via runChatTurn's pre-abort. Warn first — the user decides.
    const foreignTurn = foreignRunningTurn(this.runningTurnSession, this.getActiveSessionId());
    if (foreignTurn) {
      const otherName = this.getSessions().find(s => s.id === foreignTurn)?.name;
      if (origin === 'remote') {
        // A phone cannot see or answer a desktop modal. Refuse with a reason
        // the console can show instead of parking the POST behind a dialog
        // nobody is looking at.
        return {
          ok: false,
          error: remoteRefusalNotice(otherName),
        };
      }
      const decision = await this.requestConfirmation(
        'Response still running',
        `${runningElsewhereNotice(otherName)} Sending a message here would stop that run.`,
        [
          { label: '⏹️ Stop it and send here', value: 'stop', isDangerous: true },
          { label: '▶️ Keep it running (cancel)', value: 'cancel' },
        ]
      );
      if (decision !== 'stop') {
        // Roll the visible thread back: the webview added the user bubble
        // optimistically and no turn was started for it.
        const activeId = this.getActiveSessionId();
        if (activeId) await this.loadSession(activeId);
        this.postMessage({ type: 'loading', loading: false });
        return { ok: false };
      }
      // Explicit stop: the foreign turn reconciles + persists into its own
      // session (reconcileStoppedTurn), then this one starts.
      this.stopRunningTurn();
    }

    if (origin === 'remote') {
      // ONE thread, two screens: a turn typed on the phone has to show up in
      // the desktop webview too. The webview adds its own bubble when IT is the
      // sender, so a remote turn needs an explicit frame — without it the
      // desktop showed the answer with no question above it.
      this.postMessage({
        type: 'remoteUserMessage',
        content,
        sessionId: this.getActiveSessionId() ?? null,
      });
    }

    // Build LLM content: string or ContentBlockParam[] if images present
    let llmContent: string | ContentBlockParam[];
    if (images && images.length > 0) {
      const blocks: ContentBlockParam[] = [];
      // Text block (with editor context prepended if available)
      const textContent = contextBlock
        ? `${contextBlock}\n\n[User message:]\n${content}`
        : content;
      if (textContent.trim()) {
        blocks.push({ type: 'text', text: textContent });
      }
      // Image blocks
      for (const img of images) {
        const match = img.dataUrl.match(/^data:(image\/\w+);base64,(.+)$/);
        if (match) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: match[1],
              data: match[2],
            },
          });
        }
      }
      llmContent = blocks;
    } else {
      llmContent = contextBlock
        ? `${contextBlock}\n\n[User message:]\n${content}`
        : content;
    }
    // 0.6.5: everything after context assembly lives in runChatTurn so
    // host-initiated turns (AI "Review Task Detail") share the exact same
    // session/system-prompt/agentic-loop pipeline as user sends.
    await this.runChatTurn(llmContent);
    return { ok: true };
  }

  /**
   * Run one chat turn from a prepared user message. Shared by normal user
   * sends (handleUserMessage — which adds slash-command parsing and editor
   * context before delegating) and host-initiated turns such as the AI
   * "Review Task Detail" flow. Handles: session binding/isolation, context
   * condensation + priority truncation, mode-aware system prompt (memory,
   * understanding, active work item), the agentic tool loop with live
   * progress, conclusion guarantees, and persistence into the session.
   */
  private async runChatTurn(llmContent: string | ContentBlockParam[]): Promise<void> {
    // Cancel any in-flight stream before starting a new one
    this.llmAbort?.abort();
    // Interrupt-on-message: supersede any tool still in flight from the
    // turn just cancelled — a fresh controller is created below.
    this.toolInterrupt?.abort();
    const abort = new AbortController();
    this.llmAbort = abort;
    // Fresh turn → drop any steer text left over from a previous turn.
    this.pendingSteer = [];

    // ── Task 24: mode-aware dispatch (Q8) ────────────────────────────
    // All three modes run the agentic loop; the EXECUTOR's mode gates what
    // the agent may do: inline → mutating tools require user consent,
    // plan → read-only (no state changes), act → auto-approve.
    const mode = getSettings().mode;
    // Sync the executor with the persisted setting on EVERY turn — a stale
    // executor (e.g. mode changed via the Settings UI, which bypasses
    // cycleMode) would silently auto-approve or block tools against the
    // user's chosen mode.
    this.executor?.setMode(mode);
    // New turn → reset per-turn executor state (consent-denied flag), so the
    // user gets fresh consent prompts this turn.
    this.executor?.beginTurn();
    if (!this.executor) {
      this.postMessage({ type: 'error', message: 'Tool executor not wired — run the extension from a fresh activation.' });
      return;
    }
    // Iteration budget: caps the agentic tool loop's model round-trips
    // for this turn (one iteration may run a batch of parallel tool calls).
    const maxIterations = getSettings().actMaxIterations;
    // A session created by this turn is named from the message text (image-only
    // sends fall back to a generic seed).
    const sessionSeed = typeof llmContent === 'string' ? llmContent : messageText(llmContent);
    await this.ensureSession(sessionSeed);
    // ── Session isolation: bind this turn to the session that owns it ──
    // The turn reads/writes ONLY that session's buffer (never the buffer of a
    // session the user switches to mid-turn) and only posts streamed progress
    // while that session is on screen. Switching chats stops the turn cleanly
    // IN ITS OWN session instead of corrupting another session's thread.
    const turnSessionId = this.getActiveSessionId();
    if (!turnSessionId) {
      this.postMessage({ type: 'error', message: 'No active chat session — create a new one and try again.' });
      return;
    }
    this.conversation = this.sessionConversationFor(turnSessionId);
    this.runningTurnSession = turnSessionId;
    this.turnStartedAt = Date.now();
    this.runningTurnAbort = abort;
    // Fresh per-turn interrupt controller for the in-flight tool.
    this.toolInterrupt = new AbortController();
    // Flag the owning session as running in the list straight away.
    this.postSessionRunState();
    // …and tell any console watching from a phone that the machine is working
    // (a turn is not an AgentRun, so no agentStatus frame would ever say so).
    this.broadcastTurnStatus();
    // Turn-owned posts: reach the webview only while THIS turn's session is
    // the one displayed — late chunks from a stopped turn (session switch /
    // new message) can never land in another session's thread.
    const turnPost = (m: any): void => {
      if (this.getActiveSessionId() === turnSessionId) this.postMessage(m);
    };

    let turnConversation = this.conversation;
    const pushedUser: LlmMessage = { role: 'user', content: llmContent };
    turnConversation.push(pushedUser);
    // Persist the user's message IMMEDIATELY — before condensation, before the
    // first model call. Everything after this point can take minutes (condense
    // summary, model round, tool loop); a shutdown in that window must not erase
    // what the user just sent.
    await this.persistConversation(turnSessionId, turnConversation);
    // A3: condense FIRST (LLM summary preserves context), then hard-truncate
    // only if still over budget. The old order dropped messages the summarizer
    // would have kept, then spent a paid call summarizing what was left.
    turnConversation = await this.maybeCondenseConversation(turnConversation);
    this.replaceSessionConversation(turnSessionId, turnConversation);
    turnConversation = this.trimConversation(turnConversation);
    this.replaceSessionConversation(turnSessionId, turnConversation);
    // The trimmed/condensed transcript replaces the raw one saved above, so the
    // durable copy always matches what the model is about to be sent.
    await this.persistConversation(turnSessionId, turnConversation);

    // Build system prompt — mode-aware with tool filtering, environment context,
    // and memory injection.
    const { getModeBySlug } = await import('../llm/modes');
    const currentMode = getModeBySlug(mode) ?? (await import('../llm/modes')).getDefaultMode();
    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();

    // Repository understanding: refresh cheap (fingerprint check) so a branch
    // switch or AGENTS.md edit lands in the NEXT turn, then inject the cached
    // block. The LLM summary (if configured) regenerates async — never blocks.
    try {
      await this.services.understanding?.ensureFresh();
    } catch {
      // Understanding refresh is best-effort — never block a chat turn.
    }
    const understandingPrompt = this.services.understanding?.toPromptString() ?? '';

    logger.debug(`Chat: building system prompt with ${this.services.memory.getAll().length} user memories, ${this.services.workspaceMemory.list().length} workspace memories`);
    // Cap the memory injection: user memory first, workspace memory gets what is left.
    const memoryBudget = readMemoryBudget();
    const userMemoryPrompt = this.services.memory.toPromptString(memoryBudget);
    const workspaceMemoryPrompt = this.services.workspaceMemory.toPromptString(
      remainingMemoryBudget(memoryBudget, userMemoryPrompt.length)
    );
    const systemPromptContent = generateSystemPrompt({
      mode: currentMode,
      workspacePath,
      os: process.platform,
      memoryPrompt: userMemoryPrompt,
      workspaceMemoryPrompt,
      understanding: understandingPrompt,
      suggestDelegation: getSettings().chatSuggestDelegation,
      // The session's live to-do list — keeps the model's own plan visible
      // across iterations and condensation.
      todos: this.services.todos.toPromptString(turnSessionId),
      customInstructions: this.activeWorkItem
        ? [
            `Current work item: #${this.activeWorkItem.id} - ${this.activeWorkItem.title}`,
            `Description: ${this.activeWorkItem.description || 'N/A'}`,
            `Acceptance Criteria: ${this.activeWorkItem.acceptanceCriteria || 'N/A'}`,
            `Tags: ${this.activeWorkItem.tags || 'N/A'}`,
            ...formatDiscussionThread(this.activeWorkItem.comments, { workItemId: this.activeWorkItem.id }),
          ].join('\n')
        : undefined,
    });
    this.lastSystemPrompt = systemPromptContent;
    const messages: LlmMessage[] = [
      { role: 'system', content: systemPromptContent },
      ...turnConversation,
    ];
    // Working indicator: the turn is in flight (host-side — survives the
    // chat view being hidden). Cleared in the finally below on completion,
    // abort (stop/clear/new message), or failure.
    this.setWorking(true);
    try {
      // Snapshot chat-display settings once: what reaches the webview (and
      // whether it carries tool details) is decided here, before the loop.
      const { chatShowThinking, chatShowToolCalls } = getSettings();
      // Durability of a LONG turn: each completed iteration (reasoning step or
      // tool round) checkpoints what the agent has done so far as a trailing
      // draft, so a shutdown mid-turn restores the work instead of a bare user
      // message. Throttled — and the turn's own final write supersedes it,
      // because persistConversation keeps writes in issue order.
      let turnDraft = '';
      let lastCheckpointAt = 0;
      let checkpointedDraft = '';
      const checkpointTurn = (update: { text?: string; final?: boolean }): void => {
        if (typeof update.text === 'string' && update.text.trim()) {
          turnDraft = turnDraft ? `${turnDraft}\n\n${update.text.trim()}` : update.text.trim();
          if (turnDraft.length > ChatViewProvider.MAX_TURN_DRAFT_CHARS) {
            turnDraft = `…${turnDraft.slice(-ChatViewProvider.MAX_TURN_DRAFT_CHARS)}`;
          }
        }
        // The final answer is persisted whole by the turn's own write.
        if (update.final || !turnDraft || turnDraft === checkpointedDraft) return;
        const now = Date.now();
        if (now - lastCheckpointAt < ChatViewProvider.TURN_CHECKPOINT_MS) return;
        lastCheckpointAt = now;
        checkpointedDraft = turnDraft;
        const draft: LlmMessage = {
          role: 'assistant',
          content: `${turnDraft}\n\n_(this turn was interrupted before it finished)_`,
        };
        void this.persistConversation(turnSessionId, [...turnConversation, draft]);
      };
      const result = await runAgenticChat(this.llmClient(), this.executor, messages, abort.signal, maxIterations, (update) => {
        // Checkpoint even when the turn is not on screen — a session switch must
        // not cost the running turn its progress.
        checkpointTurn(update);
        // The turn was stopped/switched away — never post its progress into a
        // session that isn't its own (late chunks from an aborted loop).
        if (!isTurnVisible(turnSessionId, this.getActiveSessionId())) return;
        if (update.steering) {
          // The loop picked up a steered user message on this iteration — tell
          // the webview so it can mark that message as "in effect".
          this.postMessage({ type: 'steeringApplied', content: update.steering });
        }
        // Live progress → chat webview: surface the AI's reasoning AND each
        // tool call as it runs (running → completed when the result lands),
        // so the user sees activity instead of a silent "Thinking…" until
        // the final answer. Both channels respect the chat settings:
        //  - chat.showThinking=false  → reasoning text is not posted
        //  - chat.showToolCalls=false → a pulsing "Working…" disclosure that
        //    expands (on click) to the tool names; arguments, result payloads,
        //    and chat history all stay hidden
        if (update.tool) {
          if (chatShowToolCalls) {
            this.postMessage({
              type: 'toolCall',
              call: { id: update.tool.id, name: update.tool.name, arguments: update.tool.args },
            });
          } else {
            // Hidden mode: bare heartbeat carrying only the tool name so the
            // "Working…" disclosure can list what's running. Arguments never
            // leave the host; the actual result is replaced by a payload-free
            // completion tick (toolCallDone) below.
            this.postMessage({
              type: 'toolCall',
              call: { id: update.tool.id, name: update.tool.name, arguments: {}, showDetails: false },
            });
          }
          this.setWorkingDetail(`tool: ${update.tool.name}`);
        } else if (update.toolResult) {
          // Results are only forwarded when cards are shown — they can contain
          // file contents / command output the user chose to keep out of chat.
          // In hidden mode a bare completion tick still flips the disclosure
          // row to "completed".
          if (chatShowToolCalls) {
            this.postMessage({
              type: 'toolResult',
              callId: update.toolResult.id,
              content: update.toolResult.content,
            });
          } else {
            this.postMessage({ type: 'toolCallDone', callId: update.toolResult.id });
          }
        } else if (update.text && update.text.trim() && chatShowThinking) {
          // Only iterations that fed a tool call are thinking/prep text —
          // the final answer (update.final) is posted whole below.
          if (!update.final) {
            // Each iteration's text is ONE complete pre-tool reasoning step
            // ("Let me check X…") — mark it as a new block so the webview
            // separates consecutive steps instead of gluing them into one
            // run-on blob ("…the structure.Let me read…").
            this.postMessage({ type: 'thinkingMessage', content: update.text, done: false, newBlock: true });
            // Mirror it as ASSISTANT text flagged `isThinking`. This is NOT a
            // second copy for display: the webview refuses to buffer flagged
            // text, and that refusal is the ONLY thing keeping this iteration's
            // reasoning out of the reply. Without the flag it accumulates into
            // the webview's answer buffer (which every non-done assistant
            // message feeds) and is prepended to the final answer — so a
            // 3-iteration turn would open its answer with two runs of
            // reasoning text. The thinking block above is what the user sees.
            this.postMessage({ type: 'assistantMessage', content: update.text, done: false, isThinking: true });
          }
          this.setWorkingDetail('thinking…');
        }
      }, {
        // Steer mode: hand the loop any user text typed mid-run so it is
        // injected on the next iteration instead of aborting the turn.
        drainSteering: () => this.takePendingSteer(turnConversation),
        // Review gate (roadmap #3): the diff of what THIS turn changed, handed to
        // one review round-trip before a clean finish is accepted.
        reviewDiff: (paths: string[]) => collectTurnDiff(this.services.git.workspaceRoot, paths),
        // Reviewer independence (roadmap #2): a fresh reviewer sees only the task
        // and the diff, and an optional separate model answers it.
        reviewContext: getSettings().reviewContext,
        reviewModel: getSettings().reviewModel || undefined,
        // Per-run cost and time ceiling: 0 means "no ceiling", so a default
        // install behaves exactly as before.
        maxRunTokens: getSettings().actMaxRunTokens,
        maxRunSeconds: getSettings().actMaxRunSeconds,
        // Interrupt-on-message: the loop asks, per tool call, for the signal to
        // cancel it. Recreate the controller once a previous signal was consumed
        // so a later tool in the same turn is not born already-cancelled.
        getToolSignal: () => this.toolSignalForRun(),
      });
      this.recordTurnOutcome(abort, mode, result);
      // Token optimization diagnostics: log how much this turn actually cost
      // (iterations, tool calls, and request payload tokens incl. system+tools).
      const limitReason = result.loopDetected
        ? ' (loop detected — forced conclusion)'
        : result.reachedIterationLimit
          ? ' (iteration limit reached — forced conclusion)'
          : '';
      logger.debug(
        `Chat turn cost — iterations: ${result.iterations}${limitReason}, ` +
        `tools: ${result.toolCalls.length}, ` +
        `conversation: ${countMessageTokens(turnConversation).toLocaleString()} tokens, ` +
        `per-request overhead (system+tools): ${this.contextOverhead().toLocaleString()} tokens`
      );
      // A4: the main model appends a ```choice fence when its answer offers
      // the user a choice (system-prompt output-format instruction). Strip
      // the fence from everything the user sees or the conversation persists,
      // and use it as the choice prompt — no second model call needed.
      const fencedChoice = parseChoiceFence(result.text);
      let cleanText = stripChoiceFence(result.text);
      // Never end a chat turn with nothing visible: a model that stops right
      // after its tool work (no closing text) previously produced an invisible
      // "answer" — the thread just stopped. Conclude deterministically instead.
      // A turn stopped by the iteration budget gets a limit-specific message
      // (agentic.ts normally supplies one, but guard the empty case too).
      if (!cleanText.trim()) {
        if (result.loopDetected) {
          cleanText = `A repetitive tool loop was detected, so I stopped execution to prevent wasting steps. Reply to continue with different instructions.`;
        } else if (result.reachedIterationLimit) {
          cleanText = `I've reached the maximum number of iterations for this turn before finishing. Reply to continue, or raise the Iteration budget (\`adoCode.act.toolBudget\`) and ask again.`;
        } else {
          const tools = result.toolCalls.length;
          cleanText = tools > 0
            ? `Done — executed ${tools} tool call${tools === 1 ? '' : 's'}. Let me know what you'd like to do next.`
            : '_The model returned an empty response — please try again._';
        }
      }
      // Delegation suggestion (opt-in via chat.suggestDelegation): pull the
      // fenced block out of the visible answer and surface it as an action card.
      if (getSettings().chatSuggestDelegation) {
        const del = extractDelegationSuggestion(cleanText);
        if (del.suggestions.length > 0) {
          cleanText = del.cleaned;
          turnPost({ type: 'delegationSuggestion', suggestions: del.suggestions });
        }
      }
      turnPost({ type: 'assistantMessage', content: cleanText, done: true });
      turnConversation.push({ role: 'assistant', content: cleanText });
      turnConversation = this.trimConversation(turnConversation);
      this.replaceSessionConversation(turnSessionId, turnConversation);
      await this.persistConversation(turnSessionId, turnConversation);
      // A forced conclusion is NOT a finished plan / task proposal — the loop
      // never got to a natural end, so structured outcomes must not fire.
      if (mode === 'plan' && !result.reachedIterationLimit) turnPost({ type: 'planReady', plan: cleanText });

      // Detect proposed tasks from generate-tasks flow — show analysis in chat,
      // open editor tab with checkboxes for user review before creating in ADO.
      const proposedTasksResult = result.reachedIterationLimit ? null : this.parseProposedTasks(cleanText);
      if (proposedTasksResult && this.activeWorkItem) {
        const { analysis, tasks } = proposedTasksResult;
        // Show the analysis portion in chat (strip the JSON block)
        if (analysis) {
          turnPost({ type: 'assistantMessage', content: analysis, done: true });
          turnConversation.push({ role: 'assistant', content: analysis });
          await this.persistConversation(turnSessionId, turnConversation);
        }
        // Open editor tab with tasks for review
        await this.showProposedTasksInEditor(this.activeWorkItem.id, this.activeWorkItem.title, tasks);
        return; // Skip choice prompt detection for generate-tasks
      }

      // Detect AI choice prompts and show as inline options: 1) the main
      // model's ```choice fence (free — see above), 2) regex fast path
      // (free); when both miss but the response still ends on a question,
      // ask the (optionally cheaper) model to extract a structured prompt so
      // natural-language offers surface as clickable options.
      let choicePrompt = fencedChoice ?? parseChoicePrompt(cleanText);
      if (!choicePrompt && getSettings().llmChoiceDetectionModel !== 'off') {
        try {
          const cfg = llmConfigFromSettings(this.executor?.mode);
          const model = getSettings().llmChoiceDetectionModel || cfg.model;
          choicePrompt = await detectChoicePrompt(cleanText, new LlmClient({ ...cfg, model }));
        } catch (err) {
          logger.debug('Chat: choice detection failed', err);
        }
      }
      if (choicePrompt) {
        const requestId = `choice-${Date.now()}`;
        // The fence (and the numbered list it may have come from) is stripped
        // from `cleanText` BEFORE the mirror sees it, so the console cannot
        // re-parse the options — hand the parsed prompt over explicitly.
        this.transcriptMirror.noteChoice(
          choicePrompt.question,
          choicePrompt.options,
          requestId,
          choicePrompt.multiSelect === true,
        );
        this.pendingChoiceRequestId = requestId;
        // The card belongs to the session that OWNS this turn, which is not
        // necessarily the session on screen: switching chats detaches the run,
        // it never moves it. Stamp the frame so the webview files the card
        // under `turnSessionId`, and keep it so the card can be re-posted when
        // the user switches back.
        const frame = {
          type: 'choicePrompt',
          requestId,
          question: choicePrompt.question,
          options: choicePrompt.options,
          // Multi-select questions answer once with several options; the
          // webview renders toggles instead of answering on the first click.
          ...(choicePrompt.multiSelect ? { multiSelect: true as const } : {}),
          sessionId: turnSessionId,
        };
        this.pendingChoiceSessionId = turnSessionId;
        this.pendingChoiceFrame = frame;
        this.postMessage(frame as any);
      }
    } catch (err) {
      this.recordTurnOutcome(abort, mode, undefined, {
        aborted: abort.signal.aborted,
        error: !abort.signal.aborted,
      });
      if (abort.signal.aborted) {
        await this.reconcileStoppedTurn(abort, pushedUser, turnSessionId, turnConversation);
        return;
      }
      // INLINE resilience: the endpoint may not support tool calling (some
      // OpenAI-compatible gateways 400 on `tools` for a non-tool model). Fall
      // back to plain streaming chat for this turn so inline mode keeps
      // working exactly like it did before tools were enabled here.
      if (mode === 'inline') {
        try {
          const text = await this.streamAssistantTurn(messages, abort, turnPost);
          if (text) {
            // Strip any ```choice fence the model appended — it must not be
            // persisted or re-sent; the webview suppresses it at render time.
            turnConversation.push({ role: 'assistant', content: stripChoiceFence(text) });
            turnConversation = this.trimConversation(turnConversation);
            this.replaceSessionConversation(turnSessionId, turnConversation);
          }
          await this.persistConversation(turnSessionId, turnConversation);
        } catch (streamErr) {
          if (abort.signal.aborted) {
            await this.reconcileStoppedTurn(abort, pushedUser, turnSessionId, turnConversation);
            return;
          }
          const message = streamErr instanceof Error ? streamErr.message : String(streamErr);
          this.postTurnError(turnSessionId, message);
        }
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.postTurnError(turnSessionId, message);
    } finally {
      // Clear the running-turn identity ONLY if this turn is still the tracked
      // one (a newer turn may already have claimed the slot after aborting us).
      if (this.runningTurnAbort === abort) {
        // A card this turn was waiting on dies with the turn.
        if (this.pendingChoiceSessionId === turnSessionId) {
          this.pendingChoiceRequestId = null;
          this.pendingChoiceSessionId = null;
          this.pendingChoiceFrame = null;
        }
        this.runningTurnAbort = undefined;
        this.toolInterrupt = undefined;
        this.runningTurnSession = undefined;
        this.turnStartedAt = undefined;
      }
      // Drop the running badge whichever session is on screen.
      this.postSessionRunState();
      this.broadcastTurnStatus();
      this.setWorking(false);
    }
  }

  /**
   * Plain streaming chat turn (inline-mode fallback when the endpoint can't
   * handle tool calling). Streams chunks to the webview and returns the
   * accumulated text. Always emits a final done chunk — some gateways close
   * the SSE stream without [DONE], and a missing done chunk leaves the
   * webview spinner stuck and the input bar disabled.
   */
  private async streamAssistantTurn(messages: LlmMessage[], abort: AbortController, post: (m: any) => void = (m) => this.postMessage(m)): Promise<string> {
    const showThinking = getSettings().chatShowThinking;
    let assistantText = '';
    let streamEnded = false;
    for await (const chunk of this.llmClient().streamChat(messages, abort.signal)) {
      if (chunk.thinking && showThinking) {
        // Forward thinking/reasoning text to the webview
        post({ type: 'thinkingMessage', content: chunk.thinking, done: false });
      }
      assistantText += chunk.content;
      post({ type: 'assistantMessage', content: chunk.content, done: chunk.done });
      if (chunk.done) {
        streamEnded = true;
        break;
      }
    }
    if (!streamEnded) {
      post({ type: 'assistantMessage', content: '', done: true });
    }
    return assistantText;
  }

  /** Task 16: format the active editor file + selection as an LLM context block. */
  private buildEditorContext(): string | null {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return null;
    const doc = editor.document;
    const parts: string[] = [];
    parts.push(`[Context: file: ${vscode.workspace.asRelativePath(doc.uri)}, language: ${doc.languageId}]`);
    if (!editor.selection.isEmpty) {
      parts.push(`[Selected code:]`);
      let selected = doc.getText(editor.selection);
      // A2: cap oversized selections so a huge highlight can't bloat every
      // turn's request (matches the attach-files truncation policy).
      const MAX_SELECTION_CHARS = 8000;
      if (selected.length > MAX_SELECTION_CHARS) {
        selected = selected.slice(0, MAX_SELECTION_CHARS) + `\n… [truncated: selection exceeds ${MAX_SELECTION_CHARS} chars]`;
      }
      parts.push(selected);
      parts.push(`[/Selected code]`);
    }
    return parts.join('\n');
  }

  /**
   * A2: editor context for the AUTOMATIC per-turn injection, deduplicated
   * against the last auto-injected context. Key = file URI + document version
   * + selection anchors: an unchanged file/selection is NOT re-sent (the model
   * still has the previous context in conversation history), so follow-up
   * turns stop burning tokens on the same block. Returns null when unchanged
   * or when no editor is active. The explicit "@ add context" toolbar path
   * calls buildEditorContext() directly and always gets the current context.
   */
  private buildEditorContextCached(): string | null {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return null;
    const doc = editor.document;
    const sel = editor.selection;
    const key = [
      doc.uri.toString(),
      doc.version,
      `${sel.anchor.line}:${sel.anchor.character}`,
      `${sel.active.line}:${sel.active.character}`,
    ].join('|');
    if (key === this.lastAutoContextKey) return null;
    this.lastAutoContextKey = key;
    return this.buildEditorContext();
  }

  /** Reset per-conversation caches (editor-context dedup key, system-prompt
   *  snapshot for native counting) when the conversation is cleared/swapped. */
  private resetConversationCaches(): void {
    this.lastAutoContextKey = undefined;
    this.lastSystemPrompt = undefined;
  }

  /**
   * "Attach files" toolbar tool: let the user pick workspace files; read their
   * contents (bounded per file) and hand them to the webview so they can be
   * inserted into the chat draft. Reads are read-only — nothing is written.
   */
  private async pickFilesForChat(): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    try {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: true,
        openLabel: 'Attach to chat',
        defaultUri: root,
        title: 'Attach file(s) to the chat message',
      });
      if (!picked || picked.length === 0) return;
      const MAX = 8000;
      const files: Array<{ name: string; content: string }> = [];
      for (const uri of picked) {
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          let content = Buffer.from(bytes).toString('utf8');
          if (content.length > MAX) {
            content = content.slice(0, MAX) + `\n… [truncated: file is longer than ${MAX} chars]`;
          }
          files.push({ name: vscode.workspace.asRelativePath(uri), content });
        } catch (err) {
          this.postMessage({ type: 'error', message: `Failed to read ${uri.fsPath}: ${err instanceof Error ? err.message : err}` });
        }
      }
      if (files.length > 0) {
        this.postMessage({ type: 'attachedFiles', files });
      }
    } catch (err) {
      // showOpenDialog can reject if the dialog is cancelled weirdly — not fatal.
      this.postMessage({ type: 'error', message: `File picker failed: ${err instanceof Error ? err.message : err}` });
    }
  }

  /** Task 17 (H12 fix): reveal the adoCode view container + focus the chat view. */
  public focus(): void {
    if (this._editorPanel) {
      this._editorPanel.reveal();
      return;
    }
    vscode.commands.executeCommand('workbench.view.extension.adoCode');
    this._view?.show?.(true);
  }

  /** Open the chat in the main editor area as a tab. */
  public async openChatInEditor(): Promise<void> {
    if (this._editorPanel) {
      this._editorPanel.reveal();
      return;
    }

    void vscode.commands.executeCommand('setContext', 'adoCode.chatInEditor', true);
    this._view?.webview.postMessage({ type: 'chatMovedToEditor', inEditor: true });

    this.attachEditorPanel(this.createChatEditorPanel());
  }

  /**
   * Re-adopt an editor-area chat tab that VS Code restored after a window
   * reload or IDE restart (see createChatEditorSerializer and
   * registerWebviewPanelSerializer in extension.ts). The restored panel is a
   * brand-new webview, so it is wired exactly like a freshly created one —
   * only the createWebviewPanel() call is skipped.
   */
  public restoreChatInEditor(panel: vscode.WebviewPanel): void {
    void vscode.commands.executeCommand('setContext', 'adoCode.chatInEditor', true);
    this._view?.webview.postMessage({ type: 'chatMovedToEditor', inEditor: true });
    this.attachEditorPanel(panel);
  }

  /**
   * Wire a chat panel — freshly created or restored — as the live editor-area
   * chat surface: identical HTML, options and handlers in both cases, so a
   * restored tab behaves exactly like one the user just moved to the editor.
   */
  private attachEditorPanel(panel: vscode.WebviewPanel): void {
    panel.iconPath = vscode.Uri.joinPath(this._extensionUri, 'resources', 'activitybar-icon.svg');

    (panel.webview.options as any) = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
      retainContextWhenHidden: true,
    };

    panel.webview.html = this._getHtmlForWebview(panel.webview);

    panel.webview.onDidReceiveMessage(async (message: WebviewToExtensionMessage) => {
      await this.handleWebviewMessage(message);
    });

    panel.onDidDispose(() => {
      if (this._editorPanel === panel) {
        this.moveChatToSidebar();
      }
    });

    // The editor tab can be backgrounded (another editor tab focused) while
    // the sidebar stays hidden — freeze prompts only when neither surface
    // shows the conversation.
    panel.onDidChangeViewState((e) => {
      this.editorPanelVisible = e.webviewPanel.visible;
      this.updatePromptPause();
    });

    this._editorPanel = panel;
    // A freshly created panel is the visible tab; a restored one keeps the
    // visibility VS Code gave it (its tab may come back in the background).
    this.editorPanelVisible = panel.visible ?? true;

    // Ensure the active session has the latest conversation persisted
    const activeId = this.getActiveSessionId();
    if (activeId) {
      this.conversationBySession.set(activeId, this.conversation);
      void this.persistConversation(activeId, this.conversation);
    }

    // Send initial config
    this.postConfig();

    // A prompt card (tool consent / confirmation) that was showing in the
    // sidebar chat has to follow the conversation into the editor webview:
    // this panel starts with empty prompt state. Re-post the pending requests
    // — the same thing resolveWebviewView does when the sidebar view comes
    // back. Re-posting is idempotent (the webview keys cards by requestId),
    // and updatePromptPause() re-bases the deadlines first if they were
    // frozen while the sidebar was hidden.
    this.updatePromptPause();
    this.repostPendingPrompts();
  }

  /**
   * Create the editor-area chat panel. Extracted from openChatInEditor so
   * tests can substitute a fake panel — the real createWebviewPanel opens a
   * real editor tab, which a headless test cannot inspect.
   */
  protected createChatEditorPanel(): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(
      CHAT_EDITOR_VIEW_TYPE,
      'ADO Code Chat',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [this._extensionUri],
        retainContextWhenHidden: true,
      }
    );
  }

  /** Move the chat back to the sidebar and close the editor tab. */
  /**
   * Open the draft review queue on request (Work Items view title, command
   * palette).
   *
   * The queue is its own page rather than an inline Chat section: it is a list
   * with a commit step, so it needs its own tab instead of competing with the
   * transcript. The page reads the SAME queue instance, so nothing is copied.
   */
  /**
   * Re-adopt the Work Item Drafts tab that VS Code restored after a window reload
   * or IDE restart (see createDraftQueueSerializer /
   * registerWebviewPanelSerializer in extension.ts). The page reads the SAME queue
   * instance this provider owns, so a restored tab paints the rows that survived
   * in workspaceState — nothing is copied and no second queue is created.
   */
  public restoreDraftQueuePage(panel: vscode.WebviewPanel): void {
    DraftQueuePage.restore(panel, this._extensionUri, this.workItemDrafts);
  }

  public revealWorkItemDrafts(options: { preserveFocus?: boolean } = {}): void {
    DraftQueuePage.show(this._extensionUri, this.workItemDrafts, options);
  }

  /**
   * True when the queue still holds rows that need a decision or a commit — the
   * question the host asks once on activation before opening the page.
   */
  hasPendingWorkItemDrafts(): boolean {
    return hasPendingDrafts(this.workItemDrafts.list());
  }

  public moveChatToSidebar(): void {
    if (this._editorPanel) {
      const panel = this._editorPanel;
      this._editorPanel = undefined;
      try {
        panel.dispose();
      } catch {
        // already disposed
      }
    }

    // The conversation is back in the sidebar: resume (and re-post) any card
    // that was frozen while no chat surface was visible.
    this.editorPanelVisible = false;
    this.updatePromptPause();

    void vscode.commands.executeCommand('setContext', 'adoCode.chatInEditor', false);
    this._view?.webview.postMessage({ type: 'chatMovedToEditor', inEditor: false });

    if (this._view) {
      this._view.show(false);
    } else {
      vscode.commands.executeCommand('workbench.view.extension.adoCode');
    }

    try {
      const activeId = this.getActiveSessionId();
      if (activeId) {
        this.conversationBySession.set(activeId, this.conversation);
        void this.persistConversation(activeId, this.conversation);
        void this.loadSession(activeId);
      }
      this.sendSessionList();
      this.postConfig();
      if (this.activeWorkItem) {
        void this.restoreActiveWorkItemDetail();
      }
    } catch (err) {
      logger.error('moveChatToSidebar: session reload failed', err);
    }
  }

  /** Rerun the setup wizard (welcome screen). */
  public rerunWizard(): void {
    this.focus();
    // Closing this must not require a save: the install was configured
    // before the re-run, so the payload below still carries those values.
    this.postConfig({ configured: false, wizardDismissable: Boolean(this._sanitizedConfig().configured) });
  }

  /** Open the in-webview Configuration page. */
  public openSettings(): void {
    this.focus();
    this.postMessage({ type: 'openSettings' });
  }

  /**
   * Inject a user message into the chat that goes through the LLM (bypassing
   * slash-command parsing). Used by /generate-tasks and the context menu to
   * trigger the AI to create child work items.
   */
  public injectChatMessage(content: string): void {
    this.handleUserMessage(content);
  }

  /**
   * Execute a parsed slash command. Central handler for all slash commands.
   */
  private async executeSlashCommand(name: string, args: string): Promise<void> {
    switch (name) {
      case 'status': {
        if (!args) {
          vscode.window.showWarningMessage('ADO Code: usage: /status <new-state>');
          return;
        }
        if (this.activeWorkItem) {
          await this.updateWorkItemState(this.activeWorkItem.id, args);
        } else {
          vscode.window.showWarningMessage('ADO Code: select a work item first (tree view → Select Work Item).');
        }
        break;
      }
      case 'comment': {
        if (!args) {
          vscode.window.showWarningMessage('ADO Code: usage: /comment <text>');
          return;
        }
        if (this.activeWorkItem) {
          const project = this.activeProject(); // H-4
          await this.services.ado.addComment(project, this.activeWorkItem.id, args);
          vscode.window.showInformationMessage(`ADO Code: comment added to ADO-${this.activeWorkItem.id}.`);
        } else {
          vscode.window.showWarningMessage('ADO Code: select a work item first.');
        }
        break;
      }
      case 'pick': {
        await vscode.commands.executeCommand('adoCode.selectWorkItem');
        break;
      }
      case 'assign': {
        if (!args) {
          vscode.window.showWarningMessage('ADO Code: usage: /assign <person>');
          return;
        }
        if (this.activeWorkItem) {
          const project = this.activeProject();
          await this.services.ado.updateWorkItem(project, this.activeWorkItem.id, [
            { op: 'add', path: '/fields/System.AssignedTo', value: args },
          ]);
          vscode.window.showInformationMessage(`ADO Code: ADO-${this.activeWorkItem.id} assigned to ${args}.`);
        } else {
          vscode.window.showWarningMessage('ADO Code: select a work item first.');
        }
        break;
      }
      case 'clear': {
        this.llmAbort?.abort();
        this.consentBroker.rejectAll();
        this.confirmBroker.rejectAll();
        this.conversation = [];
        const clearSlashSessionId = this.getActiveSessionId();
        if (clearSlashSessionId) this.conversationBySession.set(clearSlashSessionId, this.conversation);
        this.resetConversationCaches();
        await this.persistConversation();
        this.postMessage({ type: 'historyRestored', messages: [] });
        this.postMessage({ type: 'loading', loading: false });
        vscode.window.showInformationMessage('ADO Code: chat cleared.');
        break;
      }
      case 'clear-sessions': {
        // Ask for confirmation before wiping all sessions
        const clearConfirmOptions: ConfirmationOption[] = [
          { label: '🗑️ Delete All Sessions', value: 'confirm', isDangerous: true },
          { label: '❌ Cancel', value: 'cancel' },
        ];
        const clearDecision = await this.requestConfirmation(
          'Delete All Sessions',
          'This will permanently delete all chat sessions. This cannot be undone.',
          clearConfirmOptions,
        );
        if (clearDecision !== 'confirm') break;
        // Full reset: abort in-flight streams, clear approvals, wipe all sessions
        this.llmAbort?.abort();
        this.consentBroker.rejectAll();
        this.confirmBroker.rejectAll();
        clearSessionAutoApprovals();
        await this.saveSessions([]);
        await this.setActiveSessionId('');
        this.conversation = [];
        this.conversationBySession.clear();
        this.resetConversationCaches();
        this.postMessage({ type: 'historyRestored', messages: [] });
        this.postMessage({ type: 'loading', loading: false });
        this.sendSessionList();
        this.markDirty();
        vscode.window.showInformationMessage('ADO Code: all sessions deleted.');
        break;
      }
      case 'mode': {
        const modes = ['inline', 'plan', 'act', 'yolo'] as const;
        const target = args.trim().toLowerCase();
        if (target && modes.includes(target as any)) {
          if (target === 'yolo' && !await this.confirmYoloMode()) break;
          await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', target);
          this.executor?.setMode(target as any);
          this.postMessage({ type: 'modeChanged', mode: target as any });
          vscode.window.showInformationMessage(`ADO Code: mode set to "${target}".`);
        } else if (!target) {
          await this.pickMode();
        } else {
          vscode.window.showWarningMessage(`ADO Code: unknown mode "${args}". Use: inline, plan, act, or yolo.`);
        }
        break;
      }
      case 'undo': {
        // Undo last state change: revert to previous state if we have history
        if (this.activeWorkItem) {
          const project = this.activeProject();
          const comments = await this.services.ado.getComments(project, this.activeWorkItem.id);
          // Find the last "state changed" comment to identify the previous state
          const stateChange = comments.reverse().find(c => c.text.includes('ADO Code: state changed to'));
          if (stateChange) {
            const match = stateChange.text.match(/state changed to \*\*(.+?)\*\*/);
            if (match) {
              await this.updateWorkItemState(this.activeWorkItem.id, match[1]);
              vscode.window.showInformationMessage(`ADO Code: undone — reverted to "${match[1]}".`);
            }
          } else {
            vscode.window.showWarningMessage('ADO Code: no state change to undo.');
          }
        } else {
          vscode.window.showWarningMessage('ADO Code: select a work item first.');
        }
        break;
      }
      case 'help': {
        const workItemCmds = SLASH_COMMANDS.filter(c => ['status', 'comment', 'pick', 'assign', 'undo', 'generate-tasks'].includes(c.name));
        const chatCmds = SLASH_COMMANDS.filter(c => ['clear', 'clear-sessions', 'resume', 'mode'].includes(c.name));
        const aiCmds = SLASH_COMMANDS.filter(c => ['delegate', 'remember', 'forget', 'goal'].includes(c.name));
        const microservices = this.isMicroservicesWorkspace();
        const otherCmds = availableSlashCommands({ microservices }).filter(c =>
          ['help', 'new-project', 'new-service', 'skills'].includes(c.name)
        );

        const fmt = (cmds: typeof SLASH_COMMANDS) =>
          cmds.map(c => `\`${c.usage}\`\n_${c.description}_`).join('\n\n');

        const helpText = [
          '## Available Commands',
          '',
          '**📋 Work Items**',
          '',
          fmt(workItemCmds),
          '',
          '**💬 Chat**',
          '',
          fmt(chatCmds),
          '',
          '**🤖 AI**',
          '',
          fmt(aiCmds),
          '',
          '**⚙️ Other**',
          '',
          fmt(otherCmds),
          '',
          '_Tip: Type `/` in the input bar to see autocomplete suggestions._',
        ].join('\n');
        this.postMessage({ type: 'assistantMessage', content: helpText, done: true });
        break;
      }
      case 'delegate': {
        // AD-05/AD-06: /delegate works with no active work item unless the
        // `adoCode.agents.requireWorkItem` opt-out restores the legacy guard.
        const requireWorkItem = vscode.workspace.getConfiguration('adoCode').get<boolean>('agents.requireWorkItem', false);
        if (workItemRequired(requireWorkItem, this.activeWorkItem !== undefined)) {
          vscode.window.showWarningMessage('ADO Code: select a work item first to delegate.');
          return;
        }
        const prompt = args || 'Continue working on the current task.';
        await this.delegateToAgent(prompt);
        break;
      }
      case 'generate-tasks': {
        if (!this.activeWorkItem) {
          vscode.window.showWarningMessage('ADO Code: select a work item first (tree view → Select Work Item).');
          return;
        }
        // Inject a message to the LLM asking it to generate child tasks.
        // The AI proposes the breakdown as PROPOSED_TASKS; rows land in the
        // draft queue for order-free review instead of being created inline.
        const msg = `Generate child tasks for the active user story: #${this.activeWorkItem.id} — "${this.activeWorkItem.title}". Read the user story details (description, acceptance criteria) using get_work_item. Break it down into actionable child work items (Tasks, Bugs, etc.).

IMPORTANT: Do NOT use the create_work_item tool. Instead, output a JSON block under a "## PROPOSED_TASKS" heading with all proposed tasks. Format:
## PROPOSED_TASKS
\`\`\`json
[
  {
    "localId": "t1",
    "parentLocalId": "",
    "workItemType": "Task",
    "title": "Task title",
    "description": "Detailed description",
    "acceptanceCriteria": "Criteria",
    "assignedTo": "",
    "tags": ""
  }
]
\`\`\`

First analyze the user story and explain your breakdown reasoning, then output the PROPOSED_TASKS JSON block. Every entry MUST carry a unique localId. Set parentLocalId to another entry localId ONLY when that item is a genuine child of it; entries with no parentLocalId become direct children of the active user story. Keep the breakdown flat unless nesting is meaningful — the user reviews and selects which rows to create.`;
        this.injectChatMessage(msg);
        break;
      }
      case 'resume': {
        // Task 2: show in-chat card of all sessions
        const sessions = this.getSessions();
        if (sessions.length === 0) {
          vscode.window.showWarningMessage('ADO Code: no previous sessions to resume.');
          return;
        }
        const options = sessions.map(s => ({
          label: `${s.name} (${s.messages.length} messages)`,
          value: s.id,
        }));
        options.push({ label: 'Cancel', value: '' });
        const picked = await this.requestConfirmation(
          'Resume Session',
          'Select a session to resume:',
          options
        );
        if (picked) {
          const session = sessions.find(s => s.id === picked);
          // Same rule as the session dropdown: an in-flight turn keeps running
          // in the background while we display the resumed session.
          await this.loadSession(picked);
          this.postMessage({ type: 'loading', loading: this.isSessionRunning(picked) });
          vscode.window.showInformationMessage(`ADO Code: resumed session "${session?.name ?? picked}".`);
        }
        break;
      }
      case 'remember': {
        if (!args) {
          vscode.window.showWarningMessage('ADO Code: usage: /remember <note text>');
          return;
        }
        // Store the note in UserMemory - the store actually injected into the
        // system prompt (toPromptString()). The old workspaceState
        // "adoCode.notes:*" store was never read back, so notes never reached
        // the model.
        const key = 'note-' + args.slice(0, 48).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        this.services.memory.set(key, 'preference', args);
        vscode.window.showInformationMessage(`ADO Code: remembered (${this.services.memory.getAll().length} memory entries).`);
        break;
      }
      case 'goal': {
        // Session goal: heads the To-do view, with the to-do list as the steps
        // toward it. `/goal <text>` sets it, `/goal --clear` removes it and a
        // bare `/goal` opens the current value for editing.
        const goalSessionId = this.getActiveSessionId();
        if (!goalSessionId) {
          vscode.window.showWarningMessage('ADO Code: no active chat session — send a message first, then set a goal.');
          return;
        }
        const current = this.services.todos.summary(goalSessionId)?.goal?.text ?? '';
        const raw = args.trim();
        if (raw === '--clear' || raw === 'clear') {
          if (!current) {
            vscode.window.showInformationMessage('ADO Code: this session has no goal.');
            return;
          }
          this.services.todos.clearGoal(goalSessionId);
          vscode.window.showInformationMessage('ADO Code: session goal cleared.');
          return;
        }
        if (raw) {
          this.services.todos.setGoal(goalSessionId, raw, 'user', this.activeSessionName());
          vscode.window.showInformationMessage(`ADO Code: goal set — ${raw}`);
          return;
        }
        // No arguments: show what is set and let the user edit it in place.
        const edited = await vscode.window.showInputBox({
          prompt: 'Goal for this chat session',
          value: current,
          placeHolder: 'e.g. Ship the session to-do list feature',
          ignoreFocusOut: true,
        });
        if (edited === undefined) return; // cancelled
        if (!edited.trim()) {
          this.services.todos.clearGoal(goalSessionId);
          vscode.window.showInformationMessage('ADO Code: session goal cleared.');
          return;
        }
        this.services.todos.setGoal(goalSessionId, edited, 'user', this.activeSessionName());
        vscode.window.showInformationMessage(`ADO Code: goal set — ${edited.trim()}`);
        break;
      }
      case 'forget': {
        const removed = this.services.memory.getAll().length;
        if (removed > 0) {
          this.services.memory.clear();
          vscode.window.showInformationMessage(`ADO Code: ${removed} remembered item(s) cleared.`);
        } else {
          vscode.window.showWarningMessage('ADO Code: nothing remembered to forget.');
        }
        break;
      }
      case 'new-project': {
        logger.info('ChatViewProvider: /new-project command received');
        this.postMessage({ type: 'openProjectWizard' });
        this.postMessage({ type: 'loading', loading: false });
        break;
      }
      case 'new-service': {
        logger.info('ChatViewProvider: /new-service command received');
        await this.runNewServiceCommand(args ?? '');
        this.postMessage({ type: 'loading', loading: false });
        break;
      }
      case 'skills': {
        logger.info('ChatViewProvider: /skills command received');
        this.postMessage({ type: 'openSkillCatalog' });
        this.postMessage({ type: 'loading', loading: false });
        break;
      }
      default: {
        vscode.window.showWarningMessage(`ADO Code: unknown command "/${name}". Type /help for available commands.`);
      }
    }
  }

  /** Warn the user about YOLO mode implications before applying it. Returns true if confirmed. */
  private async confirmYoloMode(): Promise<boolean> {
    const confirmed = await vscode.window.showWarningMessage(
      'ADO Code: YOLO mode auto-approves ALL tools including shell commands with NO consent prompts. ' +
      'This can execute arbitrary code on your machine. Are you sure?',
      'Yes, enable YOLO',
      'Cancel',
    );
    return confirmed === 'Yes, enable YOLO';
  }

  /**
   * `/new-service <name> [--kind api|worker] [--dry-run] [--description "…"]`
   *
   * One service is appended to the repo that owns the open workspace folder.
   * The work itself lives in `ProjectCreationService.addService()` so the
   * palette command and the `add_service` tool share this exact behaviour.
   */
  private async runNewServiceCommand(args: string): Promise<void> {
    const tokens = args.match(/"[^"]*"|\S+/g) ?? [];
    const positional: string[] = [];
    let kind: 'api' | 'worker' | undefined;
    let description: string | undefined;
    let dryRun = false;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '--kind') {
        const value = tokens[++i];
        if (value !== 'api' && value !== 'worker') {
          vscode.window.showWarningMessage('ADO Code: --kind takes "api" or "worker".');
          return;
        }
        kind = value;
      } else if (token === '--dry-run') {
        dryRun = true;
      } else if (token === '--description') {
        description = (tokens[++i] ?? '').replace(/^"|"$/g, '');
      } else if (!token.startsWith('--')) {
        positional.push(token);
      }
    }
    const name = positional[0];
    if (!name) {
      vscode.window.showWarningMessage(
        'ADO Code: /new-service needs a name — `/new-service orders-api [--kind api|worker] [--dry-run]`.'
      );
      return;
    }
    const root = vscode.workspace.workspaceFolders?.[0];
    if (!root) {
      vscode.window.showWarningMessage(
        'ADO Code: open the microservices repo first — /new-service grows an existing one.'
      );
      return;
    }
    const result = this.services.projectCreation.addService({
      workspaceRoot: root.uri.fsPath,
      name,
      kind,
      description,
      dryRun,
    });
    this.injectChatMessage(describeAddServiceResult(result));
    if (!result.ok) {
      vscode.window.showWarningMessage(`ADO Code: /new-service failed — ${result.error}`);
    }
  }

  /** Mode selector (Q8) — updates the setting AND the executor when wired (Task 24). */
  public async pickMode(): Promise<void> {
    const pick = await this.requestConfirmation(
      'Switch Mode',
      `Current mode: ${getSettings().mode}`,
      [
        { label: 'Inline', value: 'inline' },
        { label: 'Plan', value: 'plan' },
        { label: 'Act', value: 'act' },
        { label: 'YOLO', value: 'yolo' },
      ]
    );
    if (pick) {
      if (pick === 'yolo' && !await this.confirmYoloMode()) return;
      await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', pick);
      this.executor?.setMode(pick as any); // executor wired in Task 24; optional here
      this.postMessage({ type: 'modeChanged', mode: pick as any });
    }
  }

  /** Update a work item's state; on Done/Closed, run the changelog completion hook. */
  async updateWorkItemState(workItemId: number, newState: string): Promise<void> {
    const settings = getSettings();
    const project = this.activeProject(); // H-4: active org project, not stale settings

    // C9 fix: System.History is READ-ONLY in the ADO work-item API (it's the
    // system revision log) — PATCHing it returns 400. Only patch System.State;
    // the "state changed" note goes in a discussion comment instead.
    await this.services.ado.updateWorkItem(project, workItemId, [
      { op: 'add', path: '/fields/System.State', value: newState },
    ]);
    await this.services.ado.addComment(project, workItemId, `ADO Code: state changed to **${newState}**.`);

    if (newState !== 'Done' && newState !== 'Closed') {
      this.postMessage({ type: 'workItemDetail', item: undefined as any }); // refresh not needed
      return;
    }

    // ── completion hook ─────────────────────────────────────────────
    // The entry must describe the item being CLOSED. Closing children from a
    // parent's view makes `activeWorkItem` the parent — which is how six
    // children once got stamped with the story's title (ADO-26934) — so the
    // closed item's own title is looked up, and a branch pointer is recorded
    // only when the checked-out branch could be carrying these commits.
    const [branch, commitHash, closedItem] = await Promise.all([
      this.services.git.getCurrentBranch().catch(() => null),
      this.services.git.getShortCommitHash().catch(() => null),
      this.services.ado.getWorkItemDetail(project, workItemId).catch(() => null),
    ]);
    // Percent-encode org + project so markdown links survive project names
    // with spaces (ADO's renderer truncates a link destination at the first
    // unencoded space, spilling the rest of the line as literal text).
    const entry = buildCompletionEntry({
      workItemId,
      closedItemTitle: closedItem?.fields['System.Title'],
      state: newState,
      date: new Date().toISOString().slice(0, 10), // YYYY-MM-DD
      workItemUrl: `https://dev.azure.com/${encodeURIComponent(settings.adoOrganization)}/${encodeURIComponent(project)}/_workitems/edit/${workItemId}`,
      branch,
      commitHash,
    });

    // 1) Local CHANGELOG.md (idempotent via hasEntry)
    if (settings.changelogEnabled && !this.services.changelog.hasEntry(workItemId)) {
      const filePath = await this.services.changelog.addEntry(entry);
      if (settings.changelogAutoCommit) {
        await this.services.git.commitChangelog(filePath, workItemId, entry.title);
      }
    }

    // 2) Post entry to ADO discussion thread (independent of local changelog;
    //    idempotent via comment-marker check)
    if (settings.changelogPostToAdo) {
      const comments = await this.services.ado.getComments(project, workItemId);
      const alreadyPosted = comments.some(c => c.text.includes('Changelog entry added'));
      if (!alreadyPosted) {
        await this.services.ado.addComment(project, workItemId, this.services.changelog.formatForAdo(entry));
      }
    }

    // 3) Q5: offer to push the branch + create a PR via gh CLI (opt-in)
    if (settings.gitPrOnCompletion) {
      await this.offerPushAndPr(workItemId, entry.title, branch);
    }

    this.postMessage({ type: 'changelogUpdated', filePath: 'CHANGELOG.md' });
    vscode.window.showInformationMessage(`ADO Code: ADO-${workItemId} completed — changelog updated.`);
  }

  /** Q5: push current branch and offer to create a PR (gh CLI). */
  private async offerPushAndPr(workItemId: number, title: string, branch: string | null): Promise<void> {
    if (!branch) return;
    const choice = await this.requestConfirmation(
      'Push & PR',
      `Branch '${branch}' is ready.`,
      [
        { label: 'Push & Create PR', value: 'push_pr' },
        { label: 'Push Only', value: 'push' },
        { label: 'Skip', value: 'skip', isDangerous: true },
      ]
    );
    if (!choice || choice === 'skip') return;

    try {
      // M10 fix: check gh is installed + authenticated before offering the PR path.
      if (choice === 'Push branch & create PR') {
        await new Promise<void>((resolve, reject) => {
          execFile('gh', ['auth', 'status'], { cwd: this.services.git.workspaceRoot }, err => err ? reject(new Error('gh not installed or not authenticated — run `gh auth login`')) : resolve());
        });
      }
      await new Promise<void>((resolve, reject) => {
        execFile('git', ['push', '-u', 'origin', branch], { cwd: this.services.git.workspaceRoot }, err => err ? reject(err) : resolve());
      });
      if (choice === 'Push branch & create PR') {
        await new Promise<void>((resolve, reject) => {
          execFile('gh', ['pr', 'create', '--title', `ADO-${workItemId}: ${title}`, '--body', `Completes ADO-${workItemId} — see work item for details.`], { cwd: this.services.git.workspaceRoot }, err => err ? reject(err) : resolve());
        });
        vscode.window.showInformationMessage(`ADO Code: pushed ${branch} and created PR.`);
      } else {
        vscode.window.showInformationMessage(`ADO Code: pushed ${branch}.`);
      }
    } catch (err) {
      vscode.window.showWarningMessage(`ADO Code: push/PR failed — do it manually (${err instanceof Error ? err.message : err}).`);
    }
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    // One builder for every surface (sidebar chat, editor chat, draft page): the
    // CSP and the asset path are the two things that fail silently when they drift.
    return buildWebviewHtml(webview, this._extensionUri, 'chat');
  }

}
