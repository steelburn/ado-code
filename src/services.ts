import * as vscode from 'vscode';
import { AdoClient } from './ado/client';
import { GitService } from './git/GitService';
import { ChangelogService } from './changelog/ChangelogService';
import { AgentRegistry } from './agents/registry';
import { CheckpointService } from './services/checkpoints/CheckpointService';
import { McpManager } from './services/mcp/McpManager';
import { createMcpHostHandlers } from './services/mcp/McpHost';
import { SkillManager } from './services/SkillManager';
import { SkillRegistryService } from './services/SkillRegistryService';
import { ProjectCreationService } from './webview/ProjectCreationService';
import { WorkspaceMemory } from './memory/WorkspaceMemory';
import { TodoStore } from './services/todo/TodoStore';
import { TurnOutcomeStore } from './services/metrics/TurnOutcomeStore';
import { UnderstandingService } from './services/understanding/UnderstandingService';
import { getSettings, getActiveOrg } from './config/settings';
import { UserMemory } from './memory/UserMemory';
import { logger } from './services/logger';
import { lazyServices, ServiceFactories } from './shared/lazyServices';
import { sharedSecrets } from './config/secretActivation';

// ── C6 stubs (real implementations land in Tasks 9/10/11) ──────────
// GitService + ChangelogService stubs REMOVED in Tasks 10/11 — real classes
// imported above.

export interface Services {
  ado: AdoClient;
  git: GitService;
  changelog: ChangelogService;
  agents: AgentRegistry;
  checkpoints: CheckpointService;
  mcp: McpManager;
  skills: SkillManager;
  skillRegistry: SkillRegistryService;
  projectCreation: ProjectCreationService;
  workspaceMemory: WorkspaceMemory;
  memory: UserMemory;
  /** Per-session AI to-do lists (`.ado-code/todos/`) behind the To-do view. */
  todos: TodoStore;
  /** Per-turn outcome counters (`.ado-code/metrics/`), AI-engineering roadmap #1. */
  outcomes: TurnOutcomeStore;
  /** Durable, fingerprinted cache of repository + work-item understanding. */
  understanding: UnderstandingService;
  logger: typeof logger;
}

/**
 * Build the services for the current workspace. Services that depend on
 * configuration (ADO org/PAT, workspace root) are recreated on
 * `onDidChangeConfiguration` / workspace change.
 */
export function createServices(context: vscode.ExtensionContext): Services {
  return lazyServices<Services>(createServiceFactories(context));
}

/**
 * The factory map behind createServices. Exported so tests can prove laziness
 * against the *real* factories, and so a single service can be swapped without
 * touching the container wiring. Each factory receives the container, so a
 * service pulls in its dependencies on demand (and only those).
 */
export function createServiceFactories(
  context: vscode.ExtensionContext,
): ServiceFactories<Services> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';

  // C8 fix: never throw at activation on unconfigured settings — a fresh
  // install has empty org/PAT, and Task 19's welcome view must still render.
  //
  // The active organization is resolved on EVERY access, not once when the
  // container is built: the workspace binding lives in workspaceState, which
  // fires no change event, so a client captured at build time outlived the
  // switch that replaced it and kept talking to the previous organization.
  // `setActiveOrganization()` fires onDidChangeActiveOrg, which rebuilds this
  // container — and the identity key below catches anything that slips past.
  let adoClient: AdoClient | null = null;
  let adoClientKey = '';
  const resolveAdoClient = (): AdoClient => {
    const active = getActiveOrg(context, getSettings());
    if (active.error) {
      // No usable organization (binding gone, unusable url, no PAT for its
      // host): a client that refuses with the actionable message. Nothing is
      // sent anywhere — not to the dead label, not with another host's PAT.
      const key = `!${active.error}`;
      if (!adoClient || adoClientKey !== key) {
        adoClient = AdoClient.unavailable(active.error);
        adoClientKey = key;
      }
      return adoClient;
    }
    const key = `${active.id}|${active.url}|${active.pat}`;
    if (!adoClient || adoClientKey !== key) {
      // The organization ID (never its label) identifies the client; the base
      // url was resolved from the entry's own url or from that ID.
      adoClient = new AdoClient(active.id || active.name, active.pat, active.url);
      adoClientKey = key;
    }
    return adoClient;
  };
  const ado: AdoClient = new Proxy({} as AdoClient, {
    get(_t, prop) {
      const client = resolveAdoClient();
      const value = (client as any)[prop];
      return typeof value === 'function' ? value.bind(client) : value;
    },
  });

  return {
    ado: () => ado,
    git: () => new GitService(workspaceRoot),
    changelog: () => new ChangelogService(workspaceRoot),
    agents: () => new AgentRegistry(),
    checkpoints: () => new CheckpointService(workspaceRoot),
    mcp: () => {
      // MCP speaks `{ get, set, delete }`; the adapter it wraps is the one
      // secret storage shared with the ADO PAT, the LLM key and remote auth.
      const secrets = sharedSecrets(context);
      const mcp = new McpManager({
        get: async (key) => secrets.get(key),
        set: async (key, value) => { await secrets.store(key, value); },
        delete: async (key) => { await secrets.delete(key); },
      });
      // Server→client requests (sampling, elicitation, roots) are answered by
      // the host; without handlers the client advertises no such capability.
      mcp.setHost(createMcpHostHandlers());
      return mcp;
    },
    skills: () => new SkillManager(context),
    skillRegistry: () => new SkillRegistryService(context),
    projectCreation: () => new ProjectCreationService(),
    workspaceMemory: () => new WorkspaceMemory(workspaceRoot),
    memory: () => new UserMemory(context),
    todos: () => new TodoStore(workspaceRoot),
    understanding: (services) =>
      new UnderstandingService(workspaceRoot, services.git, services.workspaceMemory),
    outcomes: () => new TurnOutcomeStore(() => workspaceRoot),
    logger: () => logger,
  };
}
