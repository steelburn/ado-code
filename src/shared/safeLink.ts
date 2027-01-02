/**
 * Link-target policy shared by the two markdown converters that emit anchors:
 * `src/ado/markdownToHtml.ts` (HTML written into ADO fields) and
 * `src/webview/markdown.ts` (the agent summary/progress panels).
 *
 * Both converters escape HTML first and only then turn `[label](target)` into an
 * anchor. Escaping alone was not a fix: the escape chain stopped at `&`, `<` and
 * `>`, so `[click](x" onmouseover="alert(1))` closed the href attribute and
 * started an event handler, and no scheme was filtered at all, so `javascript:`,
 * `data:`, `vbscript:` and `file:` became a live link in a webview whose CSP
 * still allowed script-src 'unsafe-inline'.
 *
 * The scheme is PARSED, never pattern-matched: `new URL` throws for a target
 * with no scheme, which is exactly the distinction needed — a regex on the
 * leading characters is fooled by `java\tscript:` or by a target that merely
 * looks absolute.
 */

/** Schemes a rendered link may use. Anything else stays plain text. */
const ALLOWED_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/**
 * True when an already-HTML-escaped link target may be emitted as an href.
 *
 * Rejected, in this order:
 *  - empty, or carrying a control character / whitespace — the shape of an
 *    injected attribute (`x" onmouseover=`) or of a browser-quirk scheme
 *    (`java\tscript:`). A real target never needs one;
 *  - any quote, angle bracket, or their entity forms. Neither belongs in a URL
 *    we emit, and after the escape chain they can only be an attempt to close
 *    the href attribute;
 *  - a parsed scheme outside the allowlist (`javascript:`, `data:`,
 *    `vbscript:`, `file:`, …);
 *  - a scheme-relative `//host` target, which inherits the page's scheme.
 *
 * A target with no scheme at all (`./doc.md`, `#anchor`, `/path`) is allowed.
 */
export function isSafeLinkTarget(target: string): boolean {
  if (!target) return false;
  // eslint-disable-next-line no-control-regex -- control characters are the target here
  if (/[\u0000-\u0020\u007f]/.test(target)) return false;
  if (/["'<>]|&(?:quot|apos|#39|#x27|lt|gt);/i.test(target)) return false;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    // No scheme: a relative reference. Protocol-relative //host has no scheme
    // either, but it inherits the document's, so it never leaves here.
    return !target.startsWith('//');
  }
  return ALLOWED_LINK_SCHEMES.has(parsed.protocol.toLowerCase());
}
