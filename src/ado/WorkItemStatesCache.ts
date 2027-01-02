import { AdoClient } from './client';

/**
 * Per-(organization, project) cache of work-item-type states (ADO states endpoint).
 *
 * States are stable per (organization, project, work item type) — the workflow
 * rarely changes — so they are fetched ONCE per pair and reused until the user
 * explicitly refreshes (via the "Refresh states from ADO" entry in the state
 * picker) or the org/project switches. The ADO client is resolved lazily
 * through a getter so an org switch (which rebuilds services) picks up the new
 * client without rebuilding the cache.
 *
 * The organization is part of the key on purpose: two organizations may both
 * have a project called "Core", and the second one's workflow is NOT the first
 * one's — offering the other organization's states produced a value the PATCH
 * then rejected.
 */
export class WorkItemStatesCache {
  // "<orgId>\u0000<project>" -> (work item type -> state names, in workflow order)
  private byProject = new Map<string, Map<string, string[]>>();

  /**
   * @param ado    lazily resolved client (an org switch rebuilds services)
   * @param orgKey the active organization id, read on every lookup
   */
  constructor(
    private readonly ado: () => AdoClient,
    private readonly orgKey: () => string = () => '',
  ) {}

  private key(project: string): string {
    return `${this.orgKey()}\u0000${project}`;
  }

  /** State names for a type in a project — fetches on first use, caches after. */
  async getStates(project: string, workItemType: string): Promise<string[]> {
    const key = this.key(project);
    const byType = this.byProject.get(key) ?? new Map<string, string[]>();
    const cached = byType.get(workItemType);
    if (cached) return cached;

    const states = (await this.ado().getWorkItemTypeStates(project, workItemType)).map(s => s.name);
    byType.set(workItemType, states);
    this.byProject.set(key, byType);
    return states;
  }

  /** Drop cached states for a project (optionally one type) so the next call refetches. */
  refresh(project: string, workItemType?: string): void {
    const key = this.key(project);
    if (workItemType) {
      this.byProject.get(key)?.delete(workItemType);
    } else {
      this.byProject.delete(key);
    }
  }

  clearAll(): void {
    this.byProject.clear();
  }
}
