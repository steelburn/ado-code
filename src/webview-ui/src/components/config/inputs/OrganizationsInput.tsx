import React, { useEffect, useState } from 'react';

export interface AdoOrg {
  /** Stable identity — what the workspace binding and the per-org PAT key use. */
  id?: string;
  /** Display label. May be edited, may repeat. Never used to build a URL. */
  name: string;
  url: string;
  project: string;
  pat?: string;
  /** Read-only from the host: a PAT of its own is stored for this entry (H1). */
  hasPat?: boolean;
}

interface Props {
  value: AdoOrg[];
  onChange: (orgs: AdoOrg[]) => void;
  /** Id of the organization this workspace is using. */
  activeId?: string;
  /** Make an entry the active organization of this workspace. */
  onUse?: (orgId: string) => void;
}

/** Lowercased host of an entry's url, or '' when it is empty or unusable. */
function hostOf(url: string): string {
  const trimmed = (url || '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host.toLowerCase();
  } catch {
    return '';
  }
}

/** Why an entry cannot be saved, or null when it is usable. */
function errorOf(org: AdoOrg, all: AdoOrg[], index: number): string | null {
  if (!org.name.trim()) return 'A label is required';
  const url = (org.url || '').trim();
  if (url && !hostOf(url)) {
    return 'The URL must be a full http(s) address, e.g. https://ado.contoso.com/tfs/DefaultCollection';
  }
  if (!url && !/^[a-z0-9][a-z0-9-]*$/i.test(org.name.trim())) {
    return 'A cloud organization needs either a URL or a slug-like name (letters, digits, dashes)';
  }
  const id = (org.id || '').trim();
  if (id) {
    const first = all.findIndex(o => (o.id || '').trim() === id);
    if (first !== index) return 'Another entry already has this id — pick a different label or url';
  }
  return null;
}

/**
 * Editor for the ADO organizations list.
 *
 * The list is the ONLY place an organization is named: each entry shows what it
 * will actually do (id, host, project, whether it has a PAT of its own) and
 * carries the "Use in this workspace" action plus the active marker, so
 * switching organizations does not need the Command Palette.
 */
export function OrganizationsInput({ value, onChange, activeId, onUse }: Props) {
  const [draft, setDraft] = useState<AdoOrg[]>(value);

  // Adopt an externally changed list (another field saved, host repainted).
  useEffect(() => { setDraft(value); }, [JSON.stringify(value)]);

  /** Commit the draft — but only when every entry is usable. */
  const commit = (next: AdoOrg[]) => {
    setDraft(next);
    const broken = next.some((o, i) => errorOf(o, next, i) !== null);
    if (!broken) onChange(next);
  };

  const update = (idx: number, patch: Partial<AdoOrg>) => {
    commit(draft.map((o, i) => (i === idx ? { ...o, ...patch } : o)));
  };

  const addOrg = () => commit([...draft, { name: '', url: '', project: '' }]);
  const removeOrg = (idx: number) => commit(draft.filter((_, i) => i !== idx));

  const patPlaceholder = (org: AdoOrg) => (
    hostOf(org.url) && hostOf(org.url) !== 'dev.azure.com'
      ? 'Required for this host — leave blank to fall back to the global PAT (a cloud-only credential)'
      : 'Blank = use the global PAT (dev.azure.com only)'
  );

  return (
    <div className="config-orgs">
      {draft.length === 0 && (
        <div className="config-mcp-empty">No organizations configured. Click + to add one.</div>
      )}
      {draft.map((org, idx) => {
        const host = hostOf(org.url);
        const active = !!activeId && !!org.id && org.id === activeId;
        const error = errorOf(org, draft, idx);
        return (
          <div key={idx} className={`config-org${active ? ' config-org-active' : ''}`}>
            <div className="config-org-head">
              <span className="config-org-id" title="Stable identity of this organization">
                {org.id ? org.id : 'id assigned on save'}
              </span>
              {active
                ? <span className="config-org-badge">Active in this workspace</span>
                : (
                  <button
                    className="config-org-use"
                    type="button"
                    disabled={!org.id || !!error}
                    onClick={() => org.id && onUse?.(org.id)}
                    title="Make this the organization this workspace talks to"
                  >
                    Use in this workspace
                  </button>
                )}
            </div>
            <input
              className="config-input"
              placeholder="Label (e.g. Contoso EU) — a display name, may repeat"
              value={org.name}
              onChange={e => update(idx, { name: e.target.value })}
            />
            <input
              className="config-input"
              placeholder="https://ado.contoso.com/tfs/DefaultCollection (blank = dev.azure.com, built from the id)"
              value={org.url}
              onChange={e => update(idx, { url: e.target.value })}
            />
            <input
              className="config-input"
              placeholder="Default project"
              value={org.project}
              onChange={e => update(idx, { project: e.target.value })}
            />
            <input
              className="config-input"
              type="password"
              placeholder={patPlaceholder(org)}
              value={org.pat || ''}
              onChange={e => update(idx, { pat: e.target.value })}
            />
            <div className="config-org-status">
              <span>host: {host || 'dev.azure.com (from the id)'}</span>
              <span>
                {org.hasPat || org.pat
                  ? 'PAT: its own'
                  : 'PAT: none of its own — needs one unless it is a dev.azure.com org'}
              </span>
            </div>
            {error && <div className="config-org-error">{error}</div>}
            <button className="config-mcp-remove" onClick={() => removeOrg(idx)} type="button" title="Remove">−</button>
          </div>
        );
      })}
      <button className="config-mcp-add" onClick={addOrg} type="button">
        + Add Organization
      </button>
    </div>
  );
}
