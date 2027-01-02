import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  ADO_SANITIZE_ATTR,
  ADO_SANITIZE_CONFIG,
  ADO_SANITIZE_TAGS,
  ADO_SANITIZE_URI_REGEXP,
} from '../../../shared/sanitizeConfig';

// H3 — the work-item sanitiser.
//
// The code that runs DOMPurify is in the webview bundle, which a mocha test
// cannot drive. What it *can* pin down is the half that decides everything:
// the allowlist. A tag that reappears in ALLOWED_TAGS, an `on*` attribute, a
// `data:` URL in the URI regexp — all of that is a reviewable diff here, and
// this test makes it a failing build instead.

/** DOMPurify strips ATTR_WHITESPACE before it tests a URI, so a tab inside
 *  `java\tscript:` is not a bypass. The test applies the same strip. */
// eslint-disable-next-line no-control-regex -- control characters are the target here
const ATTR_WHITESPACE = /[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g;

function allowsUri(value: string): boolean {
  return ADO_SANITIZE_URI_REGEXP.test(value.replace(ATTR_WHITESPACE, ''));
}

const EXECUTABLE_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
  'button', 'textarea', 'select', 'link', 'base', 'svg', 'math', 'frame', 'frameset',
];

suite('H3 — sanitize config', () => {
  test('the config the webview applies is the config asserted here', () => {
    assert.strictEqual(ADO_SANITIZE_CONFIG.ALLOWED_TAGS, ADO_SANITIZE_TAGS);
    assert.strictEqual(ADO_SANITIZE_CONFIG.ALLOWED_ATTR, ADO_SANITIZE_ATTR);
    assert.strictEqual(ADO_SANITIZE_CONFIG.ALLOWED_URI_REGEXP, ADO_SANITIZE_URI_REGEXP);
  });

  test('the allowlist covers what an ADO rich-text field actually contains', () => {
    for (const tag of [
      'p', 'div', 'span', 'br', 'a', 'img', 'ul', 'ol', 'li',
      'strong', 'em', 'code', 'pre', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    ]) {
      assert.ok(ADO_SANITIZE_TAGS.includes(tag), `<${tag}> is no longer allowed`);
    }
    for (const attr of ['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'width', 'height', 'class']) {
      assert.ok(ADO_SANITIZE_ATTR.includes(attr), `${attr} is no longer allowed`);
    }
  });

  test('nothing executable is allowed — and each is forbidden twice', () => {
    for (const tag of EXECUTABLE_TAGS) {
      assert.ok(!ADO_SANITIZE_TAGS.includes(tag), `<${tag}> is in ALLOWED_TAGS`);
      assert.ok(ADO_SANITIZE_CONFIG.FORBID_TAGS.includes(tag), `<${tag}> is not in FORBID_TAGS`);
    }
    for (const tag of ADO_SANITIZE_CONFIG.FORBID_TAGS) {
      assert.ok(!ADO_SANITIZE_TAGS.includes(tag), `<${tag}> is both allowed and forbidden`);
    }
  });

  test('no event handler and no inline style reaches an element', () => {
    assert.ok(ADO_SANITIZE_CONFIG.FORBID_ATTR.includes('style'), 'style is no longer forbidden');
    for (const attr of ADO_SANITIZE_ATTR) {
      assert.ok(!/^on/i.test(attr), `${attr} is an event handler`);
      assert.notStrictEqual(attr, 'style', 'style is in ALLOWED_ATTR');
      assert.notStrictEqual(attr, 'srcset');
    }
  });

  test('link schemes: http, https, mailto and relative paths only', () => {
    assert.strictEqual(allowsUri('https://example.com/x?y=1'), true);
    assert.strictEqual(allowsUri('http://example.com'), true);
    assert.strictEqual(allowsUri('mailto:a@b.c'), true);
    assert.strictEqual(allowsUri('/relative/path'), true);
    assert.strictEqual(allowsUri('docs/readme.md'), true);
    assert.strictEqual(allowsUri('#anchor'), true);
  });

  test('link schemes: everything that executes or navigates away is refused', () => {
    for (const uri of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'blob:https://example.com/x',
      'ftp://example.com/x',
    ]) {
      assert.strictEqual(allowsUri(uri), false, `${JSON.stringify(uri)} is accepted`);
    }
  });

  test('data: is not in the URI policy — only DOMPurify\'s own img exception carries it', () => {
    assert.ok(!ADO_SANITIZE_URI_REGEXP.source.includes('data:'), 'data: was added to the URI regexp');
    assert.ok(ADO_SANITIZE_TAGS.includes('img'), 'img is gone, so a pasted screenshot would stop rendering');
  });

  test('the webview bundle that applies the config is shipped next to it', () => {
    const bundle = path.join(__dirname, '..', '..', '..', '..', 'webview-ui-dist', 'sanitize.js');
    assert.ok(fs.existsSync(bundle), `missing ${bundle} — run npm run build:webview`);
    assert.ok(fs.readFileSync(bundle, 'utf8').includes('adoSanitize'), 'the bundle does not expose window.adoSanitize');
  });
});
