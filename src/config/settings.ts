import * as vscode from 'vscode';
import { DEFAULT_MAX_ITERATIONS } from '../shared/agenticLimits';
import { DEFAULT_CHAT_DENSITY, normalizeDensity, type ChatDensity } from '../shared/chatDensity';
import { SECRET_KEYS, SECRET_SETTING_KEYS, requireSecretCache, secretValue } from './secretStore';
import {
  ADO_CLOUD_HOST,
  deriveOrgId,
  isCloudHost,
  normalizeOrganizations,
  resolveOrganizationUrl,
  type OrganizationEntry,
  type ResolvedOrganization,
} from './orgIdentity';
import { logger } from '../services/logger';

export type LlmProvider = 'openai' | 'anthropic';

export interface AdoCodeSettings {
  /** The configured organizations. `id` is the identity, `name` only a label. */
  organizations: OrganizationEntry[];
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
function withOrgPats(raw: OrganizationEntry[]): ResolvedOrganization[] {
  const { organizations } = normalizeOrganizations(raw, warnOrgOnce);
  return organizations.map(org => {
    const pat = secretValue(SECRET_KEYS.orgPat(org.id));
    const base: ResolvedOrganization = {
      id: org.id,
      name: org.name ?? '',
      url: org.url ?? '',
      project: org.project ?? '',
    };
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

// ── Organization identity ──────────────────────────────────────────────

/** Workspace-state key of the org+project binding — ONE object, ONE write. */
export const ACTIVE_ORG_BINDING_KEY = 'adoCode.activeOrgBinding';
/** Pre-id binding keys: migrated to the binding once, then cleared. */
export const LEGACY_ACTIVE_ORG_KEY = 'adoCode.activeOrgName';
export const LEGACY_ACTIVE_PROJECT_KEY = 'adoCode.activeProject';

/** Which organization is active in this workspace — and the project that goes with it. */
export interface ActiveOrgBinding {
  orgId: string;
  project: string;
}

/** What the active organization resolves to, and whether it is usable at all. */
export interface ActiveOrg {
  /** Stable id of the array entry ('' on the legacy single-org path). */
  id: string;
  /** Display label. Never used to build a URL. */
  name: string;
  url: string;
  /** Lowercased host of `url` ('' when nothing resolved). */
  host: string;
  pat: string;
  project: string;
  /** User-facing reason the organization cannot be used — no request is made. */
  error?: string;
  /** The workspace binding names an organization the list no longer has. */
  boundGone: boolean;
  /** No PAT of its own, and the global one may not be sent to its host. */
  missingPat: boolean;
  /** No `organizations` array in use: the legacy `adoOrganization` path. */
  legacy: boolean;
}

const warnedOrgIssues = new Set<string>();
/** A binding that went stale is reported once per activation, not on every read. */
const boundGoneLogged = new Set<string>();

/** Log an organization problem once — the list is read on nearly every call. */
function warnOrgOnce(message: string): void {
  if (warnedOrgIssues.has(message)) return;
  warnedOrgIssues.add(message);
  logger.warn(`[settings] ${message}`);
}

/** Test hook: forget which organization problems were already logged. */
export function resetOrgWarnings(): void {
  warnedOrgIssues.clear();
  boundGoneLogged.clear();
}

/** The organization list as the extension uses it: ids derived, duplicate ids dropped. */
export function organizationList(settings: AdoCodeSettings): ResolvedOrganization[] {
  return normalizeOrganizations(settings.organizations, warnOrgOnce).organizations;
}

/** The workspace's org+project binding, or null when nothing is bound. */
export function readActiveOrgBinding(context: vscode.ExtensionContext): ActiveOrgBinding | null {
  const raw = context.workspaceState?.get<Partial<ActiveOrgBinding>>(ACTIVE_ORG_BINDING_KEY);
  if (!raw || typeof raw !== 'object') return null;
  const orgId = typeof raw.orgId === 'string' ? raw.orgId.trim() : '';
  if (!orgId) return null;
  return { orgId, project: typeof raw.project === 'string' ? raw.project : '' };
}

/** Find an organization by its id — the only identity that counts. */
export function findOrgById(orgs: ResolvedOrganization[], id: string): ResolvedOrganization | undefined {
  const wanted = (id ?? '').trim();
  if (!wanted) return undefined;
  return orgs.find(o => o.id === wanted);
}

/**
 * Find an organization by what a human typed or an older settings file stored:
 * its label, its id or its url. Migration and the settings default only.
 */
export function findOrgByLabelOrUrl(orgs: ResolvedOrganization[], value: string): ResolvedOrganization | undefined {
  const wanted = (value ?? '').trim().toLowerCase();
  if (!wanted) return undefined;
  const byIdOrName = orgs.find(o => o.id === wanted || (o.name ?? '').trim().toLowerCase() === wanted);
  if (byIdOrName) return byIdOrName;
  const trimmedUrl = wanted.replace(/\/+$/, '');
  return orgs.find(o => (o.url ?? '').trim().toLowerCase().replace(/\/+$/, '') === trimmedUrl);
}

/**
 * Build the ActiveOrg for a resolved array entry: URL from the entry itself, and
 * a PAT scoped to ONE host.
 */
function resolveActiveOrg(
  settings: AdoCodeSettings,
  entry: ResolvedOrganization,
  project: string,
): ActiveOrg {
  const resolved = resolveOrganizationUrl(entry, { legacy: false, serverUrl: settings.adoServerUrl });
  const ownPat = (entry.pat ?? '').trim();
  let pat = ownPat;
  let missingPat = false;
  let error = resolved.error;

  if (!pat) {
    // The global PAT was entered for ONE host. It pairs with an array entry only
    // when that entry resolves to the same host — in practice the ADO cloud.
    if (isCloudHost(resolved.host)) pat = settings.adoPat;
    if (!pat.trim()) {
      pat = '';
      missingPat = true;
      error = error
        ?? `no PAT for organization "${entry.name || entry.id}" — the global PAT is only used for `
          + `${ADO_CLOUD_HOST} organizations, not ${resolved.host || 'this host'}. `
          + 'Set a PAT for it in Configuration → Organizations';
    }
  }

  return {
    id: entry.id,
    name: entry.name || entry.id,
    url: resolved.url,
    host: resolved.host,
    pat,
    project,
    error,
    boundGone: false,
    missingPat,
    legacy: false,
  };
}

/**
 * Resolve the ACTIVE organization — identity, url, PAT and project as ONE pair.
 *
 * The organization comes from the array entry named by the workspace binding;
 * the project is the one written WITH that binding, so editing the organization
 * cannot leave the previous organization's project bound. A binding that names
 * an entry the list no longer has is NOT an organization: no URL is built from
 * the dead label and no PAT is paired with it — the caller is told through
 * `boundGone` instead of issuing a request that can only 404.
 *
 * With no `organizations` array in use the legacy `adoOrganization` /
 * `adoProject` / `adoServerUrl` / `adoPat` settings are the whole story.
 */
export function getActiveOrg(
  context: vscode.ExtensionContext,
  settings: AdoCodeSettings,
  bindingOverride?: ActiveOrgBinding | null,
): ActiveOrg {
  const orgs = organizationList(settings);

  // Legacy single-org path: no organization array is in use.
  if (orgs.length === 0) {
    const name = (settings.adoOrganization ?? '').trim();
    const resolved = resolveOrganizationUrl(
      { id: '', name, url: '' },
      { legacy: true, serverUrl: settings.adoServerUrl },
    );
    return {
      id: '',
      name,
      url: resolved.url,
      host: resolved.host,
      pat: settings.adoPat,
      project: settings.adoProject,
      error: resolved.error,
      boundGone: false,
      missingPat: false,
      legacy: true,
    };
  }

  const binding = bindingOverride === undefined ? readActiveOrgBinding(context) : bindingOverride;

  if (binding) {
    const entry = findOrgById(orgs, binding.orgId);
    if (!entry) {
      if (!boundGoneLogged.has(binding.orgId)) {
        boundGoneLogged.add(binding.orgId);
        logger.warn(
          `[settings] the organization this workspace was bound to is no longer configured: `
          + `"${binding.orgId}" — pick one in Configuration → Organizations`,
        );
      }
      return {
        // The dead binding is reported, never resolved: no URL from its label, no PAT.
        id: '',
        name: (settings.adoOrganization ?? '').trim(),
        url: '',
        host: '',
        pat: '',
        project: '',
        error: 'the organization this workspace was bound to is no longer configured — pick one '
          + 'in Configuration → Organizations',
        boundGone: true,
        missingPat: false,
        legacy: false,
      };
    }
    return resolveActiveOrg(settings, entry, binding.project || entry.project);
  }

  // Nothing bound yet: the settings default entry, resolved as a pair as well.
  const preferred = findOrgByLabelOrUrl(orgs, settings.adoOrganization)
    ?? (orgs.length === 1 ? orgs[0] : undefined);
  if (preferred) return resolveActiveOrg(settings, preferred, settings.adoProject || preferred.project);

  return {
    id: '',
    name: (settings.adoOrganization ?? '').trim(),
    url: '',
    host: '',
    pat: '',
    project: settings.adoProject,
    error: 'no organization is active in this workspace — pick one in Configuration → Organizations',
    boundGone: false,
    missingPat: false,
    legacy: false,
  };
}

/**
 * Resolve a CANDIDATE organization: one the user is about to choose, not the one
 * this workspace is bound to (the setup wizard validates before it saves).
 *
 * By id the entry is looked up in the configured list; by label it is matched
 * against that list (name, id, url). A name that matches nothing is the wizard's
 * "add another" escape hatch: a new CLOUD organization whose id is derived from
 * the name — refused when the name is not a slug, instead of being spliced into
 * a URL. The result carries the resolved url, so no caller ever builds one from
 * what the user typed.
 */
export function resolveOrganizationCandidate(
  context: vscode.ExtensionContext,
  settings: AdoCodeSettings,
  candidate: { organizationId?: string; organization?: string; pat?: string },
): ActiveOrg {
  const orgs = organizationList(settings);
  const typed = (candidate.organization ?? '').trim();

  // The wizard validates a PAT the user has just typed — it is the credential for
  // THIS check, so "this organization has no stored PAT yet" must not block it
  // (a real url problem still does).
  const withSuppliedPat = (org: ActiveOrg): ActiveOrg => {
    const supplied = (candidate.pat ?? '').trim();
    if (!supplied) return org;
    const patOnlyError = org.missingPat && !!org.url;
    return {
      ...org,
      pat: supplied,
      missingPat: false,
      error: patOnlyError ? undefined : org.error,
    };
  };

  if (orgs.length > 0) {
    const entry = (candidate.organizationId ? findOrgById(orgs, candidate.organizationId) : undefined)
      ?? (typed ? findOrgByLabelOrUrl(orgs, typed) : undefined);
    if (entry) return withSuppliedPat(resolveActiveOrg(settings, entry, entry.project));
    if (candidate.organizationId && !typed) {
      return {
        id: '', name: candidate.organizationId, url: '', host: '', pat: '', project: '',
        error: 'that organization is no longer configured — reopen the wizard to refresh the list',
        boundGone: false, missingPat: false, legacy: false,
      };
    }
  } else {
    // Legacy single-org path: the name is the organization.
    return withSuppliedPat(getActiveOrg(context, settings));
  }

  const name = typed || (candidate.organizationId ?? '').trim();
  if (!name) return withSuppliedPat(getActiveOrg(context, settings));
  const id = deriveOrgId({ name, url: '' });
  const resolved = resolveOrganizationUrl({ id, name, url: '' }, { legacy: false });
  return {
    id,
    name,
    url: resolved.url,
    host: resolved.host,
    pat: '',
    project: '',
    error: resolved.error,
    boundGone: false,
    missingPat: false,
    legacy: false,
  };
}

/**
 * The one rebuild trigger. Fires AFTER the workspace binding was written, so a
 * listener can never read the previous organization — the reason workspaceState
 * having no change event is no longer a problem.
 */
const activeOrgEmitter = new vscode.EventEmitter<string>();
export const onDidChangeActiveOrg: vscode.Event<string> = activeOrgEmitter.event;

/**
 * Make an organization the active one for this workspace.
 *
 * Writes the org+project pair as ONE object (a half-updated pair is not
 * representable — the project is reset to the new organization's default) and
 * only then fires `onDidChangeActiveOrg`.
 *
 * @returns the binding that was written, or null when `orgId` names no entry.
 */
export async function setActiveOrganization(
  context: vscode.ExtensionContext,
  orgId: string,
  project?: string,
): Promise<ActiveOrgBinding | null> {
  const settings = getSettings();
  const entry = findOrgById(organizationList(settings), orgId);
  if (!entry) {
    logger.warn(`[settings] refusing to bind an organization that is not configured: "${orgId}"`);
    return null;
  }
  const binding: ActiveOrgBinding = { orgId: entry.id, project: project ?? entry.project };
  await context.workspaceState.update(ACTIVE_ORG_BINDING_KEY, binding);
  activeOrgEmitter.fire(entry.id);
  return binding;
}

/**
 * Change the active PROJECT of the active organization. A project belongs to the
 * organization it was listed for: a write naming a stale organization is refused.
 */
export async function setActiveProject(
  context: vscode.ExtensionContext,
  orgId: string,
  project: string,
): Promise<ActiveOrgBinding | null> {
  const settings = getSettings();
  const orgs = organizationList(settings);
  if (!findOrgById(orgs, orgId)) {
    logger.warn(`[settings] ignoring a project for an organization that is not configured: "${orgId}"`);
    return null;
  }
  const binding = readActiveOrgBinding(context);
  if (binding && binding.orgId !== orgId) {
    logger.warn(
      `[settings] ignoring a project for organization "${orgId}" — this workspace is bound to `
      + `"${binding.orgId}"`,
    );
    return null;
  }
  const next: ActiveOrgBinding = { orgId, project };
  await context.workspaceState.update(ACTIVE_ORG_BINDING_KEY, next);
  activeOrgEmitter.fire(orgId);
  return next;

}

/** Global-state flag: the legacy single-organization settings have been dealt with. */
const LEGACY_ORG_ADOPTED_KEY = 'adoCode.legacyOrgAdopted';

/**
 * The entry an organization name or id refers to, added to `organizations` when
 * the list does not carry it yet. `null` when the name resolves to no usable
 * url (an invalid slug, a scheme-less server).
 *
 * Two writers can name an organization the list does not have, and both go
 * through here: the legacy single-org settings (see
 * `adoptLegacyOrganization`) and the setup wizard, whose field copy invites the
 * user to "type a new one to add it".
 *
 * @param first put the new entry at the FRONT of the list — for an organization
 *              that predates the entries already in there.
 */
export async function resolveOrAddOrganization(
  wanted: string,
  opts: { serverUrl?: string; project?: string; first?: boolean } = {},
): Promise<{ entry: OrganizationEntry; added: boolean } | null> {
  const name = (wanted ?? '').trim();
  if (name === '') return null;
  const cfg = vscode.workspace.getConfiguration('adoCode');
  const raw = asArray(cfg.get<unknown[]>('organizations', []));
  const { organizations } = normalizeOrganizations(raw, warnOrgOnce);
  const known = findOrgById(organizations, name) ?? findOrgByLabelOrUrl(organizations, name);
  if (known) return { entry: known, added: false };

  const serverUrl = (opts.serverUrl ?? cfg.get<string>('adoServerUrl', '') ?? '').trim();
  const legacy = resolveOrganizationUrl({ id: '', name, url: '' }, { legacy: true, serverUrl });
  if (!legacy.url) {
    logger.warn(`[settings] organization "${name}" resolves to no url — the list is left alone`);
    return null;
  }
  const id = deriveOrgId({ name, url: legacy.url });
  // Same organization, different label: it is already in the list.
  const sameUrl = findOrgById(organizations, id);
  if (sameUrl) return { entry: sameUrl, added: false };

  const entry: OrganizationEntry = {
    id,
    name,
    url: legacy.url,
    project: (opts.project ?? '').trim(),
  };
  const existing = organizations.map(o => ({ id: o.id, name: o.name, url: o.url, project: o.project }));
  await updateSettingRespectingScope(
    cfg,
    'organizations',
    opts.first ? [entry, ...existing] : [...existing, entry],
  );
  return { entry, added: true };
}

/**
 * Put the legacy single organization into the `organizations` list.
 *
 * `adoOrganization` (+ `adoServerUrl`, `adoProject`) predates the list and
 * nothing ever moved it there: the array is written only by the Configuration
 * page. So the moment a SECOND organization is added the array becomes
 * non-empty, `resolveActiveOrg` stops looking at the legacy settings, and the
 * original organization is gone — from the list, from the quick pick and from
 * every ADO call — while its `adoOrganization` string still sits in the
 * settings file. That is where it is recovered from.
 *
 * It is adopted ONCE, as a real entry carrying the id and the url it would have
 * been given had it been added by hand. The flag records the decision, so an
 * organization the user deletes afterwards does not come back on the next
 * activation.
 */
export async function adoptLegacyOrganization(context: vscode.ExtensionContext): Promise<void> {
  if (context.globalState.get<boolean>(LEGACY_ORG_ADOPTED_KEY)) return;
  const cfg = vscode.workspace.getConfiguration('adoCode');
  const name = (cfg.get<string>('adoOrganization', '') ?? '').trim();
  if (name === '') {
    await context.globalState.update(LEGACY_ORG_ADOPTED_KEY, true);
    return;
  }
  try {
    const adopted = await resolveOrAddOrganization(name, {
      project: (cfg.get<string>('adoProject', '') ?? '').trim(),
      first: true,
    });
    if (!adopted) return;
    if (adopted.added) {
      logger.info(`[settings] adopted the legacy organization "${name}" (${adopted.entry.id}) into the list`);
    }
  } catch (err) {
    logger.warn(`[settings] could not adopt the legacy organization "${name}": ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  await context.globalState.update(LEGACY_ORG_ADOPTED_KEY, true);
}

/**
 * One-time migration of the pre-id workspace binding and of the per-org secrets.
 *
 * `adoCode.activeOrgName` / `adoCode.activeProject` become one
 * `adoCode.activeOrgBinding`, resolving the label to the entry's id (by name,
 * then by url). A label that matches no entry is kept as written, so the user is
 * told their organization is gone instead of being silently re-pointed. The old
 * keys are cleared afterwards.
 *
 * Derived ids are written back to the settings ONCE, so an organization's id can
 * never change under the user after this.
 */
export async function migrateActiveOrgBinding(context: vscode.ExtensionContext): Promise<void> {
  // First: the legacy single organization has to be IN the list before the ids,
  // the secrets and the workspace binding are resolved against it.
  await adoptLegacyOrganization(context);
  const settings = getSettings();
  const orgs = organizationList(settings);

  await writeBackOrgIds(orgs);
  await migrateOrgSecrets(orgs);

  const legacyName = context.workspaceState.get<string>(LEGACY_ACTIVE_ORG_KEY);
  const legacyProject = context.workspaceState.get<string>(LEGACY_ACTIVE_PROJECT_KEY);
  if (legacyName === undefined && legacyProject === undefined) return;

  if (!readActiveOrgBinding(context) && typeof legacyName === 'string' && legacyName.trim()) {
    const entry = findOrgByLabelOrUrl(orgs, legacyName);
    const binding: ActiveOrgBinding = {
      // Unresolvable: keep the label as the id so getActiveOrg reports it as gone.
      orgId: entry ? entry.id : legacyName.trim(),
      project: legacyProject ?? entry?.project ?? '',
    };
    await context.workspaceState.update(ACTIVE_ORG_BINDING_KEY, binding);
  }
  await context.workspaceState.update(LEGACY_ACTIVE_ORG_KEY, undefined);
  await context.workspaceState.update(LEGACY_ACTIVE_PROJECT_KEY, undefined);
}

/** Write the derived ids back to the `organizations` setting once. */
async function writeBackOrgIds(orgs: ResolvedOrganization[]): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('adoCode');
  const raw = asArray(cfg.get<unknown[]>('organizations', []));
  const { changed } = normalizeOrganizations(raw, warnOrgOnce);
  if (!changed || orgs.length === 0) return;
  try {
    await updateSettingRespectingScope(
      cfg,
      'organizations',
      orgs.map(o => ({ id: o.id, name: o.name, url: o.url, project: o.project })),
    );
  } catch (err) {
    logger.warn(`[settings] could not write back organization ids: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Re-key the per-org PATs from the label to the id. SecretStorage cannot be
 * enumerated, so this drives off the configured organizations: a PAT stored
 * under an entry's label is moved to its id and the label key removed.
 */
async function migrateOrgSecrets(orgs: ResolvedOrganization[]): Promise<void> {
  if (orgs.length === 0) return;
  try {
    const cache = requireSecretCache();
    for (const org of orgs) {
      if (org.id === org.name) continue;
      const byId = SECRET_KEYS.orgPat(org.id);
      if (secretValue(byId)) continue;
      const byName = SECRET_KEYS.orgPat(org.name);
      const legacyPat = secretValue(byName);
      if (!legacyPat) continue;
      await cache.set(byId, legacyPat);
      await cache.delete(byName);
    }
  } catch (err) {
    logger.warn(`[settings] could not re-key organization PATs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Pick the active organization for this workspace from the configured list.
 *
 * Returns whether the binding CHANGED — a cancelled pick, an empty list or a
 * re-pick of the active organization changes nothing, so the caller does not
 * rebuild, does not clear caches and says nothing.
 */
export async function selectActiveOrganization(context: vscode.ExtensionContext): Promise<boolean> {
  const settings = getSettings();
  const orgs = organizationList(settings);
  if (orgs.length === 0) {
    void vscode.window.showInformationMessage(
      'No organizations configured yet — add one in Configuration → Organizations.',
    );
    return false;
  }
  const current = readActiveOrgBinding(context);
  const items = orgs.map(o => {
    const resolved = resolveOrganizationUrl(o, { legacy: false, serverUrl: settings.adoServerUrl });
    const isActive = current?.orgId === o.id;
    const patNote = o.pat
      ? 'PAT configured'
      : isCloudHost(resolved.host) && settings.adoPat
        ? 'uses the global PAT'
        : 'needs a PAT';
    return {
      label: `${isActive ? '$(check) ' : ''}${o.name || o.id}`,
      description: o.project || '',
      detail: `${resolved.url || resolved.error || '(no url)'} · ${patNote}`,
      orgId: o.id,
    };
  });
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: current
      ? `Active organization: ${current.orgId}`
      : 'Select the organization this workspace talks to',
    ignoreFocusOut: true,
  });
  if (!pick) return false;
  if (current?.orgId === pick.orgId) return false;
  const written = await setActiveOrganization(context, pick.orgId);
  return written !== null;
}

/** Resolve the base URL for an organization of the current settings. */
export function getActiveOrgBaseUrl(
  settings: AdoCodeSettings,
  org?: string | Pick<OrganizationEntry, 'id' | 'name' | 'url'>,
): string {
  const legacy = organizationList(settings).length === 0;
  const entry = typeof org === 'string'
    ? { id: org, name: org, url: '' }
    : org ?? { id: '', name: settings.adoOrganization, url: '' };
  return resolveOrganizationUrl(entry, { legacy, serverUrl: settings.adoServerUrl }).url;
}

/**
 * The cross-organization guard.
 *
 * A work item id is per-organization: #1234 in contoso and #1234 in fabrikam
 * are different items. A reference read from another organization must never be
 * applied to whichever organization happens to be active, so every ADO write (and
 * every ADO read that takes an id) checks it here first.
 *
 * Returns null when the reference may be used, otherwise the refusal message —
 * naming the work item and BOTH organizations, so the user can act on it.
 */
export function foreignWorkItemMessage(
  ref: { orgId?: string; orgName?: string } | undefined,
  active: ActiveOrg,
  workItemId: number | string,
): string | null {
  // Pre-tagging reference (a session or draft from before organizations had
  // ids): there is nothing to compare against, so it is treated as the active one.
  if (!ref?.orgId) return null;
  if (ref.orgId === active.id) return null;
  const from = ref.orgName || ref.orgId;
  const to = active.name || active.id || '(none)';
  return `work item #${workItemId} belongs to organization "${from}", but this workspace is`
    + ` using "${to}" — switch to "${from}" to change it.`;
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
  const previous = normalizeOrganizations(cfg.get<unknown[]>('organizations', []), warnOrgOnce).organizations;
  const stripped: Array<{ id: string; name: string; url: string; project: string }> = [];
  for (const org of incoming) {
    const id = (typeof org.id === 'string' && org.id.trim()) || deriveOrgId({ name: org.name ?? '', url: org.url ?? '' });
    if (!id) {
      warnOrgOnce('adoCode.organizations: refusing to save an entry with neither a url nor a name.');
      continue;
    }
    const pat = typeof org.pat === 'string' ? org.pat.trim() : '';
    // The per-org PAT is keyed by the organization ID, never by its label: two
    // entries may share a label, and neither may reach the other's credential.
    if (pat) await cache.set(SECRET_KEYS.orgPat(id), pat);
    stripped.push({ id, name: org.name ?? '', url: org.url ?? '', project: org.project ?? '' });
  }
  const keep = new Set(stripped.map(org => org.id));
  for (const org of previous) {
    if (keep.has(org.id)) continue;
    if (cache.get(SECRET_KEYS.orgPat(org.id))) {
      await cache.delete(SECRET_KEYS.orgPat(org.id));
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

