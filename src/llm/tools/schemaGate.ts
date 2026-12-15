/**
 * Deferred (lazy) tool schema loading.
 *
 * Every tool schema is re-sent on EVERY model round-trip, so the schema payload
 * is a per-iteration cost — measured at ~5,400 tokens for the 33-tool catalogue
 * (see scripts/measure-tool-schemas.js). Most turns only ever touch a handful of
 * tools (read/edit/search plus the to-do list), yet pay for the documentation
 * tools, the memory tools, the git/PR tools and so on on every single request.
 *
 * The gate advertises the CORE domains in full and everything else by NAME ONLY
 * (the system prompt still lists every tool, so the model knows they exist).
 * `load_tool_schemas` promotes a tool — or a whole domain — into the advertised
 * set, and it stays advertised for the rest of the session.
 *
 * Trade: one extra round-trip the first time a deferred tool is needed, in
 * exchange for ~3,000 fewer tokens on every request of every turn. Mutations
 * keep their per-call consent, allowlisting and path confinement: the gate
 * changes what the model SEES, never what it may DO (gateTool is untouched).
 *
 * Pure TypeScript, no VS Code dependency.
 */

import type { LlmTool } from '../types';

/** Meta-tool that promotes deferred schemas. Always advertised while the gate is on. */
export const LOAD_TOOL_SCHEMAS = 'load_tool_schemas';

export type ToolDomain =
  | 'files'
  | 'todo'
  | 'ado'
  | 'git'
  | 'terminal'
  | 'memory'
  | 'docs'
  | 'agents'
  | 'services'
  | 'skills'
  | 'checkpoint';

/**
 * Tool → domain. A tool missing from this map is treated as always-advertised
 * (see isAdvertised): a future or MCP-added tool must never be silently hidden
 * by a table that predates it.
 *
 * `load_tool_schemas` is deliberately absent: the meta-tool that promotes other
 * schemas must itself always be advertised.
 */
export const DOMAIN_TOOLS: Readonly<Record<ToolDomain, readonly string[]>> = {
  files: [
    'read_file', 'edit_file', 'write_to_file', 'apply_diff', 'delete_file',
    'search_files', 'list_workspace', 'get_selection', 'explore_codebase', 'query_workspace',
  ],
  todo: ['set_goal', 'update_todo_list', 'read_todo_list'],
  ado: ['get_work_items', 'get_work_item', 'create_work_item', 'update_work_item_state', 'add_comment'],
  git: ['commit_worktree', 'push_worktree', 'create_pull_request', 'resolve_pr_conflicts'],
  terminal: ['run_terminal_command'],
  memory: ['set_memory', 'delete_memory', 'read_workspace_memory', 'write_workspace_memory', 'list_workspace_memory'],
  docs: ['list_doc_templates', 'build_documentation'],
  agents: ['delegate_to_agent'],
  services: ['add_service'],
  skills: ['execute_skill'],
  checkpoint: ['restore_checkpoint'],
};

/** Domains advertised in full without being loaded first. */
export const CORE_DOMAINS: readonly ToolDomain[] = ['files', 'todo'];

const TOOL_DOMAIN: ReadonlyMap<string, ToolDomain> = (() => {
  const map = new Map<string, ToolDomain>();
  for (const domain of Object.keys(DOMAIN_TOOLS) as ToolDomain[]) {
    for (const tool of DOMAIN_TOOLS[domain]) {
      map.set(tool, domain);
    }
  }
  return map;
})();

export function domainOf(toolName: string): ToolDomain | undefined {
  return TOOL_DOMAIN.get(toolName);
}

export function isDomainName(entry: string): entry is ToolDomain {
  return entry in DOMAIN_TOOLS;
}

/** All tool names the gate knows about. */
export function knownToolNames(): string[] {
  return [...TOOL_DOMAIN.keys()];
}

export interface LoadResult {
  /** Newly promoted tools (advertised in full from the next request on). */
  loaded: string[];
  /** Requested tools that were already advertised — no-op, told so, not an error. */
  alreadyLoaded: string[];
  /** Entries that are neither a known domain nor a known tool. */
  unknown: string[];
}

/**
 * Session-scoped activation state. One instance per executor: the set of
 * promoted tools survives every iteration and turn that executor serves.
 */
export class SchemaGate {
  private readonly loaded = new Set<string>();
  private readonly coreDomains: readonly ToolDomain[];

  constructor(
    coreDomains: readonly ToolDomain[] = CORE_DOMAINS,
    initiallyLoaded: readonly string[] = [],
  ) {
    this.coreDomains = coreDomains;
    for (const name of initiallyLoaded) {
      this.loaded.add(name);
    }
  }

  /** True when the tool's full schema is sent to the model. */
  isAdvertised(toolName: string): boolean {
    const domain = TOOL_DOMAIN.get(toolName);
    if (!domain) {
      // Unknown to the table — never hide it.
      return true;
    }
    return this.coreDomains.includes(domain) || this.loaded.has(toolName);
  }

  /** The tools currently advertised beyond the core domains. */
  loadedNames(): string[] {
    return [...this.loaded].sort();
  }

  /** Promote tools. Entries may be tool names, domain names, or a mix. */
  load(entries: readonly string[]): LoadResult {
    const result: LoadResult = { loaded: [], alreadyLoaded: [], unknown: [] };
    const push = (bucket: string[], name: string): void => {
      if (!bucket.includes(name)) { bucket.push(name); }
    };
    for (const raw of entries) {
      const entry = typeof raw === 'string' ? raw.trim() : '';
      if (!entry) { continue; }
      if (isDomainName(entry)) {
        for (const tool of DOMAIN_TOOLS[entry]) {
          if (this.isAdvertised(tool)) {
            push(result.alreadyLoaded, tool);
          } else {
            this.loaded.add(tool);
            push(result.loaded, tool);
          }
        }
        continue;
      }
      if (!TOOL_DOMAIN.has(entry)) {
        push(result.unknown, entry);
        continue;
      }
      if (this.isAdvertised(entry)) {
        push(result.alreadyLoaded, entry);
        continue;
      }
      this.loaded.add(entry);
      push(result.loaded, entry);
    }
    return result;
  }

  /** The schemas to send: advertised ones only, catalogue order preserved. */
  advertised(schemas: readonly LlmTool[]): LlmTool[] {
    return schemas.filter(t => this.isAdvertised(t.name));
  }

  /** What is still withheld, grouped by domain (names only — no parameters). */
  deferredCatalogue(schemas: readonly LlmTool[]): Record<string, string[]> {
    const byDomain: Record<string, string[]> = {};
    for (const schema of schemas) {
      if (this.isAdvertised(schema.name)) { continue; }
      const domain = TOOL_DOMAIN.get(schema.name) ?? 'other';
      (byDomain[domain] ??= []).push(schema.name);
    }
    return byDomain;
  }

  /** Reset to the initial state (used at the start of a fresh session). */
  reset(): void {
    this.loaded.clear();
  }
}

/**
 * The meta-tool schema. Its description carries the whole protocol, which is
 * why the static system prompt needs no extra section (and keeps its 7,200-char
 * budget intact).
 */
export const LOAD_TOOL_SCHEMAS_TOOL: LlmTool = {
  name: LOAD_TOOL_SCHEMAS,
  description:
    'Most tools are advertised by NAME ONLY to save context — the system prompt lists them, but their parameters are not sent. '
    + 'Call this with `domains` (files, todo, ado, git, terminal, memory, docs, agents, services, skills, checkpoint) or `tools` '
    + '(e.g. ["build_documentation"]) to promote them; a promoted tool is advertised in full from the NEXT request on, so call it first '
    + 'and the real tool in a following request. Call with no arguments to list every still-deferred tool and its group. Loading is free and '
    + 'lasts the whole session — when in doubt, load.',
  parameters: {
    type: 'object',
    properties: {
      domains: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tool groups to promote, e.g. ["ado", "docs"]',
      },
      tools: {
        type: 'array',
        items: { type: 'string' },
        description: 'Individual tool names to promote, e.g. ["build_documentation"]',
      },
    },
  },
};
