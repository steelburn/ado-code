/**
 * Shapes of the tree elements VS Code hands to a `view/item/context` command.
 *
 * The tree providers (`WorktreesTreeProvider`, `TodoTreeProvider`, the memory
 * trees) attach a `.meta` bag to each node; command handlers read it. These
 * interfaces are structural — they do not extend `vscode.TreeItem` — so a
 * command invoked programmatically with a hand-built `{ meta }` object
 * type-checks just as well as a real node.
 */

/** Metadata bag of a node. The index signature keeps domain-specific extras open. */
export type TreeItemMeta = Record<string, unknown>;

/** Run / worktree nodes, including the per-file change-review nodes. */
export interface WorktreeMeta extends TreeItemMeta {
  /** Worktree root, as set by the worktrees tree. */
  worktreePath?: string;
  /** Alias the change-review nodes use for the worktree root. */
  path?: string;
  branch?: string;
  runId?: string;
  /** File a change-review node refers to, relative to the worktree root. */
  filePath?: string;
  /** Ref a review compares against. */
  base?: string;
  /** Git status letter of a change-review node. */
  status?: string;
  /** Whether the change-review node still awaits a verdict. */
  pending?: boolean;
}

/** Agent / run nodes of the agent tree. */
export interface AgentMeta extends TreeItemMeta {
  displayName?: string;
  name?: string;
  summary?: string;
  runId?: string;
}

/** Memory nodes of the user and workspace memory trees. */
export interface MemoryMeta extends TreeItemMeta {
  /** Which store the node belongs to: `user` or `workspace`. */
  source?: string;
  key: string;
  content?: string;
  filePath?: string;
}

/** A tree element passed to a command, generic over its metadata bag. */
export interface CommandTreeItem<M extends TreeItemMeta = TreeItemMeta> {
  meta?: M;
  /** Run id, on nodes that keep it outside `meta`. */
  runId?: string;
}

/** Agent commands accept either a node or a bare run id (from a picker). */
export type AgentCommandArg = CommandTreeItem<AgentMeta> | string;
