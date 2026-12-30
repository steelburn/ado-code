import * as vscode from 'vscode';
import { DEFAULT_MAX_ITERATIONS } from '../shared/agenticLimits';
import { DEFAULT_CHAT_DENSITY, normalizeDensity, type ChatDensity } from '../shared/chatDensity';
import { SECRET_KEYS, SECRET_SETTING_KEYS, requireSecretCache, secretValue } from './secretStore';

export type LlmProvider = 'openai' | 'anthropic';

export interface AdoCodeSettings {
  organizations: Array<{ name: string; url: string; project: string; pat?: string }>;
  adoOrganization: string;
  adoProject: string;
  adoServerUrl: string;
  adoPat: string;
  llmProvider: LlmProvider;
  llmApiUrl: string;
  llmApiKey: string;
  llmModel: string;
  /** Optional cheaper model for AI choice-prompt detection ('' = main model). */
  llmChoiceDetectionModel: string;
  /** Per-model capability overrides — user knowledge beats heuristics. */
  llmCapabilityOverrides: Array<{ model: string; vision?: boolean; tools?: boolean }>;
  /** Enable Advanced Configuration mode (per-mode model + reasoning effort). */
  advancedConfig: boolean;
  /** Per-mode model overrides — keys: inline, plan, act, yolo. */
  llmModeConfigs: Record<string, { model: string }>;
  /** Per-mode reasoning effort — keys: inline, plan, act, yolo; values: low, medium, high. */
  llmModeReasoningEffort: Record<string, string>;
  mode: 'inline' | 'plan' | 'act';
  /** Max agentic loop iterations per chat turn (config key 'act.toolBudget' — legacy name kept). */
  actMaxIterations: number;
  /** Ceiling on the estimated tokens ONE turn may spend (0 = no ceiling). */
  actMaxRunTokens: number;
  /** Ceiling on the wall-clock seconds ONE turn may run (0 = no ceiling). */
  actMaxRunSeconds: number;
  actTerminalAllowlist: string[];
  gitRequireGitRepo: boolean;
  gitCreateBranchOnTaskStart: boolean;
  gitRequireCleanTree: boolean;
  gitPrOnCompletion: boolean;
  /** Branches create_pull_request must never target (default main/master). */
  gitProtectedBranches: string[];
  changelogEnabled: boolean;
  changelogAutoCommit: boolean;
  changelogPostToAdo: boolean;
  adoClarificationState: string;
  adoWarnOnSparseTask: boolean;
  ignoreDotAdoCode: boolean;
  /** Advertise only the core tool schemas per request; load_tool_schemas promotes the rest. */
  lazyToolSchemas: boolean;
  /** Expose the read-only query_workspace script tool (model-written JS over the workspace). */
  queryWorkspace: boolean;
  agentsAutoReview: boolean;
  /** Auto-approve harmless (read-only) terminal commands — immediately, with NO consent card or countdown timer. */
  consentHarmlessAutoApprove: boolean;
  /** Tool-name glob patterns auto-approved without a consent prompt (e.g. "read_*", "get_*"). */
  consentAutoApproveTools: string[];
  /** YOLO mode still requires approval before pushing to the remote repo (push_worktree / git push). */
  yoloPushApproval: boolean;
  chatShowThinking: boolean;
  /** Where the turn-end review gets its context; `fresh` sees only task + diff. */
  reviewContext: 'fresh' | 'conversation';
  /** Model for the review round-trip ('' = the turn's own model). */
  reviewModel: string;
  /** Hide the live tool-call cards in the chat (running/completed cards still execute normally). */
  chatShowToolCalls: boolean;
  /** Chat density — how much per-turn chrome (tool activity, reasoning, summary) to render. */
  chatDensity: ChatDensity;
  /** Default behavior when the user sends a message while the AI is processing: 'steer' redirects the current turn, 'queue' holds it until the turn finishes. */
  chatInputWhileBusy: 'steer' | 'queue';
  /** Whether the AI may propose delegating work to an external coding agent. */
  chatSuggestDelegation: boolean;
  /** Use provider-native token counting (Anthropic count_tokens; OpenAI-compatible via usage.prompt_tokens) for status-bar accuracy. */
  useNativeTokenCounting: boolean;
  /** Cache repository + work-item understanding in .ado-code/understanding/ and inject it into chat + agent handoffs. */
  understandingEnabled: boolean;
  /** Regenerate the LLM repository summary automatically when the repo fingerprint changes. */
  understandingAutoSummarize: boolean;
  /** Offer to generate AGENTS.md when missing and update it when the repository understanding shows it outdated. */
  agentsMdSync: boolean;
}

/**
 * Settings are user-writable JSON: a hand-edited array setting can arrive as an
 * object or a string. `.find()`/`.map()` on that throws — and the throw surfaced
 * while the webview configuration was being built, i.e. before the chat view had
 * received its first `config` message, which left it on its startup spinner with
 * no error and no way out. Coerce here; never throw over a malformed setting.
 */
function asArray<T>(value: T[]): T[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The organization list with each PAT pulled from VS Code's secret storage.
 * `organizations` settings keep name/url/project only — the per-org PAT lives
 * under `adoCode.orgPat.<name>` (see config/secretStore.ts), so a settings file
 * that gets committed carries no credential. Migration clears any `pat` left in
 * settings; it is deliberately not read here, so a stale value cannot shadow the
 * real credential.
 */
function withOrgPats(
  orgs: Array<{ name: string; url: string; project: string }>
): Array<{ name: string; url: string; project: string; pat?: string }> {
  return orgs.map(org => {
    const pat = secretValue(SECRET_KEYS.orgPat(org?.name ?? ''));
    const base = { name: org?.name ?? '', url: org?.url ?? '', project: org?.project ?? '' };
    return pat ? { ...base, pat } : base;
  });
}

export function getSettings(): AdoCodeSettings {
  const config = vscode.workspace.getConfiguration('adoCode');
  const llmProvider = config.get<LlmProvider>('llmProvider', 'openai');
  return {
    organizations: withOrgPats(asArray(config.get<Array<{ name: string; url: string; project: string }>>('organizations', []))),
    adoOrganization: config.get<string>('adoOrganization', ''),
    adoProject: config.get<string>('adoProject', ''),
    adoServerUrl: config.get<string>('adoServerUrl', ''),
    adoPat: secretValue(SECRET_KEYS.adoPat),
    llmProvider,
    llmApiUrl: config.get<string>('llmApiUrl', 'https://api.openai.com/v1'),
    llmApiKey: secretValue(SECRET_KEYS.llmApiKey),
    llmModel: config.get<string>('llmModel', 'gpt-4o'),
    llmChoiceDetectionModel: config.get<string>('llm.choiceDetectionModel', ''),
    llmCapabilityOverrides: asArray(config.get<Array<{ model: string; vision?: boolean; tools?: boolean }>>('llm.capabilityOverrides', [])),
    advancedConfig: config.get<boolean>('advancedConfig', false),
    llmModeConfigs: config.get<Record<string, { model: string }>>('llm.modeConfigs', {}),
    llmModeReasoningEffort: config.get<Record<string, string>>('llm.modeReasoningEffort', {}),
    mode: config.get<'inline' | 'plan' | 'act'>('mode', 'inline'),
    actMaxIterations: config.get<number>('act.toolBudget', DEFAULT_MAX_ITERATIONS),
    actMaxRunTokens: nonNegative(config.get<unknown>('act.maxRunTokens', 0)),
    actMaxRunSeconds: nonNegative(config.get<unknown>('act.maxRunSeconds', 0)),
    actTerminalAllowlist: config.get<string[]>('act.terminalAllowlist', ['npm test', 'npm run lint', 'git diff', 'git status']),
    gitRequireGitRepo: config.get<boolean>('git.requireGitRepo', true),
    gitCreateBranchOnTaskStart: config.get<boolean>('git.createBranchOnTaskStart', true),
    gitRequireCleanTree: config.get<boolean>('git.requireCleanTree', false),
    gitPrOnCompletion: config.get<boolean>('git.prOnCompletion', false),
    gitProtectedBranches: config.get<string[]>('git.protectedBranches', ['main', 'master']),
    changelogEnabled: config.get<boolean>('changelog.enabled', true),
    changelogAutoCommit: config.get<boolean>('changelog.autoCommit', true),
    changelogPostToAdo: config.get<boolean>('changelog.postToAdo', true),
    adoClarificationState: config.get<string>('ado.clarificationState', 'Blocked'),
    adoWarnOnSparseTask: config.get<boolean>('ado.warnOnSparseTask', true),
    ignoreDotAdoCode: config.get<boolean>('ignore.dotAdoCode', true),
    lazyToolSchemas: config.get<boolean>('tools.lazySchemas', true),
    queryWorkspace: config.get<boolean>('tools.queryWorkspace', true),
    agentsAutoReview: config.get<boolean>('agents.autoReview', true),
    consentHarmlessAutoApprove: config.get<boolean>('consent.harmlessAutoApprove', false),
    consentAutoApproveTools: config.get<string[]>('consent.autoApproveTools', []),
    yoloPushApproval: config.get<boolean>('yolo.pushApproval', true),
    chatShowThinking: config.get<boolean>('chat.showThinking', true),
    reviewContext: config.get<string>('act.reviewContext', 'fresh') === 'conversation' ? 'conversation' : 'fresh',
    reviewModel: (config.get<string>('act.reviewModel', '') ?? '').trim(),
    chatDensity: normalizeDensity(config.get<string>('chat.density', DEFAULT_CHAT_DENSITY)),
    chatShowToolCalls: config.get<boolean>('chat.showToolCalls', true),
    chatInputWhileBusy: config.get<'steer' | 'queue'>('chat.inputWhileBusy', 'steer'),
    chatSuggestDelegation: config.get<boolean>('chat.suggestDelegation', true),
    // A1: the DECLARED default is false; the host additionally forces native
    // counting ON for Anthropic (its /count_tokens endpoint is free), so this
    // setting only matters as an explicit opt-in for OpenAI-compatible
    // gateways that bill a tiny request per count.
    useNativeTokenCounting: config.get<boolean>('llm.useNativeTokenCounting', false),
    understandingEnabled: config.get<boolean>('understanding.enabled', true),
    understandingAutoSummarize: config.get<boolean>('understanding.autoSummarize', true),
    agentsMdSync: config.get<boolean>('understanding.agentsMdSync', true),
  };
}

/** Select which configured organization is active for this workspace. */
export async function selectActiveOrganization(context: vscode.ExtensionContext): Promise<void> {
  const settings = getSettings();
  if (settings.organizations.length === 0) return;
  const current = getActiveOrg(context, settings);
  const pick = await vscode.window.showQuickPick(
    settings.organizations.map(o => ({ label: o.name, description: o.project, detail: o.url })),
    { placeHolder: `Active org: ${current?.name ?? 'none'}`, ignoreFocusOut: true }
  );
  if (!pick) return;
  const org = settings.organizations.find(o => o.name === pick.label);
  if (!org) return;
  // Persist BOTH the org name and its default project so createServices
  // (Task 8) reads consistent values.
  await context.workspaceState.update('adoCode.activeOrgName', org.name);
  await context.workspaceState.update('adoCode.activeProject', org.project);
}

/** Resolve the ACTIVE org + project (workspaceState first, settings fallback).
 * Only NON-EMPTY workspaceState bindings win: an empty or stale stored value
 * (e.g. a wizard save that stored '' for adoProject, or an org-switch binding
 * from before a Configuration-page save) must never shadow the settings that
 * the Configuration page / setup wizard just wrote — otherwise PAT/org/project
 * updates silently stop taking effect and ADO gates fail with "configure
 * organization, project and PAT first". */
export function getActiveOrg(context: vscode.ExtensionContext, settings: AdoCodeSettings): { name: string; project: string; url: string; pat: string } {
  // Defensive: workspaceState may be undefined in test environments.
  const ws = context.workspaceState;
  const storedName = ws?.get<string>('adoCode.activeOrgName') || '';
  const storedProject = ws?.get<string>('adoCode.activeProject') || '';
  const name = storedName || settings.adoOrganization;
  const project = storedProject || settings.adoProject;
  const configured = settings.organizations.find(o => o.name === name);
  return {
    name,
    project,
    // C10: per-org URL wins; fall back to global server URL / cloud.
    // H-4 fix: the cloud fallback MUST use the ACTIVE org name, not the
    // settings default — getActiveOrgBaseUrl(settings, name).
    url: configured?.url || getActiveOrgBaseUrl(settings, name),
    pat: configured?.pat || settings.adoPat,
  };
}

/** Resolve the ACTIVE org base URL: per-org configured URL wins (getActiveOrg),
 * else global adoServerUrl (on-prem, Q2), else cloud from the ACTIVE org name
 * (H-4: pass the active name explicitly — settings.adoOrganization may be stale). */
export function getActiveOrgBaseUrl(settings: AdoCodeSettings, activeName?: string): string {
  if (settings.adoServerUrl) return settings.adoServerUrl;
  return `https://dev.azure.com/${activeName ?? settings.adoOrganization}`;
}

/** Build an LlmConfig from current settings (Task 13). */
export function llmConfigFromSettings(mode?: string): any {
  const s = getSettings();
  // In advanced mode, resolve per-mode model override
  let model = s.llmModel;
  let reasoningEffort: string | undefined;
  if (s.advancedConfig && mode && s.llmModeConfigs[mode]?.model) {
    model = s.llmModeConfigs[mode].model;
  }
  if (s.advancedConfig && mode && s.llmModeReasoningEffort[mode]) {
    reasoningEffort = s.llmModeReasoningEffort[mode];
  }
  return {
    provider: s.llmProvider,
    apiUrl: s.llmApiUrl,
    apiKey: s.llmApiKey,
    model,
    reasoningEffort,
  };
}

/**
 * Determine the configuration target (WorkspaceFolder, Workspace, or Global) for a setting.
 * If the setting is currently set in workspace folder settings or workspace settings,
 * the matching scope is chosen so that updates are not shadowed.
 */
export function targetForSetting(cfg: vscode.WorkspaceConfiguration, key: string): vscode.ConfigurationTarget {
  const inspected = typeof cfg.inspect === 'function' ? cfg.inspect(key) : undefined;
  if (inspected?.workspaceFolderValue !== undefined) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  if (inspected?.workspaceValue !== undefined) {
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

/**
 * Update a setting at the scope where it is currently defined (Workspace/Folder),
 * defaulting to Global if not overridden at workspace level.
 */
export async function updateSettingRespectingScope(
  cfg: vscode.WorkspaceConfiguration,
  key: string,
  value: any
): Promise<void> {
  if (SECRET_SETTING_KEYS[key]) {
    throw new Error(
      `adoCode.${key} is a credential: secrets are stored in SecretStorage; use SecretCache (config/secretStore.ts) instead of writing the setting`
    );
  }
  const target = targetForSetting(cfg, key);
  await cfg.update(key, value, target);
}

/** An entry of the `adoCode.organizations` setting, including the legacy `pat`. */
interface OrganizationEntry {
  name: string;
  url: string;
  project: string;
  pat?: string;
}

/**
 * The write path every settings producer uses: the Configuration page
 * (`saveConfig`), the Setup Wizard, the enter-portal sign-in and the commands.
 *
 * Credentials go to VS Code's secret storage — `adoPat`, `llmApiKey` and each
 * `organizations[].pat` — and everything else is written as a setting at the
 * scope that owns it. A blank credential is "unchanged", never "clear": the page
 * cannot show a stored secret, so an empty field is the user saying nothing.
 * (That rule used to live only in the wizard; it now holds for every writer.)
 */
export async function persistSetting(
  cfg: vscode.WorkspaceConfiguration,
  key: string,
  value: unknown
): Promise<void> {
  const secretKey = SECRET_SETTING_KEYS[key];
  if (secretKey) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '') return;
    await requireSecretCache().set(secretKey, text);
    return;
  }
  if (key === 'organizations') {
    await persistOrganizations(cfg, value);
    return;
  }
  await updateSettingRespectingScope(cfg, key, value);
}

/**
 * `organizations` keeps name/url/project in settings; each `pat` moves to
 * `adoCode.orgPat.<name>`. Removing an organization deletes its secret as well
 * — SecretStorage cannot be enumerated, so the deletion has to be driven from
 * the one place that knows the organization is gone.
 */
async function persistOrganizations(cfg: vscode.WorkspaceConfiguration, value: unknown): Promise<void> {
  const cache = requireSecretCache();
  const incoming = asArray(value as OrganizationEntry[]).filter(
    (org): org is OrganizationEntry => Boolean(org) && typeof org === 'object'
  );
  const previous = asArray(cfg.get<OrganizationEntry[]>('organizations', []));
  const stripped: Array<{ name: string; url: string; project: string }> = [];
  for (const org of incoming) {
    const pat = typeof org.pat === 'string' ? org.pat.trim() : '';
    if (pat) await cache.set(SECRET_KEYS.orgPat(org.name), pat);
    stripped.push({ name: org.name, url: org.url, project: org.project });
  }
  const keep = new Set(stripped.map(org => org.name));
  for (const org of previous) {
    if (!org?.name || keep.has(org.name)) continue;
    if (cache.get(SECRET_KEYS.orgPat(org.name))) {
      await cache.delete(SECRET_KEYS.orgPat(org.name));
    }
  }
  await updateSettingRespectingScope(cfg, 'organizations', stripped);
}

/**
 * VS Code only accepts a write for a setting that the *running window* has in
 * its configuration registry. Installing an extension update while the window
 * stays open replaces the bundle on disk but not that registry: the new code —
 * and the Configuration page it serves — knows settings the window does not, so
 * every write to one of them is rejected with
 *
 *   Unable to write to User Settings because adoCode.<key> is not a registered
 *   configuration.
 *
 * Only a window reload re-reads the contributed manifest, so the honest answer
 * is to ask for the reload instead of retrying the write.
 */
export const STALE_SETTINGS_MANIFEST_HINT =
  'ADO Code settings added by the update are not registered in this window yet. Reload the window, then save again.';

const UNREGISTERED_SETTING_PATTERN = /is not a registered configuration/i;

/**
 * A configured number, clamped to a ceiling of "off" for anything unusable:
 * a ceiling of 0 disables the check, so a malformed value can never turn a
 * turn into a zero-budget run.
 */
function nonNegative(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** True when a settings write was refused because the window's registry is stale. */
export function isUnregisteredSettingError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return UNREGISTERED_SETTING_PATTERN.test(message);
}

