import { createHash } from 'crypto';
import type { AdoProject } from './types';

/**
 * Cache for an organization's project list.
 *
 * `_apis/projects` is one of ADO's slower reads: the server walks the whole
 * organization before answering, so the call takes seconds even when the
 * organization holds a single project. The list also barely changes. Both
 * facts mean the Configuration page should not pay that round trip again for a
 * list it already has — and never twice at the same time.
 */
export const PROJECT_CACHE_TTL_MS = 10 * 60 * 1000;

export interface ProjectListEntry {
  projects: AdoProject[];
  /** When the ADO call that produced this list finished. */
  fetchedAt: number;
  /** How long that call took, so a slow ADO shows up as slow ADO. */
  elapsedMs: number;
}

export interface ProjectListResult {
  projects: AdoProject[];
  /** True when the list was answered from memory — no ADO call on this path. */
  cached: boolean;
  /** Duration of the ADO call the list came from (0 for a cache miss path). */
  elapsedMs: number;
}

/**
 * Cache identity for one organization + credential pair. A different PAT can
 * see a different set of projects, so the token is folded into the key (as a
 * short fingerprint — the cache never holds the secret itself).
 */
export function projectCacheKey(orgKey: string, pat: string): string {
  const fingerprint = createHash('sha256').update(pat || '', 'utf8').digest('hex').slice(0, 12);
  return `${orgKey.trim().toLowerCase()}|${fingerprint}`;
}

export class ProjectListCache {
  private readonly entries = new Map<string, ProjectListEntry>();
  private readonly inflight = new Map<string, Promise<ProjectListEntry>>();

  constructor(private readonly ttlMs: number = PROJECT_CACHE_TTL_MS) {}

  /** A still-fresh entry, or undefined when missing or older than the TTL. */
  get(key: string, now = Date.now()): ProjectListEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    return now - entry.fetchedAt <= this.ttlMs ? entry : undefined;
  }

  set(key: string, projects: AdoProject[], elapsedMs = 0, now = Date.now()): ProjectListEntry {
    const entry: ProjectListEntry = { projects, fetchedAt: now, elapsedMs };
    this.entries.set(key, entry);
    return entry;
  }

  /**
   * Forget one organization's lists (every credential it was fetched with) or,
   * with no argument, everything — what saving the organization list does, since
   * a url or PAT edit invalidates what we cached for it.
   */
  invalidate(orgKey?: string): void {
    if (!orgKey) {
      this.entries.clear();
      return;
    }
    const prefix = `${orgKey.trim().toLowerCase()}|`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Answer from the cache, or run `fetchProjects` — never both for the same key
   * at the same time. A failure is not cached, so the next request retries.
   * `force` skips the cache (the row's explicit refresh).
   */
  async run(
    key: string,
    fetchProjects: () => Promise<AdoProject[]>,
    options: { force?: boolean } = {},
  ): Promise<ProjectListResult> {
    if (!options.force) {
      const hit = this.get(key);
      if (hit) return { projects: hit.projects, cached: true, elapsedMs: hit.elapsedMs };
      const running = this.inflight.get(key);
      if (running) {
        const entry = await running;
        return { projects: entry.projects, cached: true, elapsedMs: entry.elapsedMs };
      }
    }
    const started = Date.now();
    const job = (async () => {
      const projects = await fetchProjects();
      return this.set(key, projects, Date.now() - started);
    })().finally(() => {
      if (this.inflight.get(key) === job) this.inflight.delete(key);
    });
    this.inflight.set(key, job);
    const entry = await job;
    return { projects: entry.projects, cached: false, elapsedMs: entry.elapsedMs };
  }
}
