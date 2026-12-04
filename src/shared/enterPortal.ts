/**
 * Message contract for the enter.ne1.dev portal, shared by the webview and the
 * host.
 *
 * It lives in `src/shared/` because BOTH sides need it and neither may import
 * the other: the host client pulls `node:crypto` for the password envelope, and
 * the webview must not bundle that. Everything here is plain data.
 */

/** Which portal operation a message asks for / answers. */
export type EnterPortalRequest = 'status' | 'signIn' | 'signOut' | 'usage' | 'regenerate';

/** Whether a usable session cookie is stored for the portal. */
export interface EnterPortalStatus {
  connected: boolean;
  /** Org identity the session belongs to, when known. */
  email: string | null;
  name: string | null;
  /** Portal origin actually in use, so the UI can link to its docs. */
  portalUrl: string;
}

/** The provisioned credentials: everything the chat settings need. */
export interface EnterPortalCredentials {
  email: string;
  endpoint: string;
  key: string;
  expiresAt: string | null;
  models: string[];
  /** true = the model list is the key's allow-list, false = the whole catalogue. */
  restricted: boolean;
}

export interface EnterPortalUsagePoint {
  date: string;
  spend: number;
  totalTokens: number;
  totalRequests: number;
}

export interface EnterPortalModelSpend {
  model: string;
  spend: number;
  totalTokens: number;
  requestCount: number;
}

export interface EnterPortalUsageSummary {
  email: string;
  startDate: string;
  endDate: string;
  totalSpend: number;
  daily: EnterPortalUsagePoint[];
  byModel: EnterPortalModelSpend[];
}

/** Webview → host. */
export interface EnterPortalRequestMessage {
  type: 'enterPortal';
  request: EnterPortalRequest;
  /** Echoed back so two surfaces (wizard + settings) cannot cross wires. */
  requestId?: string;
  /** signIn only. */
  email?: string;
  password?: string;
  /**
   * signIn only: write the provisioned values to the LLM settings right away.
   * The Configuration page wants that; the setup wizard prefers to fill its own
   * form and let "Save & Continue" persist, so it passes false.
   */
  apply?: boolean;
  /** signIn + apply: model to store; omitted = keep the configured one. */
  model?: string;
}

/** Host → webview. */
export interface EnterPortalResultMessage {
  type: 'enterPortalResult';
  request: EnterPortalRequest;
  requestId?: string;
  ok: boolean;
  error?: string;
  status: EnterPortalStatus;
  /** signIn / regenerate. */
  credentials?: EnterPortalCredentials;
  /** usage. */
  usage?: EnterPortalUsageSummary;
}
