// Configuration settings catalog — single source of truth for the Configuration page's settings surface.
// Pure data + types (no React, no vscode bridge), so it lives in src/config/
// where the host-side guard tests import it as real data (R5); the webview
// reaches it through a relative import.
//
// `key` is typed as ConfigSettingKey: a typo'd or un-contributed key is now a
// COMPILE error instead of a silently uneditable row.

import type { ConfigSettingKey } from '../shared/configSchema';

export interface ConfigSection {
  title: string;
  icon: string;
  settings: ConfigSetting[];
  /** Render the model fetch/refresh control under this section. */
  showModelFetcher?: boolean;
  /** Render the vision/tools capability readout under this section. */
  showModelCapabilities?: boolean;
  /** Render the Remote Oversight action buttons (Show QR / Copy URL) under
   *  this section — the settings rows alone cannot reach the console URL. */
  showRemoteActions?: boolean;
  /** Render the enter.ne1.dev sign-in card under this section: the LLM
   *  endpoint/key/model can come from the org portal instead of being typed. */
  showEnterPortal?: boolean;
}

export interface ConfigCategory {
  id: string;
  title: string;
  icon: string;
  sections: ConfigSection[];
  /**
   * Ids of rows the page renders OUTSIDE `sections` (e.g. the per-mode model rows
   * in Advanced). The sidebar badge derives its count from this, so the badge can
   * never disagree with what is actually rendered.
   */
  extraRows?: readonly string[];
}

export interface ConfigSetting {
  key: ConfigSettingKey;
  label: string;
  type: 'string' | 'password' | 'number' | 'boolean' | 'enum' | 'array' | 'mcp' | 'orgs' | 'capOverrides' | 'model' | 'verbosity';
  description: string;
  hint?: string;
  min?: number;
  max?: number;
  options?: string[];
  placeholder?: string;
  /** Legacy single-org path only: hidden while an `organizations` array is in use. */
  legacyOnly?: boolean;
}

/** A per-mode model row shown in the Advanced category. Rendered by the page
 *  from MODE_ROWS (not a ConfigSetting); the sidebar count derives from it via
 *  ConfigCategory.extraRows, so adding a mode updates the badge automatically. */
export interface ModeRow {
  id: string;
  label: string;
  icon: string;
}

export const MODE_ROWS: readonly ModeRow[] = [
  { id: 'inline', label: 'Chat (Inline)', icon: '💬' },
  { id: 'plan', label: 'Plan', icon: '📋' },
  { id: 'act', label: 'Act', icon: '🚀' },
  { id: 'yolo', label: 'YOLO', icon: '⚡' },
];

/** Express Configuration — simplified settings for most users, grouped into
 *  navigable categories in the sidebar. */
export const CATEGORIES: ConfigCategory[] = [
  {
    id: 'connection',
    title: 'Connection',
    icon: '🔌',
    sections: [
      {
        title: 'Azure DevOps',
        icon: '🔵',
        settings: [
          { key: 'organizations', label: 'Organizations', type: 'orgs', description: 'The ONLY list of organizations: the active one is picked per workspace from here. Each entry carries an id — the workspace binding and the per-org PAT are keyed by it, and a label is only ever displayed.' },
          { key: 'adoOrganization', label: 'Organization — legacy single-org', type: 'string', description: 'LEGACY: used ONLY when the Organizations list above is empty. Ignored as soon as the list has an entry.', placeholder: 'mycompany', legacyOnly: true },
          { key: 'adoPat', label: 'Personal Access Token', type: 'password', description: 'ADO PAT with Work Items + Project scope', placeholder: 'vso.work_write' },
          { key: 'adoServerUrl', label: 'Server URL — legacy single-org', type: 'string', description: 'LEGACY: for ADO Server (TFS) on the single-org path only — an Organizations entry uses its own URL or is a cloud org. Leave empty for cloud.', placeholder: 'https://ado.corp.local/tfs/DefaultCollection', legacyOnly: true },
        ],
      },
      {
        title: 'LLM Provider',
        showEnterPortal: true,
        showModelFetcher: true,
        showModelCapabilities: true,
        icon: '🤖',
        settings: [
          { key: 'llmProvider', label: 'Provider', type: 'enum', description: 'LLM API format', options: ['openai', 'anthropic'] },
          { key: 'llmApiUrl', label: 'API URL', type: 'string', description: 'LLM API base URL', placeholder: 'https://api.openai.com/v1' },
          { key: 'llmApiKey', label: 'API Key', type: 'password', description: 'LLM API key', placeholder: 'sk-...' },
          { key: 'llmModel', label: 'Model', type: 'model', description: 'Model name (used for all modes)', placeholder: 'gpt-4o' },
          { key: 'enter.portalUrl', label: 'enter.ne1.dev Portal URL', type: 'string', description: 'Portal origin the sign-in card talks to — change it for a staging or self-hosted copy', placeholder: 'https://enter.ne1.dev' },
        ],
      },
    ],
  },
  {
    id: 'ai-modes',
    title: 'AI & Modes',
    icon: '🤖',
    sections: [
      {
        title: 'Mode',
        icon: '⚡',
        settings: [
          { key: 'mode', label: 'Default Mode', type: 'enum', description: 'Tool-use mode for new conversations', options: ['inline', 'plan', 'act', 'yolo'] },
          { key: 'yolo.pushApproval', label: 'YOLO still asks before pushing', type: 'boolean', description: 'Require approval before code is pushed to the remote repo (push_worktree tool / git push) even in YOLO mode', hint: 'Pushes are hard to undo and reach other people, so they stay gated even under full autonomy. Turn OFF to let YOLO push without asking.' },
        ],
      },
      {
        title: 'Act Mode',
        icon: '🚀',
        settings: [
          { key: 'act.toolBudget', label: 'Iteration budget', type: 'number', description: 'Max agentic loop iterations per chat turn', hint: 'Each iteration is one model round-trip that may run several tool calls in parallel. Recommended: 100+. ADO Code works on large repositories where deep, multi-step work is common — start at 100 and raise it if turns keep hitting the ceiling. Lower = faster stops, higher = more autonomous.', min: 1, max: 1000 },
          { key: 'act.reviewContext', label: 'Review independence', type: 'enum', description: 'What the turn-end review of the diff gets to see', options: ['fresh', 'conversation'], hint: 'fresh (default): the reviewer sees only the task and the diff, so it cannot defend a choice it made earlier. conversation: replay the whole turn — the behaviour before reviewer independence.' },
          { key: 'act.maxRunTokens', label: 'Tokens per turn', type: 'number', description: 'Ceiling on the estimated tokens one chat turn may spend', hint: '0 = no ceiling (default). The iteration budget bounds round-trips, not cost — this bounds cost. A turn that crosses it stops before its next model round-trip and closes with a summary; the next turn gets a fresh budget. The count is a local estimate, not provider billing.', min: 0 },
          { key: 'act.maxRunSeconds', label: 'Seconds per turn', type: 'number', description: 'Ceiling on the wall-clock seconds one chat turn may run', hint: '0 = no ceiling (default). Checked before each model round-trip, so a turn that has been running too long closes with a summary of what it did rather than continuing.', min: 0 },
          { key: 'act.reviewModel', label: 'Reviewer model', type: 'string', description: 'Model that answers the turn-end review (empty = the model that ran the turn)', hint: 'Runs on the same endpoint and API key. A cheaper or different model reviews more objectively — the model that wrote the change agrees with itself.', placeholder: 'e.g. gpt-4o-mini' },
          { key: 'act.terminalAllowlist', label: 'Terminal allowlist', type: 'array', description: 'Allowed commands in act mode (supports wildcards, e.g. "git *", "npm run *")', hint: 'Entries are matched token-by-token, so they are safe from shell operators. A trailing * matches any remaining tokens: "git *" allows every git subcommand, "git push *" only pushes. Commands not matching any entry ask for approval.' },
            { key: 'tools.lazySchemas', label: 'Load tool schemas lazily', type: 'boolean', description: 'Advertise the non-core tool groups by name only and promote them on demand through load_tool_schemas', hint: 'Sends fewer tool schemas on every request (measured: 33 tools / 5,438 schema tokens per request -> 14 tools / 2,788). Turn it off to advertise every tool in full again; mode gating and consent are unchanged either way.' },
            { key: 'tools.queryWorkspace', label: 'Enable the query_workspace script tool', type: 'boolean', description: 'Let the model run one small read-only JavaScript program over the workspace (grep, readFile, listFiles) instead of many read/search round-trips', hint: 'The program runs in a child process with no filesystem, module or network access; every path is confined to the workspace root and resolved in the extension host, read-only. Turn it off to remove the tool (schema, promotion and executor branch) entirely.' },
        ],
      },
      {
        title: 'Chat verbosity',
        icon: '🎚️',
        settings: [
          // Composite row: type 'verbosity' reads/writes all three chat
          // verbosity settings at once; chat.density is only its host key.
          { key: 'chat.density', label: 'Verbosity', type: 'verbosity', description: 'One dial for how much the chat narrates: Verbose keeps the reasoning text and tool cards, Minimal strips down to answers only', hint: 'Verbose: thinking + tool cards + roomy spacing. Standard: tool cards, no reasoning text. Compact: tool cards, tighter spacing. Minimal: answers only. A hand-tuned combination shows up as “Custom”. Thinking text and tool cards stay individually editable under Advanced; density lives here in settings.json.' },
        ],
      },
      {
        title: 'Chat',
        icon: '💬',
        settings: [
          { key: 'chat.inputWhileBusy', label: 'Message while AI is busy', type: 'enum', options: ['steer', 'queue'], description: 'What happens when you send a message while the AI is still processing: Steer applies it to the current turn immediately, Queue holds it and runs it next', hint: 'Steer interrupts the AI current response so your new message lands right away. Queue waits for the AI to finish, then sends your message automatically. The in-chat send button lets you override this per message.' },
          { key: 'chat.suggestDelegation', label: 'Suggest external agents', type: 'boolean', description: 'Show an action card suggesting a hand-off to an installed external coding agent (claude, codex, gemini, …) when a task suits a separate agent run', hint: 'When ON, the assistant may propose delegating a large or self-contained task to another agent. Nothing runs until you accept the suggestion.' },
        ],
      },
      {
        title: 'Sessions',
        icon: '🕐',
        settings: [
          { key: 'sessions.maxPerProject', label: 'Max sessions per project', type: 'number', description: 'Older sessions auto-pruned beyond this limit' },
        ],
      },
    ],
  },
  {
    id: 'permissions',
    title: 'Permissions',
    icon: '🔐',
    sections: [
      {
        title: 'Consent',
        icon: '🔐',
        settings: [
          { key: 'consent.harmlessAutoApprove', label: 'Auto-approve harmless commands', type: 'boolean', description: 'Run read-only terminal commands (git status/diff/log, npm test, ls, grep, …) immediately, without a consent card or countdown timer', hint: 'When ON, harmless read-only commands like git status, git diff, npm test and ls execute instantly — no approval prompt at all. When OFF, they ask for approval like any other mutating tool. Commands are detected automatically (no shell operators + a known read-only base/subcommand).' },
          { key: 'consent.autoApproveTools', label: 'Auto-approve tools (wildcards)', type: 'array', description: 'Tool names (or patterns) that run without a consent prompt', hint: 'Enter tool names like edit_file, or patterns with * and ? — e.g. "read_*" auto-approves read_file and read_workspace_memory, "get_*" auto-approves all get_* tools. Tools matching here skip the consent card in inline and act modes (plan mode still stays read-only). Terminal commands: "run_terminal_command" or "run_*" auto-approves ALL shell commands — treat that like yolo mode.' },
        ],
      },
    ],
  },
  {
    id: 'remote',
    title: 'Remote Oversight',
    icon: '📱',
    sections: [
      {
        title: 'Phone console',
        icon: '📱',
        showRemoteActions: true,
        settings: [
          { key: 'remote.enabled', label: 'Enable remote oversight', type: 'boolean', description: 'Serve the phone console for agent oversight on this machine', hint: 'Off stops the server and any tunnel. Same switch as the status-bar item and “ADO Code: Toggle Remote Access”.' },
          { key: 'remote.bind', label: 'Bind address', type: 'enum', options: ['loopback', 'all'], description: 'Which interfaces the console listens on — loopback is the safe default, all exposes it to your LAN' },
          { key: 'remote.port', label: 'Port', type: 'number', min: 0, max: 65535, description: 'Port for the console — 0 lets the OS pick a free one' },
          { key: 'remote.tunnel', label: 'Tunnel', type: 'enum', options: ['none', 'cloudflared', 'custom'], description: 'How to expose the console to the internet — cloudflared must be on PATH, custom runs your own command' },
          { key: 'remote.tunnelCommand', label: 'Custom tunnel command', type: 'string', description: 'Command template used when the tunnel is custom — {port} is replaced with the console port' },
          { key: 'remote.tunnelUrlPattern', label: 'Tunnel URL pattern', type: 'string', description: 'Regex used to scrape the public URL out of tunnel output — empty uses the built-in patterns' },
        ],
      },
    ],
  },
  {
    id: 'workflow',
    title: 'Workflow',
    icon: '🛠️',
    sections: [
      {
        title: 'Git',
        icon: '🌿',
        settings: [
          { key: 'git.requireGitRepo', label: 'Require Git repo', type: 'boolean', description: 'Block task pickup when not in a git repo' },
          { key: 'git.createBranchOnTaskStart', label: 'Create branch on task start', type: 'boolean', description: 'Auto-create feature/ADO-<id> branch' },
          { key: 'git.requireCleanTree', label: 'Require clean tree', type: 'boolean', description: 'Warn on branch switch with uncommitted changes' },
          { key: 'git.prOnCompletion', label: 'PR on completion', type: 'boolean', description: 'Offer to push + create PR via gh on task done' },
          { key: 'git.protectedBranches', label: 'Protected PR targets', type: 'array', description: 'Branches create_pull_request must never target (comma-separated)' },
        ],
      },
      {
        title: 'Changelog',
        icon: '📝',
        settings: [
          { key: 'changelog.enabled', label: 'Enabled', type: 'boolean', description: 'Update CHANGELOG.md on task completion' },
          { key: 'changelog.autoCommit', label: 'Auto-commit', type: 'boolean', description: 'Commit CHANGELOG.md automatically' },
          { key: 'changelog.postToAdo', label: 'Post to ADO', type: 'boolean', description: 'Add changelog entry as ADO comment' },
        ],
      },
      {
        title: 'Work Items',
        icon: '📋',
        settings: [
          { key: 'ado.clarificationState', label: 'Clarification state', type: 'string', description: 'State to set when clarification is requested', placeholder: 'Blocked' },
          { key: 'ado.warnOnSparseTask', label: 'Warn on sparse tasks', type: 'boolean', description: 'Warn before starting tasks with no description or AC' },
        ],
      },
      {
        title: 'Workspace',
        icon: '🛡',
        settings: [
          { key: 'ignore.dotAdoCode', label: 'Keep .ado-code out of version control', type: 'boolean', description: 'Auto-add .ado-code to .gitignore / .dockerignore (prompts once per workspace; "Skip" is remembered)' },
        ],
      },
      {
        title: 'Understanding',
        icon: '🧠',
        settings: [
          { key: 'understanding.enabled', label: 'Cache repository understanding', type: 'boolean', description: 'Cache repository + work-item understanding in .ado-code/understanding/ and inject it into chat sessions and delegated-agent prompts (so new sessions and agents start from prior knowledge)' },
          { key: 'understanding.agentsMdSync', label: 'Sync AGENTS.md with understanding', type: 'boolean', description: 'Keep AGENTS.md in sync with the repository understanding: generate one when missing, and refresh its generated sections when understanding changes', hint: 'ADO Code rewrites only the managed sections of AGENTS.md on sync; edits you make anywhere else in the file are preserved.' },
          { key: 'understanding.maxEntries', label: 'Cached work items to keep', type: 'number', min: 1, description: 'Maximum work-item understanding entries kept in .ado-code/understanding/. Beyond this cap the least-recently-used entries are evicted; repo.md and knowledge.md are always kept.' },
          { key: 'understanding.autoSummarize', label: 'Auto-generate LLM repo summary', type: 'boolean', description: 'Generate an LLM repository summary automatically when the repo changes (new branch/commit, edited AGENTS.md/package.json/README). Uses one model call per change. Refresh manually anytime via "ADO Code: Refresh Repository Understanding".' },
        ],
      },
      {
        title: 'Memory',
        icon: '💾',
        settings: [
          { key: 'memory.maxTotalChars', label: 'Max injected memory (chars)', type: 'number', min: 200, description: 'Total characters of user + workspace memory injected into one prompt, header and footer included. Anything beyond the budget is dropped and reported on one pointer line, so memory never crowds out the task.', hint: 'User memory is injected first; workspace memory gets whatever budget is left.' },
          { key: 'memory.maxEntries', label: 'Max memory entries injected', type: 'number', min: 1, description: 'How many memory entries may be rendered in the injected digest. Leftover entries are reported as plus N more entries — call list_workspace_memory, and that tool still returns everything untruncated.' },
          { key: 'memory.maxCharsPerEntry', label: 'Max memory entry (chars)', type: 'number', min: 40, description: 'Longest single memory entry, in the injected digest and on write. write_workspace_memory / set_memory calls above it are rejected with a clear error instead of being stored.' },
        ],
      },
      {
        title: 'Artifacts & cleanup',
        icon: '🧹',
        settings: [
          { key: 'artifacts.enabled', label: 'Prune artifacts automatically', type: 'boolean', description: 'Delete generated artifacts in .ado-code (work-item caches, delegated run output, leftover drafts) once a day on activation. Turning this off stops all automatic deletion; the Compact Artifacts command still works on demand.' },
          { key: 'artifacts.retentionDays', label: 'Retention (days)', type: 'number', min: 1, description: 'Maximum age in days for prunable artifacts. The newest artifact of every kind is always kept, so an in-use work item never loses its cache.' },
          { key: 'artifacts.maxFilesPerKind', label: 'Max files per kind', type: 'number', min: 1, description: 'Maximum generated files kept per artifact kind (work-item caches, run output, drafts). Files beyond this count are removed oldest-first.' },
        ],
      },
    ],
  },
  {
    id: 'integrations',
    title: 'Integrations',
    icon: '🧩',
    sections: [
      {
        title: 'Agents',
        icon: '🧑‍💻',
        settings: [
          { key: 'agents.enabled', label: 'Enabled agents', type: 'array', description: 'Which agents may be delegated to' },
          { key: 'agents.verifyCommand', label: 'Verify command', type: 'string', description: 'Shell command run after an agent finishes. Off by default; point it at the cheap test tier (e.g. npm run test:changed) - a full suite here pays minutes and its whole log in tokens on every run', placeholder: 'npm run test:changed', hint: 'Tiered testing: tier 1 compile/type-check on every edit, tier 2 the targeted subset while iterating, tier 3 the full suite before merge, tier 4 host/e2e on request. Tier 2 is the cheap and quiet default; test output is billed to you in tokens.' },
          { key: 'agents.autoSelect', label: 'Default agent', type: 'enum', description: 'Default agent when none specified', options: ['', 'claude', 'codex', 'opencode', 'hermes', 'pi', 'openclaw', 'aider', 'gemini', 'cursor-agent', 'dsh'] },
          { key: 'agents.requireWorkItem', label: 'Require a work item to delegate', type: 'boolean', description: 'Require an active Azure DevOps work item before delegating to an external agent', hint: 'Off by default — delegation also works from the prompt alone, with no work item or project selected, and makes no ADO call. Turn ON to restore the legacy "select a work item first" guard.' },
          { key: 'agents.autoCompleteChildren', label: 'Auto-complete child items', type: 'boolean', description: 'After a delegated agent run on a parent work item succeeds, transition its children to their terminal state from the Delivery Report (Task/Bug → Closed, Story/Feature/Epic → Done)', hint: 'Off by default. When ON, children the Delivery Report marks DONE are closed automatically after a successful run.' },
          { key: 'agents.progressView', label: 'Agent progress view', type: 'enum', options: ['chat', 'editor'], description: 'Where to show a delegated agent run progress: in the chat transcript, or in a dedicated editor tab', hint: 'Chat keeps everything in one place and updates the run card in the chat. Editor opens a separate tab that streams live while the chat stays usable.' },
          { key: 'agents.autoReview', label: 'Auto-review agent changes', type: 'boolean', description: 'Automatically review agent changes via LLM when a run completes' },
        ],
      },
      {
        title: 'Skills',
        icon: '🧩',
        settings: [
          { key: 'skillRegistryUrls', label: 'Skill registry URLs', type: 'array', description: 'Additional skill registry URLs to fetch skills from (TSV rows: slug, url, description)', hint: 'One registry URL per line, or paste several separated by commas. The built-in UI Skills registry is always included.' },
          { key: 'skills.maxInjectedChars', label: 'Max injected skill chars', type: 'number', description: 'How much of a SKILL.md may be injected into the prompt', hint: 'Skills over this ceiling inject their head plus an outline of the remaining sections and the sub-files they reference, so the model can load only what it needs. Default 4000.', min: 200 },
        ],
      },
      {
        title: 'MCP Servers',
        icon: '🔌',
        settings: [
          { key: 'mcp.sampling.enabled', label: 'Allow MCP sampling', type: 'boolean', description: 'Let MCP servers ask the configured model to complete a prompt (the MCP sampling capability)', hint: 'Off by default — those requests spend your model quota on the server\'s behalf. Each server asks once per session before its first request. Elicitation (form input) and roots (workspace folders) are always available.' },
          { key: 'mcp.servers', label: 'Server configurations', type: 'mcp', description: 'Model Context Protocol server connections — each server exposes tools the AI can use' },
        ],
      },
    ],
  },
];

/** Advanced Configuration — gated by the Advanced toggle in the sidebar.
 *  Per-Mode Model Configuration is special-cased in the render (it needs the
 *  ModeModelConfig components); its rows come from MODE_ROWS, so the sidebar
 *  count is derived from ADVANCED_CATEGORY.extraRows rather than hand-counted. */
export const ADVANCED_CATEGORY: ConfigCategory = {
  id: 'advanced',
  title: 'Advanced',
  icon: '⚙️',
  extraRows: MODE_ROWS.map(m => m.id),
  sections: [
    {
      title: 'Model Capability Overrides',
      icon: '🧠',
      settings: [
        { key: 'llm.capabilityOverrides', label: 'Capability overrides', type: 'capOverrides', description: 'Per-model vision / tool-calling declarations for models the auto-detection gets wrong', hint: 'Add a row per model id. Leaving a toggle unchecked keeps the auto-detected value.' },
      ],
    },
    {
      title: 'Model & Counting',
      showModelFetcher: true,
      icon: '🔢',
      settings: [
        { key: 'llm.choiceDetectionModel', label: 'Choice detection model', type: 'model', description: 'Optional cheaper model for AI choice-prompt detection (empty = use the main model)', placeholder: 'e.g. gpt-4o-mini, claude-haiku; type "off" to disable' },
        { key: 'llm.useNativeTokenCounting', label: 'Native token counting', type: 'boolean', description: 'Use provider-native token counting (Anthropic count_tokens; OpenAI-compatible via usage.prompt_tokens) for status-bar accuracy' },
      ],
    },
    {
      title: 'Chat verbosity — fine-grained',
      icon: '🎚️',
      settings: [
        { key: 'chat.showThinking', label: 'Show AI thinking', type: 'boolean', description: "Display the model's thinking/reasoning text while it processes (o1/o3 reasoning, Claude extended thinking)", hint: "The Verbosity dial in the Chat section sets this as well — edit here to hand-tune. When enabled, the model's internal reasoning appears inline as quiet, de-emphasized text while it streams. Only works with models that return thinking tokens (o1, o3, Claude with extended thinking). Has no effect on models that don't support it." },
        { key: 'chat.showToolCalls', label: 'Show tool calls in chat', type: 'boolean', description: 'Display tool calls as live cards in the chat while the AI works (running → completed, with arguments and results)', hint: "The Verbosity dial in the Chat section sets this as well — edit here to hand-tune. When enabled, every tool the AI runs appears as a card that flips from running to completed. Turn it off to keep tool details out of the chat — you'll still see a subtle '…' indicator while the AI works, and the tools still run normally." },
      ],
    },
  ],
};
