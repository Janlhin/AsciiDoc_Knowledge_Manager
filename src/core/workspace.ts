/** Bar entry for the workspace domain (issue #207): the pane-tree layout
 *  helpers, persisted-state sanitizing, and the Workspace class live under
 *  `./workspace/`. All public symbols and `@core/workspace` imports are unchanged. */
export { resolveTheme } from "./workspace/WorkspaceBase";
export { tabIdsToClose, Workspace } from "./workspace/Workspace";
export {
  MIN_PANE_FRACTION,
  isFilelessSingletonView,
  makeLeaf,
  flattenLeaves,
  findLeaf,
  findTabLeaf,
  allTabs,
  findActiveTab,
  leafRects,
  directionalPaneTarget,
} from "./workspace/layout";
export type { FocusDirection, LeafRect } from "./workspace/layout";
