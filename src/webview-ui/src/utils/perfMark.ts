/**
 * Webview startup telemetry.
 *
 * The 2-second budget is "conversation drawn + composer usable". Measuring it
 * from the outside is guesswork, so the webview reports its own milestones to
 * the host, which logs them on one line next to its own `chat(resolve)` marks.
 *
 * `performance.now()` in a webview is measured from navigation start, so the
 * numbers are directly comparable: `bundle` is how long the script took to
 * arrive and parse, and the rest is React mounting.
 *
 * Telemetry must never affect what it measures: every call is one-shot, cheap,
 * and swallows its own failures.
 */
import { vscode } from '../vscode';

const emitted = new Set<string>();

/** Report a milestone once, measured from navigation start. */
export function markStartup(name: string): void {
  if (emitted.has(name)) return;
  emitted.add(name);
  try {
    vscode?.postMessage({ type: 'perfMark', name, ms: performance.now() });
  } catch {
    /* a dropped telemetry message is not worth a broken render */
  }
}

/**
 * Report a milestone once the browser has actually painted it — two frames:
 * one for React's commit, one for the paint itself.
 */
export function markStartupAfterPaint(name: string): void {
  if (emitted.has(name)) return;
  requestAnimationFrame(() => requestAnimationFrame(() => markStartup(name)));
}
