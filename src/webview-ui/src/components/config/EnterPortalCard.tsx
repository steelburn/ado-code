/**
 * enter.ne1.dev sign-in card, shared by the Setup Wizard and the Configuration
 * page.
 *
 * The host owns everything stateful (session cookie, key, settings write); this
 * card is a thin surface over the `enterPortal` message: it asks for the status
 * on mount, renders the form or the signed-in actions, and reports the
 * provisioned credentials back to whoever mounted it.
 *
 * Two surfaces, one component, because the alternative was two drift-prone
 * copies: the wizard wants the values handed to its own form (it saves on
 * "Save & Continue"), the Configuration page wants the host to write them now.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { vscode } from '../../vscode';
import type {
  EnterPortalCredentials,
  EnterPortalRequest,
  EnterPortalResultMessage,
  EnterPortalStatus,
  EnterPortalUsageSummary,
} from '../../../../shared/enterPortal';

export interface EnterPortalCardProps {
  /** `wizard` = fill the surrounding form · `settings` = write the settings. */
  surface: 'wizard' | 'settings';
  /** Model currently in the surrounding form/settings — kept when it is offered. */
  currentModel?: string;
  /** Wizard only: hand the provisioned values to the form instead of saving. */
  onSignedIn?: (credentials: EnterPortalCredentials) => void;
}

/** Unmatched requests are ignored, so a reply for one surface cannot land in the other. */
function nextRequestId(): string {
  return `enter-${Math.random().toString(36).slice(2, 10)}`;
}

/** Keep a working model: the configured one if the portal offers it, else the first. */
function pickModel(credentials: EnterPortalCredentials, current: string | undefined): string {
  const models = credentials.models;
  if (current && (models.length === 0 || models.includes(current))) {
    return current;
  }
  return models[0] ?? current ?? '';
}

export function EnterPortalCard({ surface, currentModel, onSignedIn }: EnterPortalCardProps) {
  // The host's view of the session. `null` = not asked yet.
  const [status, setStatus] = useState<EnterPortalStatus | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<EnterPortalRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [usage, setUsage] = useState<EnterPortalUsageSummary | null>(null);
  // Which request each in-flight id belongs to, so a reply can be routed.
  const pending = useRef(new Map<string, EnterPortalRequest>());
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;

  const request = useCallback(
    (kind: EnterPortalRequest, extra: Record<string, unknown> = {}) => {
      const requestId = nextRequestId();
      pending.current.set(requestId, kind);
      setBusy(kind);
      vscode.postMessage({ type: 'enterPortal', request: kind, requestId, ...extra });
    },
    [],
  );

  // Ask for the status once on mount: the wizard and the settings page both
  // need to know whether a session is already stored before offering a form.
  useEffect(() => {
    request('status');
  }, [request]);

  useEffect(() => {
    const handler = (event: MessageEvent<EnterPortalResultMessage>) => {
      const message = event.data;
      if (!message || message.type !== 'enterPortalResult') {
        return;
      }
      const kind = message.requestId ? pending.current.get(message.requestId) : undefined;
      if (message.requestId && !kind) {
        return; // another surface's reply
      }
      if (message.requestId) {
        pending.current.delete(message.requestId);
      }
      const answered = kind ?? message.request;
      setBusy(current => (current === answered ? null : current));
      if (message.status) {
        setStatus(message.status);
      }
      if (!message.ok) {
        setError(message.error ?? 'enter.ne1.dev request failed.');
        return;
      }
      setError(null);

      switch (answered) {
        case 'signIn': {
          const credentials = message.credentials;
          if (!credentials) {
            setError('The portal returned no credentials.');
            return;
          }
          setPassword(''); // never keep a password in state longer than the request
          if (surfaceRef.current === 'wizard') {
            onSignedIn?.(credentials);
            setNotice(`Signed in as ${credentials.email || 'your account'} — endpoint and key filled in below.`);
          } else {
            setNotice(`Signed in as ${credentials.email || 'your account'}. Endpoint, key and model saved.`);
          }
          return;
        }
        case 'signOut':
          setUsage(null);
          setNotice('Signed out. The stored API key was left in place.');
          return;
        case 'usage':
          setUsage(message.usage ?? null);
          setNotice(null);
          return;
        case 'regenerate':
          setNotice(
            message.credentials?.expiresAt
              ? `New API key saved (expires ${String(message.credentials.expiresAt).slice(0, 10)}).`
              : 'New API key saved.',
          );
          return;
        default:
          return;
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [onSignedIn]);

  const connected = status?.connected === true;
  const who = status?.name || status?.email || 'your account';

  const signIn = () => {
    if (!email.trim() || !password) {
      setError('Email and password are required.');
      return;
    }
    setNotice(null);
    // `apply` is what separates the two surfaces: the settings page wants the
    // host to write llmApiUrl/llmApiKey/llmModel immediately.
    request('signIn', {
      email: email.trim(),
      password,
      apply: surface === 'settings',
      model: surface === 'settings' ? currentModel : undefined,
    });
  };

  return (
    <div className="enter-portal-card">
      <div className="enter-portal-head">
        <span className="enter-portal-title">enter.ne1.dev</span>
        <span className={`enter-portal-badge ${connected ? 'is-on' : 'is-off'}`}>
          {status === null ? 'checking…' : connected ? `Signed in as ${who}` : 'Not signed in'}
        </span>
      </div>
      <div className="enter-portal-desc">
        Sign in with your organization credentials to read your API key, endpoint and model from the
        portal, so they no longer have to be copied by hand.
        {status?.portalUrl ? (
          <>
            {' '}
            <a href={status.portalUrl} target="_blank" rel="noreferrer">
              {status.portalUrl.replace(/^https?:\/\//, '')}
            </a>
          </>
        ) : null}
      </div>

      {!connected && (
        <div className="enter-portal-form">
          <input
            className="form-input"
            type="email"
            placeholder="you@company.com"
            value={email}
            autoComplete="username"
            onChange={e => setEmail(e.target.value)}
          />
          <input
            className="form-input"
            type="password"
            placeholder="Org password"
            value={password}
            autoComplete="current-password"
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                signIn();
              }
            }}
          />
          <button
            className="enter-portal-btn is-primary"
            type="button"
            onClick={signIn}
            disabled={busy !== null}
          >
            {busy === 'signIn' ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      )}

      {connected && (
        <div className="enter-portal-actions">
          <button
            className="enter-portal-btn"
            type="button"
            onClick={() => request('usage')}
            disabled={busy !== null}
          >
            {busy === 'usage' ? 'Loading spend…' : usage ? 'Refresh spend' : 'Show spend'}
          </button>
          <button
            className="enter-portal-btn"
            type="button"
            onClick={() => request('regenerate')}
            disabled={busy !== null}
            title="Revokes the current key immediately; the new one is saved to your settings."
          >
            {busy === 'regenerate' ? 'Regenerating…' : 'Regenerate key'}
          </button>
          <button
            className="enter-portal-btn"
            type="button"
            onClick={() => request('signOut')}
            disabled={busy !== null}
          >
            {busy === 'signOut' ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      )}

      {error && <div className="enter-portal-error">{error}</div>}
      {!error && notice && <div className="enter-portal-notice">{notice}</div>}

      {usage && <EnterPortalUsage usage={usage} onHide={() => setUsage(null)} />}
    </div>
  );
}

/** Compact spend readout — the same numbers the palette command shows inline. */
function EnterPortalUsage({ usage, onHide }: { usage: EnterPortalUsageSummary; onHide: () => void }) {
  const requests = usage.byModel.reduce((sum, m) => sum + m.requestCount, 0);
  const tokens = usage.byModel.reduce((sum, m) => sum + m.totalTokens, 0);
  const models = [...usage.byModel].sort((a, b) => b.spend - a.spend);
  return (
    <div className="enter-portal-usage">
      <div className="enter-portal-usage-head">
        <strong>${usage.totalSpend.toFixed(2)}</strong>
        <span>
          {usage.startDate} → {usage.endDate} · {requests} request(s) · {tokens.toLocaleString()} tokens
        </span>
        <button className="enter-portal-link" type="button" onClick={onHide}>
          Hide
        </button>
      </div>
      {models.length === 0 ? (
        <div className="enter-portal-usage-empty">No spend recorded in this range.</div>
      ) : (
        <ul className="enter-portal-usage-list">
          {models.slice(0, 6).map(model => (
            <li key={model.model}>
              <span className="enter-portal-usage-model">{model.model}</span>
              <span>${model.spend.toFixed(2)}</span>
              <span className="enter-portal-usage-dim">{model.requestCount} req</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Exported for the wizard: map credentials onto its form without saving. */
export function modelForCredentials(credentials: EnterPortalCredentials, current: string | undefined): string {
  return pickModel(credentials, current);
}
