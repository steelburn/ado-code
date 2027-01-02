/**
 * mermaidLazy — the door the chat render path uses to reach the mermaid renderer.
 *
 * `utils/mermaid.ts` imports the mermaid library statically, and with it d3,
 * roughjs and mermaid's parsers: ~600 KB of minified JS that was part of the
 * main `webview.js` bundle. Every chat panel downloaded and parsed it before
 * React could mount, although only a message that actually contains a diagram
 * ever calls it.
 *
 * The three renderers that walk a message DOM call `renderMermaidBlocks()`
 * instead. It scans with the same predicate as `processMermaidInContainer()`
 * and, in the common "no diagram in this message" case, returns without ever
 * requesting the chunk — the library loads the first time a diagram is on
 * screen.
 */
import type { processMermaidInContainer as ProcessMermaidInContainer } from './mermaid';

/**
 * True when the container holds something `processMermaidInContainer()` could
 * turn into a widget. Deliberately a superset of its predicate (it skips the
 * `text.includes('\n')` requirement): a false positive costs one chunk load, a
 * false negative would leave a diagram unrendered.
 */
export function hasMermaidBlock(container: HTMLElement): boolean {
  const pres = container.querySelectorAll('pre');
  for (const pre of Array.from(pres)) {
    if (pre.closest('.mermaid-container') || pre.parentElement?.classList.contains('code-block-wrapper')) {
      continue;
    }
    const codeEl = pre.querySelector('code');
    const className = `${codeEl?.className || ''} ${pre.className || ''}`;
    if (/language-mermaid|lang-mermaid|\bmermaid\b/i.test(className)) {
      return true;
    }
    const text = (codeEl?.textContent || pre.textContent || '').trim();
    if (/^(?:graph\s+[TLRB]{2}|flowchart\s+[TLRB]{2}|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|gitGraph|journey|quadrantChart|mindmap)/.test(text)) {
      return true;
    }
  }
  return false;
}

const loadMermaidRenderer = async (): Promise<typeof ProcessMermaidInContainer> => {
  const mod = await import(/* webpackChunkName: "mermaid-render" */ './mermaid');
  return mod.processMermaidInContainer;
};

/**
 * Render every mermaid block in `container`, loading the library on demand.
 * Never rejects: a render failure must not break the message that contains it.
 */
export async function renderMermaidBlocks(container: HTMLElement | null): Promise<void> {
  if (!container || !hasMermaidBlock(container)) {
    return;
  }
  try {
    const processMermaidInContainer = await loadMermaidRenderer();
    // Re-scans the container, so a re-render during the chunk load is harmless
    // and an already-rendered block is skipped by its `.mermaid-container` guard.
    processMermaidInContainer(container);
  } catch (err) {
    console.warn('Mermaid renderer failed to load:', err);
  }
}
