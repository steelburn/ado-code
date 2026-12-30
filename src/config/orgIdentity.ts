/**
 * Organization identity — the one place an ADO organization is named, keyed and
 * turned into a URL.
 *
 * An organization used to be identified by its display label and every URL was
 * interpolated from that label. A label may be edited, may repeat, and may hold
 * spaces or slashes, so an organization now carries an `id`:
 *
 *   - `id` is the stable key. It is what the workspace binding stores, what a
 *     per-org secret is keyed by, and what the quick pick identifies an entry
 *     by. `name` is only a label — editable, and allowed to repeat.
 *   - An entry that has a `url` is identified by that URL's host + path
 *     (lowercased); an entry without one by its trimmed, lowercased name. The
 *     derived id is written back once (see `normalizeOrganizations`) so it can
 *     never change under the user afterwards.
 *   - A URL is never built from a label: an entry with a `url` uses it (it must
 *     be an absolute http(s) URL), and an entry without one is a CLOUD org whose
 *     base URL is `https://dev.azure.com/<id>`.
 */

/** Host of the ADO cloud service, spelled here and nowhere else. */
export const ADO_CLOUD_HOST = 'dev.azure.com';

/** An organization as it appears in `adoCode.organizations`. */
export interface OrganizationEntry {
  /** Stable key. Absent in a settings file written before ids existed — derived on read. */
  id?: string;
  /** Display label: editable, may repeat, may contain anything. */
  name: string;
  /** Per-org base URL. Empty means cloud (dev.azure.com/<id>). */
  url: string;
  /** Default project of this organization. */
  project: string;
  /** Per-org PAT, rehydrated from secret storage (never from settings). */
  pat?: string;
}

/** An organization whose id is known. */
export interface ResolvedOrganization extends OrganizationEntry {
  id: string;
}

/** What an organization's URL resolves to — a base url, or why it has none. */
export interface OrgUrlResolution {
  url: string;
  /** Lowercased hostname of `url` ('' when it did not resolve). */
  host: string;
  /** Set when the entry cannot be turned into a request target. */
  error?: string;
}

/** An organization id that can appear in a cloud URL path. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Parse an absolute http(s) URL. Returns null for anything else (a bare label,
 * a relative path, a mailto:, ...). Used at READ time so a bad `url` is reported
 * with a clear message instead of being sent as a request.
 */
export function parseAbsoluteUrl(value: string | undefined | null): URL | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** True when an organization id may be used as a cloud URL path segment. */
export function isValidOrgSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

/** Locale-independent lowercase (organization ids compare byte for byte). */
function lower(value: string): string {
  return value.toLowerCase();
}

/** The id encoded by an organization URL: host + path, lowercased. */
export function orgIdFromUrl(value: string): string {
  const parsed = parseAbsoluteUrl(value);
  if (!parsed) return '';
  const path = parsed.pathname.replace(/\/+$/, '');
  return lower(parsed.hostname + path);
}

/**
 * The id an entry must carry. Derived from the URL when there is one (host +
 * path), else from the trimmed, lowercased label.
 */
export function deriveOrgId(entry: Pick<OrganizationEntry, 'name' | 'url'>): string {
  const fromUrl = entry.url ? orgIdFromUrl(entry.url) : '';
  if (fromUrl) return fromUrl;
  return lower((entry.name ?? '').trim());
}

/**
 * The organization list as the extension will use it: every entry carries an
 * id, and duplicate ids are dropped (the first entry wins). Duplicate LABELS are
 * fine — they are labels.
 *
 * @param warn called once per problem (missing-fixable, duplicated) so the
 *             caller can log without this module reaching for the logger.
 */
export function normalizeOrganizations(
  raw: unknown,
  warn?: (message: string) => void,
): { organizations: ResolvedOrganization[]; changed: boolean } {
  const list = Array.isArray(raw) ? raw : [];
  const organizations: ResolvedOrganization[] = [];
  const seen = new Map<string, OrganizationEntry>();
  let changed = false;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as OrganizationEntry;
    const storedId = typeof entry.id === 'string' ? entry.id.trim() : '';
    const id = storedId || deriveOrgId({ name: entry.name ?? '', url: entry.url ?? '' });
    if (storedId !== id) changed = true;
    if (!id) {
      warn?.(
        'adoCode.organizations: skipping an entry with neither a url nor a name — '
        + 'it cannot be identified.',
      );
      continue;
    }
    const previous = seen.get(id);
    if (previous) {
      warn?.(
        `adoCode.organizations: "${entry.name ?? ''}" has the same id as `
        + `"${previous.name ?? ''}" (${id}) — the second entry is ignored. `
        + 'Give them different urls, or different names when they have none.',
      );
      continue;
    }
    seen.set(id, entry);
    organizations.push({ ...entry, id });
  }
  return { organizations, changed };
}

/** The cloud base URL for an organization id — the ONLY place this host is written. */
export function cloudBaseUrl(orgId: string): string {
  return `https://${ADO_CLOUD_HOST}/${orgId}`;
}

/**
 * Resolve the base URL an organization's requests go to.
 *
 *  - `url` set: it must be an absolute http(s) URL; returned trimmed (trailing
 *    slash removed) so host+path stay whatever the user typed.
 *  - `url` empty: a CLOUD org, `https://dev.azure.com/<id>` built from the id.
 *    The id must be a slug — a label holding spaces or slashes is refused here
 *    rather than spliced into a URL.
 *
 * `serverUrl` (the global `adoCode.adoServerUrl`) applies ONLY when `legacy` is
 * true, i.e. when no `organizations` array is in use. An array entry is resolved
 * from its own `url`, or it is a cloud org.
 */
export function resolveOrganizationUrl(
  entry: Pick<OrganizationEntry, 'id' | 'name' | 'url'>,
  opts: { legacy: boolean; serverUrl?: string },
): OrgUrlResolution {
  const label = entry.name || entry.id || 'unnamed';
  const ownUrl = (entry.url ?? '').trim();

  const useUrl = (raw: string, source: string): OrgUrlResolution => {
    const parsed = parseAbsoluteUrl(raw);
    if (!parsed) {
      return {
        url: '',
        host: '',
        error: `organization "${label}" has a ${source} that is not an absolute http(s) URL: `
          + `"${raw}" — fix it in Configuration → Organizations`,
      };
    }
    const normalized = raw.trim().replace(/\/+$/, '');
    return { url: normalized, host: lower(parsed.hostname) };
  };

  if (ownUrl) return useUrl(ownUrl, 'url');

  const globalServer = (opts.serverUrl ?? '').trim();
  if (opts.legacy && globalServer) return useUrl(globalServer, 'server url (adoCode.adoServerUrl)');

  const id = entry.id || deriveOrgId({ name: entry.name ?? '', url: '' });
  if (!isValidOrgSlug(id)) {
    return {
      url: '',
      host: '',
      error: `organization "${label}" has no url and its id "${id}" is not a valid organization `
        + 'slug (it may contain only letters, digits, ".", "-" and "_") — set a url for it '
        + 'in Configuration → Organizations',
    };
  }
  return { url: cloudBaseUrl(id), host: ADO_CLOUD_HOST };
}

/** True for the hosts the global `adoCode.adoPat` may be sent to. */
export function isCloudHost(host: string): boolean {
  const normalized = lower(host ?? '');
  return normalized === ADO_CLOUD_HOST || normalized.endsWith('.visualstudio.com');
}

/** True for the ADO cloud host itself (where the profile API lives on vssps). */
export function isDevAzureHost(host: string): boolean {
  return lower(host ?? '') === ADO_CLOUD_HOST;
}
