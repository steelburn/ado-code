import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

/**
 * The host half of the webview message contract, as source text.
 *
 * It used to be one `switch` in ChatViewProvider.ts, so guards could read that
 * file alone and slice an arm out of it. Every message type is now an entry in
 * the handler map and the arm bodies live in src/webview/handlers/*.ts, so "the
 * host source" is the provider plus every handler module.
 */
export function hostSource(): string {
  const provider = fs.readFileSync(path.join(REPO_ROOT, 'src', 'webview', 'ChatViewProvider.ts'), 'utf8');
  const dir = path.join(REPO_ROOT, 'src', 'webview', 'handlers');
  const modules = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  return [provider, ...modules].join('\n');
}

/**
 * One handler-map entry: from its `key:` line to the next entry at the same
 * four-space indentation. Arm bodies are indented deeper, so they cannot end
 * the slice early. Returns '' when the host has no such entry.
 */
export function handlerArm(source: string, key: string): string {
  const start = source.search(new RegExp(`^ {4}${key}: `, 'm'));
  if (start < 0) {
    return '';
  }
  const body = source.slice(start);
  const next = /\n {4}[A-Za-z_$][\w$]*: /.exec(body.slice(1));
  return next ? body.slice(0, next.index + 1) : body;
}

/** True when the host has a handler entry for `key`. */
export function handles(source: string, key: string): boolean {
  return handlerArm(source, key).length > 0;
}
