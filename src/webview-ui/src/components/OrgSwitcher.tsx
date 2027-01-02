import React from 'react';

export interface OrgOption {
  id: string;
  name: string;
  project: string;
  host: string;
  hasPat?: boolean;
}

interface Props {
  orgs: OrgOption[];
  /** Id of the organization the extension is actually talking to. */
  currentId: string;
  /** Label of the active organization — shown when the list is empty. */
  currentName: string;
  onSwitch: (orgId: string) => void;
}

/**
 * Organization switcher for the main chat header — the sibling of
 * ProjectSwitcher, and the reason the active organization is visible at all.
 *
 * It picks by **id**, never by label: two entries may share a label, and a label
 * may be edited. The choice goes through the same `useOrganization` message the
 * Configuration page and the Command Palette use, so the header, the tree, the
 * chat and the ADO client cannot disagree.
 */
export function OrgSwitcher({ orgs, currentId, currentName, onSwitch }: Props) {
  // Nothing to switch between: the label alone is still worth showing.
  if (orgs.length === 0) {
    return (
      <div className="project-switcher org-switcher" title={`Organization: ${currentName || 'not configured'}`}>
        <span className="org-switcher-name">{currentName || 'No organization'}</span>
      </div>
    );
  }

  const options = orgs.map(o => ({
    value: o.id,
    label: o.name || o.id,
    title: [o.host, o.project, o.hasPat === false ? 'no PAT of its own' : ''].filter(Boolean).join(' · '),
  }));
  // Keep the active organization visible even when the list is momentarily
  // empty/stale (e.g. the entry was removed on the Configuration page).
  if (currentId && !options.some(o => o.value === currentId)) {
    options.push({ value: currentId, label: currentName || currentId, title: 'not in the organization list' });
  }

  const current = orgs.find(o => o.id === currentId);

  return (
    <div
      className="project-switcher org-switcher"
      title={`Organization: ${current?.name || currentName || 'none'}${current?.host ? ` (${current.host})` : ''}`}
    >
      <select
        className="project-switcher-select org-switcher-select"
        value={currentId}
        onChange={e => onSwitch(e.target.value)}
        aria-label="Switch organization"
      >
        {options.map(o => (
          <option key={o.value} value={o.value} title={o.title}>{o.label}</option>
        ))}
      </select>
    </div>
  );
}
