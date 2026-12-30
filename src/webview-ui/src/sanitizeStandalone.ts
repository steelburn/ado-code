import DOMPurify from 'dompurify';
import { ADO_SANITIZE_CONFIG } from '../../shared/sanitizeConfig';

declare global {
  interface Window {
    adoSanitize?: (html: string) => string;
  }
}

/**
 * The one sanitiser for ADO field HTML (WorkItemDetailPanel).
 *
 * It is a separate webpack entry — webview-ui-dist/sanitize.js — so the
 * standalone work-item panel can load it with a CSP nonce without pulling in
 * the React app, and so the panel never has to trust a regex. The allowlist it
 * applies is src/shared/sanitizeConfig.ts, the same object the host-side unit
 * test asserts.
 *
 * The panel escapes field HTML into a data attribute and calls this on the
 * decoded string; it never inserts unsanitised field content.
 */
window.adoSanitize = (html: string): string =>
  DOMPurify.sanitize(html, ADO_SANITIZE_CONFIG) as unknown as string;
