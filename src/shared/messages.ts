// Messages from Webview → Extension Host
import {
  DocumentationExportPayload,
  DocumentationExportRequest,
} from './documentation/exportPayload';
import { BinarySaveRequest } from './binaryExport';
import { AgentRun, AgentCapability } from '../agents/types';
import { PostCreateStep, ProjectCreationRequest } from '../webview-ui/src/components/ProjectCreationWizard/types';
import { DependencyReport } from './projectDependencies';
import { ChatDensity } from './chatDensity';
import { SessionRunInfo } from './sessionRun';
import { Skill, SkillExecutionRequest, SkillExecutionResult } from './skillTypes';
import type { EnterPortalRequestMessage, EnterPortalResultMessage } from './enterPortal';
import { DraftPatch, WorkItemDraftSnapshot } from './draftQueue';

/** A tool call surfaced by the agentic loop — live (running → completed) or
 *  recorded in a finished turn's trace. */
export interface ToolCallInfo {
  id: string;
  name: string;
  arguments: Record<string, any>;
  result?: string;
  /** false when the user hid tool calls in chat — rendered as a "…" indicator. */
  showDetails?: boolean;
  /** Completion flag for hidden calls, which never carry result content. */
  done?: boolean;
}

/** One segment of a turn's ordered record. `thinking` blocks sit between the
 *  tool calls they introduced — not lumped above them. */
export type TraceEntry =
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; call: ToolCallInfo };

/** An image pasted into the chat, carried as a base64 data URL. */
export interface ImageAttachment {
  id: string;
  /** data:image/png;base64,<encoded> or data:image/jpeg;base64,<encoded> */
  dataUrl: string;
  /** Original filename or auto-generated name */
  name: string;
}

export type WebviewToExtensionMessage =
  | { type: 'userMessage'; content: string; context?: MessageContext; images?: ImageAttachment[] }
  // Choice-card answers: the user picked an option on an AI-posed question.
  // Routed to the same turn path as userMessage (host must handle BOTH).
  | { type: 'sendMessage'; content: string; choiceRequestId?: string }
  // Steer mode: typed while a turn is running. The host buffers it and the
  // active agentic loop injects it on its NEXT iteration (never aborts).
  | { type: 'steerMessage'; content: string; images?: ImageAttachment[] }
  | { type: 'fetchWorkItems' }
  | { type: 'selectWorkItem'; workItemId: number }
  | { type: 'startTask'; workItemId: number; title: string }
  | { type: 'updateWorkItem'; workItemId: number; fields: Record<string, any> }
  | { type: 'addComment'; workItemId: number; text: string }
  | { type: 'getConfig' }
  // Startup recovery: usable while the chat view is still waiting for config.
  | { type: 'showChangelog' }
  | { type: 'openLog' }
  | { type: 'reloadWindow' }
  | { type: 'updateConfig'; config: Partial<ExtensionConfig> }
  // Task 24: agent delegation protocol
  | { type: 'delegateToAgent'; workItemId: number; prompt: string; agent?: string }
  | { type: 'agentFollowUp'; runId: string; prompt: string }
  | { type: 'agentCancel'; runId: string }
  | { type: 'dismissAgentRun'; runId: string }
  | { type: 'reopenAgentOutput'; runId: string }
  // Open the LIVE progress panel for a run in the editor area (running OR
  // finished — finished runs show the summary inside the same panel).
  | { type: 'openAgentProgress'; runId: string }
  | { type: 'listAgents' }
  | { type: 'clearConversation' }
  | { type: 'stopGeneration' }
  // A finished turn's Thinking/Tools record, handed back by the webview so the
  // host can persist it (the host never sees the reasoning blocks itself — it
  // only emits flat tool/progress events). `content` is the turn's final answer
  // text, which keys the record to the message it belongs to. Sent once per
  // completed turn; the host caps and stores it with that assistant message.
  | { type: 'recordTurnTrace'; content: string; entries: TraceEntry[] }
  // Task 28: task detail review + clarification
  | { type: 'reviewTaskDetail'; workItemId: number }
  | { type: 'requestClarification'; workItemId: number; question: string; mentionCreator: boolean }
  | { type: 'checkTaskReplies'; workItemId: number }
  | { type: 'pickMode' }
  | { type: 'rerunWizard' }
  | { type: 'openSettings' }
  // Remote Oversight actions from the Configuration page — the page only
  // carries the settings rows, so the console URL/QR is reached by running
  // the same commands the status bar exposes.
  | { type: 'showRemoteQr' }
  | { type: 'copyRemoteUrl' }
  | { type: 'moveChatToEditor' }
  | { type: 'moveChatToSidebar' }
  | { type: 'cycleMode' }
  | { type: 'selectMode'; mode: 'inline' | 'plan' | 'act' | 'yolo' }
  // `organizationId` is the configured entry's id — the wizard's Organization
  // field is a picker over the configured organizations, so it names one by id
  // and the client is built from that entry's RESOLVED url (never by a label).
  | { type: 'fetchProjects'; organizationId?: string; organization?: string; pat?: string }
  // Per-organization project list for the Configuration page rows: a row may
  // name an organization that is NOT the one this workspace is bound to.
  | { type: 'fetchOrgProjects'; organizationId?: string; organization?: string; pat?: string; force?: boolean }
  | { type: 'validateAdo'; organizationId?: string; organization?: string; pat?: string }
  | { type: 'fetchModels'; provider?: string; apiUrl?: string; apiKey?: string }
  // A project belongs to the organization it was listed for: the message carries
  // that organization, and one naming a stale org is ignored (never written).
  | { type: 'selectProject'; projectName: string; organizationId?: string }
  // Make an organization the active one for this workspace — the Configuration
  // page, the chat header and the work-items view all go through this one host
  // call, so header, tree, chat and ADO client cannot disagree.
  | { type: 'useOrganization'; organizationId: string }
  // Input-bar tools: inject active-editor context / attach a file into the draft
  | { type: 'getEditorContext' }
  | { type: 'pickFiles' }
  // File search for @ mentions
  | { type: 'searchFiles'; query: string }
  // Consent: user answer to an agent consent request (inline mode mutating tool)
  | { type: 'consentResponse'; requestId: string; approved: boolean; scope?: 'once' | 'session' | 'permanent' }
  // Generic confirmation: user answer to an in-chat confirmation card
  | { type: 'confirmationResponse'; requestId: string; value: string }
  // Session history
  | { type: 'listSessions' }
  | { type: 'switchSession'; sessionId: string }
  | { type: 'newSession' }
  | { type: 'renameSession'; sessionId: string; name: string }
  | { type: 'deleteSession'; sessionId: string }
  | { type: 'clearAllSessions' }
  // Configuration page
  | { type: 'getFullConfig' }
  | { type: 'saveConfig'; config: Record<string, unknown> }
  // Agent runs: request list of active/recent runs for multi-run display
  | { type: 'listAgentRuns' }
  // Project creation wizard
  | { type: 'projectWizardCreate'; request: ProjectCreationRequest }
  // Wizard dependency check: probe this machine for the toolchain the selected
  // template needs. Runtimes/SDKs are reported back as guidance; project
  // packages are installed autonomously after scaffolding.
  | {
      type: 'dependencyCheck';
      requestId: string;
      templateId: string;
      templateOptions?: Record<string, unknown>;
      gitInit?: boolean;
    }
  // Wizard focus: a full-page wizard (Configuration page / project creation)
  // opened or closed in the chat webview — the host collapses the sibling
  // sidebar views so the wizard gets the whole view container.
  | { type: 'maximizeWizard'; active: boolean }
  // Task 9: skill system
  | { type: 'getSkillCatalog' }
  | { type: 'installSkill'; skillId: string; skill: Skill }
  | { type: 'uninstallSkill'; skillId: string }
  | { type: 'enableSkill'; skillId: string }
  | { type: 'disableSkill'; skillId: string }
  | { type: 'executeSkill'; request: SkillExecutionRequest }
  | { type: 'getSkillDetail'; skillId: string }
  // Skill import from local .json file
  | { type: 'importSkillFromDisk' }
  // Skill registry (remote TSV registries)
  | { type: 'getRegistrySkills' }
  | { type: 'installRegistrySkill'; entry: { slug: string; url: string; description: string } }
  // Binary exports rendered in the webview (DOCX / XLSX / rasterised diagram
  // or evidence image) — written through a native save dialog by the host.
  // the file with docx/fflate/mermaid, and the host writes it where the user picks.
  | { type: 'saveBinary'; request: BinarySaveRequest }
  // Documentation project export round trip: the webview asks the host for
  // the sources (registers, Markdown + image bytes, a mermaid fence), builds
  // the file with docx/fflate/mermaid, and saves it via `saveBinary` below.
  | { type: 'exportDocumentation'; requestId: string; request: DocumentationExportRequest }
  // Mermaid SVG export
  | { type: 'saveSvg'; content: string; defaultName?: string }
  // Work item draft queue (bulk, order-independent review of drafted items).
  | { type: 'draftQueueAction'; action: 'accept' | 'reject' | 'undo' | 'finalize' | 'retry' | 'edit' | 'clearCreated'; ids: string[] }
  | { type: 'draftQueueUpdate'; id: string; patch: DraftPatch }
  | { type: 'draftQueueGet' }
  // Row checkboxes are view state, not draft state: the webview reports them
  // and the host persists them so a reload restores the review selection.
  | { type: 'draftQueueSelection'; ids: string[] }
  // Startup budget: the webview reports its own milestones (script parsed,
  // first paint, composer ready) so `time to usable chat` is measurable from
  // the ADO Code output channel. `ms` is milliseconds since navigation start.
  | { type: 'perfMark'; name: string; ms: number }
  // enter.ne1.dev LLM portal (Setup Wizard + Configuration page)
  | EnterPortalRequestMessage;

// Messages from Extension Host → Webview
export type ExtensionToWebviewMessage =
  // Reply to EnterPortalRequestMessage — same shape for success and failure.
  | EnterPortalResultMessage
  // Reply to `exportDocumentation` — success and failure share this shape,
  // so the UI has exactly one place to handle an export outcome.
  | { type: 'documentationExportPayload'; requestId: string; payload: DocumentationExportPayload }
  // Optional `id` stamps an assistant bubble with a stable identity so a later
  // done:true message with the SAME id REPLACES that bubble's content instead
  // of appending a new one. Used for the live delegation card: the host rewrites
  // one in-thread bubble as the agent run progresses (running → terminal), so
  // the chat never looks finished while background work is still going.
  // `replace` (only meaningful with `id`) forces replacement semantics;
  // without it, id'd messages APPEND to the bubble (self-contained streams
  // such as auto-review that must not fuse with the active turn).
  // `isThinking` marks streamed text that is an agentic iteration's PRE-TOOL
  // reasoning (also surfaced as a thinking block). The webview must not buffer
  // it into the answer: doing so merges reasoning into the reply and duplicates
  // it when the terminal answer arrives.
  | { type: 'assistantMessage'; content: string; done: boolean; id?: string; replace?: boolean; isThinking?: boolean }
  // A turn typed on the REMOTE console. The webview renders its own user bubble
  // optimistically when the DESKTOP sends, so a phone-typed turn has no bubble
  // of its own — without this frame the desktop showed the answer with no
  // question above it. `sessionId` is diagnostic only (the host resolves the
  // active session when the turn enters, and the phone can only see that one).
  | { type: 'remoteUserMessage'; content: string; sessionId?: string | null }
  // AI thinking/reasoning text (o1/o3 reasoning_content, Claude extended
  // thinking). `newBlock` marks the start of a DISTINCT reasoning step — the
  // agentic loop posts one complete pre-tool message per iteration — so the
  // webview separates it from earlier reasoning with a blank line. Streamed
  // deltas omit it: fragments of one continuous reasoning stream glue raw.
  | { type: 'thinkingMessage'; content: string; done: boolean; newBlock?: boolean }
  | { type: 'workItems'; items: WorkItemSummary[] }
  | { type: 'workItemDetail'; item: WorkItemDetail }
  | { type: 'gitStatus'; isGitRepo: boolean; currentBranch: string | null; branchCreated: string | null }
  | { type: 'changelogUpdated'; filePath: string }
  | { type: 'modeChanged'; mode: 'inline' | 'plan' | 'act' | 'yolo' }
  // H9: tool-call cards for the webview (agentic loop streaming)
  | { type: 'toolCall'; call: { id: string; name: string; arguments: Record<string, any>; showDetails?: boolean } }
  | { type: 'toolResult'; callId: string; content: string }
  // Bare completion tick for hidden tool calls (chat.showToolCalls=false): no
  // payload — just flips the disclosure row from "running" to "completed".
  | { type: 'toolCallDone'; callId: string }
  | { type: 'planReady'; plan: string } // plan mode: "Begin implementation" button
  | { type: 'config'; config: ExtensionConfig }
  // sessionId is set when the failure belongs to a specific chat session (a
  // running turn) rather than to whatever session is on screen.
  | { type: 'error'; message: string; sessionId?: string }
  | { type: 'loading'; loading: boolean }
  // Task 24: agent delegation protocol
  | { type: 'agentStatus'; run: AgentRun; delta: string }
  | { type: 'agentResult'; run: AgentRun; summary: string }
  | { type: 'agentList'; agents: AgentCapability[] }
  | { type: 'agentRunsList'; runs: AgentRun[] }
  // AI choice prompt: detected question + options from AI response
  // sessionId = the session that ASKED (a turn keeps running when the user
  // switches chats, so its card must not land in the chat on screen).
  | { type: 'choicePrompt'; requestId: string; question: string; options: Array<{ label: string; value: string }>; multiSelect?: boolean; sessionId?: string }
  // Task 26: history restore (Q4). `trace` carries the turn's persisted
  // Thinking/Tools record so a reopened session renders like the turn the user
  // watched (reasoning collapsed, tool cards intact).
  | { type: 'historyRestored'; messages: { role: string; content: string; trace?: StoredTurnTrace }[] }
  // Task 28: task detail review + clarification
  | { type: 'taskReplies'; workItemId: number; comments: WorkItemComment[] }
  // Project selection
  | { type: 'projectList'; projects: Array<{ id: string; name: string; state: string }> }
  | { type: 'orgProjectList'; organizationId?: string; projects: Array<{ id: string; name: string; state: string }>; error?: string; cached?: boolean; elapsedMs?: number }
  | { type: 'adoValidation'; ok: boolean; organization?: string; projectCount?: number; error?: string }
  // Open the in-webview Configuration page (host-side trigger, e.g. from the
  // chat kebab "Configuration…" menu item).
  | { type: 'openSettings' }
  // Wizard model picker — model ids plus OPTIONAL live capability hints from
  // gateways that expose them (OpenRouter/Ollama). Undefined = use heuristic.
  | { type: 'modelList'; models: Array<{ id: string; vision?: boolean; tools?: boolean }> }
  // Input-bar tools: active-editor context block / attached file contents
  | { type: 'editorContext'; text: string }
  | { type: 'attachedFiles'; files: Array<{ name: string; content: string }> }
  // Consent: the agent requires user approval for a mutating tool (inline mode)
  | { type: 'consentRequest'; requestId: string; tool: string; args: Record<string, any>; autoApproveMs?: number; expiresAt?: number }
  // Generic confirmation: ask the user to pick an option (replaces showQuickPick / showWarningMessage)
  | { type: 'confirmationRequest'; requestId: string; title: string; description: string; options: Array<{ label: string; value: string; isDangerous?: boolean }>; expiresAt?: number; sessionId?: string }
  // A consent/confirmation request resolved by its timeout (auto-approve,
  // auto-deny or auto-cancel) — the webview clears the matching card. Sent
  // so cards never linger as zombies even when they were hidden behind a
  // full-page wizard/config at the moment of expiry.
  | { type: 'promptExpired'; requestId: string; action: 'approve' | 'deny' | 'cancel' }
  // A choice card was answered on the REMOTE console. The webview has to drop
  // its own copy of the card: only one surface may keep a live button, or the
  // next turn starts from an answer the user already gave elsewhere.
  | { type: 'choiceAnswered'; requestId: string; answer?: string; source?: 'host' | 'remote'; remote?: boolean }
  // A consent/confirmation card was answered on the remote console (or
  // expired there). Distinct from `promptExpired` because the decision is a
  // real answer, not a timeout: the card closes and the tool proceeds.
  | {
      type: 'approvalResolved';
      requestId: string;
      outcome: 'approved' | 'denied' | 'expired';
      answer?: string;
      source?: 'host' | 'remote';
      remote?: boolean;
    }
  // File search results for @ mentions
  | { type: 'fileSearchResults'; results: Array<{ path: string; name: string }> }
  // Session history
  | { type: 'sessionList'; sessions: Session[]; activeId: string | null; running?: SessionRunInfo | null }
  | { type: 'sessionSwitched'; session: Session }
  // Configuration page: full settings snapshot
  | { type: 'fullConfig'; config: Record<string, unknown> }
  // Proposed tasks created in ADO after user review
  | { type: 'proposedTasksCreated'; count: number; parentId: number }
  // Wizard dependency check result (probe failures ride the report's `error`
  // field instead of failing the request, so the wizard can warn softly).
  | { type: 'dependencyCheckResult'; requestId: string; report: DependencyReport }
  // Project creation wizard result
  | {
      type: 'projectWizardCreated';
      success: boolean;
      path: string;
      error?: string;
      /** Non-fatal notes from the scaffolder (KRiSA coercions, skipped arming). */
      warnings?: string[];
      templateId?: string;
      projectName?: string;
      /** Project-relative document paths the scaffolder wrote (documentation templates). */
      documents?: string[];
      /**
       * Commands the user still has to run after scaffolding (e.g. Flutter's
       * `flutter create .`). The wizard shows them as a final "Next Steps" step
       * instead of closing on a warning toast.
       */
      postCreateSteps?: PostCreateStep[];
    }
  // Open the project-creation wizard in the webview (host-initiated)
  | { type: 'openProjectWizard' }
  // Steering while the AI is processing (chat.inputWhileBusy): queued + applied
  | { type: 'steeringQueued'; content: string }
  | { type: 'steeringApplied'; content: string }
  // Delegation suggestion surfaced to the user (chat.suggestDelegation)
  | { type: 'delegationSuggestion'; suggestions: Array<{ agent: string; reason: string; prompt: string }> }
  // Session-list running badge, computed on the host (see src/shared/sessionRun.ts)
  | { type: 'sessionRunState'; running: SessionRunInfo | null }
  // Skill catalog
  | { type: 'openSkillCatalog' }
  // Task 9: skill system
  | { type: 'skillCatalog'; skills: Skill[] }
  | { type: 'skillInstalled'; skillId: string; success: boolean }
  | { type: 'skillUninstalled'; skillId: string; success: boolean }
  | { type: 'skillEnabled'; skillId: string; enabled: boolean }
  | { type: 'skillDetail'; skill: Skill }
  | { type: 'skillExecutionResult'; result: SkillExecutionResult }
  // Skill import result
  | { type: 'skillImportResult'; success: boolean; skill?: Skill; error?: string }
  // Skill registry
  | { type: 'registrySkills'; skills: Skill[] }
  | { type: 'registryInstallResult'; success: boolean; skill?: Skill; error?: string }
  // Right-click context menu: insert text into chat draft
  | { type: 'insertText'; text: string }
  // Chat moved to/from editor area notification for sidebar placeholder
  | { type: 'chatMovedToEditor'; inEditor: boolean }
  // Work item draft queue: full snapshot after every queue change. Consumed by
  // the dedicated draft-queue page (src/webview/draftQueuePage.ts) — the chat
  // webview no longer mirrors the queue.
  | { type: 'draftQueue'; drafts: WorkItemDraftSnapshot; selectedIds?: string[] };

// Shared types
export interface MessageContext {
  activeFile?: string;
  selectedText?: string;
  workItemId?: number;
}

export interface WorkItemSummary {
  id: number;
  title: string;
  state: string;
  assignedTo: string;
  workItemType: string;
  parentId?: number;
  // True when the item is NOT part of the base query (assigned/unassigned)
  // but was pulled in by hierarchy expansion (parent/child of a base item).
  isContext?: boolean;
  /** Organization the item was read from. A work item ID is per-org. */
  orgId?: string;
  /** Label of that organization, for display. */
  orgName?: string;
}

export interface WorkItemDetail extends WorkItemSummary {
  description: string;
  acceptanceCriteria: string;
  tags: string;
  areaPath: string;
  iterationPath: string;
  creator?: string; // Task 28: displayName of the work item creator
  comments: WorkItemComment[];
  // Bug-specific fields
  reproSteps?: string;
  systemInfo?: string;
}

export interface WorkItemComment {
  id: number;
  text: string;
  createdBy: string;
  createdDate: string;
}

// Shared work-item context used by the chat system prompt (Task 13),
// agent handoff prompt (Task 25), and task completion hook (Task 11).
// Defined here (Task 4) so earlier tasks can reference it without forward deps.
export interface WorkItemContext {
  id: number;
  title: string;
  state?: string;
  description?: string;
  acceptanceCriteria?: string;
  tags?: string;
  comments?: Array<{ author: string; text: string; date?: string }>;
  /** Organization this work item was read from (a work item ID is per-org). */
  orgId?: string;
  /** Label of that organization, for display. */
  orgName?: string;
}

export interface ExtensionConfig {
  // M-10 fix: mirror the FULL Task 5 settings surface (no drift).
  organizations: Array<{ id?: string; name: string; url: string; project: string }>;
  adoOrganization: string;
  /** Id of the organization this workspace is bound to ('' on the legacy path). */
  adoOrganizationId?: string;
  /** The RESOLVED base url the extension is talking to — never built from a label. */
  adoOrganizationUrl?: string;
  /** Host of `adoOrganizationUrl`. */
  adoOrganizationHost?: string;
  /** The workspace binding names an organization the list no longer has. */
  adoOrganizationBoundGone?: boolean;
  /** Why the active organization cannot be used (no url, no PAT for its host). */
  adoOrganizationError?: string;
  /** The configured organizations, for the header switcher. */
  adoOrganizations?: Array<{
    id: string;
    name: string;
    project: string;
    host: string;
    /** Whether a per-organization PAT is stored for this entry (H1). */
    hasPat?: boolean;
  }>;
  adoProject: string;
  adoServerUrl: string;
  adoPat: string;
  llmProvider: string;
  llmApiUrl: string;
  llmApiKey: string;
  llmModel: string;
  mode: 'inline' | 'plan' | 'act' | 'yolo';
  /** Default behavior when the user sends a message while the AI is processing ('chat.inputWhileBusy'). */
  chatInputWhileBusy?: 'steer' | 'queue';
  /** Whether the assistant may suggest delegating work to an external agent ('chat.suggestDelegation'). */
  chatSuggestDelegation?: boolean;
  /** Chat transcript density ('chat.density'). */
  chatDensity?: ChatDensity;
  /** Tool-call cards in the chat ('chat.showToolCalls') — one input of the verbosity dial. */
  chatShowToolCalls?: boolean;
  /** Model reasoning text in the chat ('chat.showThinking') — one input of the verbosity dial. */
  chatShowThinking?: boolean;
  agentsEnabled: string[];
  /** Max agentic loop iterations per chat turn (config key 'act.toolBudget' — legacy name kept). */
  actMaxIterations: number;
  actTerminalAllowlist: string[];
  gitRequireGitRepo: boolean;
  gitCreateBranchOnTaskStart: boolean;
  gitRequireCleanTree: boolean;
  gitPrOnCompletion: boolean;
  changelogEnabled: boolean;
  changelogAutoCommit: boolean;
  changelogPostToAdo: boolean;
  adoClarificationState: string;
  adoWarnOnSparseTask: boolean;
  isEditor?: boolean;
  /**
   * Set when the host could not build the full configuration (malformed settings,
   * a settings read that threw). The webview shows it instead of waiting forever.
   */
  startupError?: string;
}

// ── Session History ─────────────────────────────────────────────────
/** 0.6.7: a turn's Thinking/Tools record as stored in session history. The
 *  host caps reasoning excerpts (TRACE_THINKING_CAP), tool arguments and
 *  results (TRACE_ARG_CAP / TRACE_RESULT_CAP) and keeps the whole turn under
 *  TRACE_TURN_CAP characters before writing it here. Restored traces render
 *  with thinking collapsed — they are historical context, not live reasoning. */
export interface StoredTurnTrace {
  entries: TraceEntry[];
  /** True when the record was trimmed to fit the per-turn character cap. */
  truncated?: boolean;
}

export interface Session {
  /** ISO timestamp used as unique ID */
  id: string;
  /** Display name (auto-generated from first user message, or user-set) */
  name: string;
  /**
   * Organization this session's work item belongs to. Like `project`, it is
   * display/ownership metadata and NOT part of the persistence key: the session
   * stays listed after a switch, but reopening it must not re-target its work
   * item onto another organization.
   */
  orgId?: string;
  /** ISO date string */
  createdAt: string;
  /**
   * ADO project that was active when the session was created. Display/grouping
   * metadata only — it is deliberately NOT part of the persistence key, so a
   * project switch never orphans the active session.
   */
  project?: string;
  messages: Array<{ role: string; content: string; trace?: StoredTurnTrace }>;
  /** 0.6.5: ADO work item ids this session has processed (drives the
   *  one-work-item-per-session alert + session-history chips). */
  workItemIds?: number[];
  /** Display titles for the ids above (session-history chips). */
  workItemTitles?: Record<string, string>;
}
