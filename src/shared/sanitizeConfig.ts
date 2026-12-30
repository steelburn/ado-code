/**
 * The allowlist for ADO rich-text HTML, applied by DOMPurify in the work-item
 * webview (see src/webview-ui/src/sanitizeStandalone.ts).
 *
 * Why it lives here rather than in the webview bundle: the webview cannot be
 * driven from a mocha test, but the allowlist can — this module is pure data
 * with no imports, so both the bundle and the host-side unit test read the same
 * object. That keeps "what is allowed into the panel" a single reviewable list
 * instead of an assertion about browser output.
 *
 * The list is deliberately smaller than DOMPurify's defaults: ADO rich text is
 * paragraphs, lists, tables, links, images and inline emphasis. Anything that
 * can execute, submit, restyle or navigate the frame is forbidden twice — it is
 * absent from ALLOWED_TAGS and present in FORBID_TAGS — so widening the tag list
 * later cannot silently re-admit it.
 */

/** The structural interface of the DOMPurify config we set (DOMPurify's own
 *  type is not available to the extension host, which has no webview deps). */
export interface AdoSanitizeConfig {
  ALLOWED_TAGS: string[];
  ALLOWED_ATTR: string[];
  ALLOWED_URI_REGEXP: RegExp;
  FORBID_TAGS: string[];
  FORBID_ATTR: string[];
}

/** ADO rich-text element set (p div span br hr ul ol li a img code pre strong em
 *  b i u s blockquote table thead tbody tr td th h1 h2 h3 h4 h5 h6). */
export const ADO_SANITIZE_TAGS: string[] = [
  'p', 'div', 'span', 'br', 'hr',
  'ul', 'ol', 'li',
  'a', 'img', 'code', 'pre',
  'strong', 'em', 'b', 'i', 'u', 's',
  'blockquote',
  'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
];

/** Attributes the panel's own CSS and the inline-image inliner actually use.
 *  `style` is deliberately absent — the panel styles by class instead. */
export const ADO_SANITIZE_ATTR: string[] = [
  'href', 'src', 'alt', 'title',
  'colspan', 'rowspan', 'width', 'height', 'class',
];

/**
 * URL policy: http, https and mailto, plus relative references (which the
 * regexp admits through the two non-scheme branches, exactly as DOMPurify's
 * default does). Everything else — javascript:, vbscript:, file:, blob:, and
 * any scheme nobody has thought of yet — fails the match.
 *
 * `data:` is NOT here. DOMPurify allows it separately, and only for the tags in
 * its DATA_URI_TAGS set (img among them), so the inlined attachment images keep
 * working while `data:` on an <a href> — a script-carrying document — is
 * rejected.
 *
 * The `-` sits last in both character classes on purpose: written mid-class as
 * `[a-z+.-:]` the `-` starts a range from `.` (46) to `:` (58), which silently
 * drops digits and `/` and makes every scheme-less relative path fail. The colon
 * must stay out of the first class: that is what rejects `javascript:` and friends.
 */
export const ADO_SANITIZE_URI_REGEXP = /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

export const ADO_SANITIZE_CONFIG: AdoSanitizeConfig = {
  ALLOWED_TAGS: ADO_SANITIZE_TAGS,
  ALLOWED_ATTR: ADO_SANITIZE_ATTR,
  ALLOWED_URI_REGEXP: ADO_SANITIZE_URI_REGEXP,
  // Belt and braces: these are already outside ALLOWED_TAGS, and listing them
  // keeps a later widening honest.
  FORBID_TAGS: [
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
    'button', 'textarea', 'select', 'link', 'base',
    // XML islands: SVG and MathML carry their own <script>/<style>/<a xlink:href>
    // and are the classic mXSS re-parse vector, so they are forbidden by name.
    'svg', 'math', 'frame', 'frameset',
  ],
  FORBID_ATTR: ['style'],
};
