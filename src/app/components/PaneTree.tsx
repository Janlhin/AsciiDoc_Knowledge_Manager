import { Fragment, useContext, useEffect, useRef, useState } from "react";
import type * as React from "react";
import { useApp } from "../AppContext";
import { useStore } from "@core/store";
import { showTabTitleBar } from "@core/appearance";
import { isEditableTextPath } from "@core/attachments";
import { heavyLoadMode } from "@core/heavyLoad";
import { MIN_PANE_FRACTION, findTabLeaf, isFilelessSingletonView } from "@core/workspace";
import { getCommandName } from "@core/commands";
import type { PaneLeaf, PaneNode, PaneSplit, TabState } from "@core/types";
import { Icon } from "../icons";
import { EditorPane } from "@features/editor/EditorPane";
import { EditorDisabledPlaceholder } from "@features/editor/EditorDisabledPlaceholder";
import { isEditorEnabled } from "@features/editor/editorEnabled";
import { GraphView } from "@features/graph/GraphView";
import { GpuGraphView } from "@features/graph/gpu/GpuGraphView";
import { GraphDisabledPlaceholder } from "@features/graph/GraphDisabledPlaceholder";
import { isGraphEnabled } from "@features/graph/graphEnabled";
import { AttachmentView } from "@features/attachment/AttachmentView";
import { AttachmentDisabledPlaceholder } from "@features/attachment/AttachmentDisabledPlaceholder";
import { isAttachmentEnabled } from "@features/attachment/attachmentEnabled";
import { formatPreviewer } from "@features/attachment/formatPreview";
import {
  DOC_AUDIT_PLUGIN_ID,
  BILINGUAL_ALIGN_PLUGIN_ID,
  REF_CHECK_PLUGIN_ID,
  isToolEnabled,
} from "@features/doc-tools/gating";
import { DocToolDisabledPlaceholder } from "@features/doc-tools/DisabledPlaceholder";
import { BacklinksPanel } from "@features/backlinks/BacklinksPanel";
import { DocAuditView } from "@features/docaudit/DocAuditView";
import { BilingualAlignView } from "@features/bilingualalign/BilingualAlignView";
import { RefCheckView } from "@features/refcheck/RefCheckView";
import { OutlinePanel } from "@features/outline/OutlinePanel";
import { OutgoingLinksPanel } from "@features/outgoinglinks";
import { useI18n } from "@core/i18n";
import { TabDragContext, TAB_MIME, type DropZone, isTabDrag, zoneFromEvent } from "./tabDrag";

/** Recursive renderer for the workspace pane tree. */
function PaneTree({ node }: { node: PaneNode }) {
  if (node.kind === "leaf") return <PaneLeafView leaf={node} />;
  return <PaneSplitView split={node} />;
}

function PaneSplitView({ split }: { split: PaneSplit }) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={containerRef}
      className={`pane-split pane-split-${split.direction}`}
      data-testid={`pane-split-${split.id}`}
    >
      {split.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && <PaneResizer split={split} index={i - 1} containerRef={containerRef} />}
          <div
            className="pane-split-child"
            style={{ flexGrow: split.sizes[i] ?? 1, flexBasis: 0 }}
          >
            <PaneTree node={child} />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/** Drag handle between two adjacent children of a split. `index` is the gap index (0..n-2). */
function PaneResizer({
  split,
  index,
  containerRef,
}: {
  split: PaneSplit;
  index: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const app = useApp();
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const total = split.direction === "row" ? rect.width : rect.height;
    if (total <= 0) return;
    const start = split.direction === "row" ? e.clientX : e.clientY;
    const startSizes = [...split.sizes];
    const sizeAt = (i: number) => startSizes[i] ?? 1;
    const onMove = (ev: MouseEvent) => {
      if (ev.buttons === 0) {
        // mouseup happened outside the window — treat as drag end
        cleanup();
        return;
      }
      const cur = split.direction === "row" ? ev.clientX : ev.clientY;
      const raw = (cur - start) / total;
      // clamp so both adjacent children stay >= MIN_PANE_FRACTION and their sum is
      // unchanged — untouched siblings are never squeezed
      const min = MIN_PANE_FRACTION - sizeAt(index);
      const max = sizeAt(index + 1) - MIN_PANE_FRACTION;
      const delta = Math.min(Math.max(raw, min), max);
      const sizes = [...startSizes];
      sizes[index] = sizeAt(index) + delta;
      sizes[index + 1] = sizeAt(index + 1) - delta;
      app.workspace.setSplitSizes(split.id, sizes);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = split.direction === "row" ? "col-resize" : "row-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  };
  return (
    <div
      className={`pane-resizer pane-resizer-${split.direction}`}
      data-testid={`pane-resizer-${split.id}-${index}`}
      onMouseDown={onMouseDown}
    />
  );
}

/**
 * #267 / #268: editable text formats with a structured preview (csv / tsv /
 * ass / ssa / srt / vtt) open in the editor by default (R105 denylist). In
 * reading mode we render their registered FORMAT_PREVIEWERS entry with an
 * explicit "Source / Preview" toggle so source editing stays intact with zero
 * regression, while `heavyLoadMode === "onDemand"` still gates the load.
 */
function StructuredTextPreviewView({ tab }: { tab: TabState }) {
  const app = useApp();
  const t = useI18n();
  const loadMode = useStore(heavyLoadMode);
  const [armed, setArmed] = useState(loadMode !== "onDemand");

  useEffect(() => {
    setArmed(loadMode !== "onDemand");
  }, [loadMode, tab.filePath]);

  const entry = tab.filePath ? formatPreviewer(tab.filePath) : null;
  if (entry === null || tab.filePath === null) return null;
  const Preview = entry.Component;

  return (
    <div
      className="structured-text-preview"
      data-testid="structured-text-preview"
      data-format={entry.label}
    >
      <div className="structured-text-preview-header">
        <span className="structured-text-preview-title">{tab.title}</span>
        <span className="structured-text-preview-label">{entry.label}</span>
        <button
          type="button"
          className="editor-mode-btn structured-text-source-btn"
          data-testid="structured-source-toggle"
          title={t("attachment.previewSource")}
          onClick={() => app.workspace.setTabMode(tab.id, "source")}
        >
          {t("attachment.previewSource")}
        </button>
      </div>
      <div className="structured-text-preview-body">
        {armed ? (
          <Preview path={tab.filePath} />
        ) : (
          <div className="attachment-placeholder" data-testid="attachment-pdf-gated">
            <span className="attachment-meta">{t("attachment.heavyOnDemand")}</span>
            <button
              type="button"
              className="attachment-pdf-load"
              data-testid="attachment-pdf-load"
              onClick={() => setArmed(true)}
            >
              {t("attachment.pdfLoad")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function PaneLeafView({ leaf }: { leaf: PaneLeaf }) {
  const app = useApp();
  const ws = useStore(app.workspace.state);
  useStore(app.plugins.revision); // mirror graph plugin enable/disable for the gate below
  const { draggingTabId, setDraggingTabId } = useContext(TabDragContext);
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const isActive = ws.activePaneId === leaf.id;
  const activeTab = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? null;
  const stacked = leaf.stacked === true && leaf.tabs.length > 0;
  // Issue #70: when the graph plugin is disabled, persisted/already-open graph
  // tabs render a placeholder instead of the real view, which unmounts it and
  // stops its rAF loop, simulation and GPU layout worker.
  const graphAvailable = isGraphEnabled(app.plugins);
  const docAuditAvailable = isToolEnabled(app.plugins, DOC_AUDIT_PLUGIN_ID);
  const bilingualAlignAvailable = isToolEnabled(app.plugins, BILINGUAL_ALIGN_PLUGIN_ID);
  const refCheckAvailable = isToolEnabled(app.plugins, REF_CHECK_PLUGIN_ID);
  const attachmentAvailable = isAttachmentEnabled(app.plugins);
  // Issue #70: the editor plugin owns the built-in CodeMirror pane. When it is
  // disabled, markdown tabs render a placeholder instead of the real editor,
  // which unmounts it and tears down its CM instance, decorations and listeners.
  const editorAvailable = isEditorEnabled(app.plugins);

  // R254: render one tab's content via the viewType dispatch. `autoFocus` gates
  // EditorPane's mount focus() so a stacked group (all tabs mounted at once)
  // doesn't fight over focus — only the leaf's active tab grabs it.
  const renderTab = (tab: TabState, autoFocus: boolean) =>
    tab.viewType === "graph" || tab.viewType === "graphgpu" ? (
      graphAvailable ? (
        tab.viewType === "graph" ? <GraphView /> : <GpuGraphView />
      ) : (
        <GraphDisabledPlaceholder />
      )
    ) : tab.viewType === "backlinks" ? (
      <div className="main-backlinks-view markdown-reading-view"><BacklinksPanel /></div>
    ) : tab.viewType === "outgoinglinks" ? (
      <div className="main-outgoinglinks-view markdown-reading-view"><OutgoingLinksPanel /></div>
    ) : tab.viewType === "outline" ? (
      <div className="main-outline-view markdown-reading-view"><OutlinePanel /></div>
    ) : tab.viewType === "docaudit" ? (
      docAuditAvailable ? (
        <DocAuditView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="file-text"
          titleKey="doctools.docAuditDisabledTitle"
          testId="doc-audit-disabled-placeholder"
        />
      )
    ) : tab.viewType === "bilingualalign" ? (
      bilingualAlignAvailable ? (
        <BilingualAlignView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="list-tree"
          titleKey="doctools.bilingualAlignDisabledTitle"
          testId="bilingual-align-disabled-placeholder"
        />
      )
    ) : tab.viewType === "refcheck" ? (
      refCheckAvailable ? (
        <RefCheckView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="list"
          titleKey="doctools.refCheckDisabledTitle"
          testId="ref-check-disabled-placeholder"
        />
      )
    ) : tab.viewType === "attachment" ? (
      attachmentAvailable ? (
        <AttachmentView key={tab.id} tab={tab} />
      ) : (
        <AttachmentDisabledPlaceholder />
      )
    ) : tab.viewType === "markdown" && tab.mode === "preview" && tab.filePath !== null &&
      isEditableTextPath(tab.filePath) && formatPreviewer(tab.filePath) !== null ? (
      attachmentAvailable ? (
        <StructuredTextPreviewView key={tab.id} tab={tab} />
      ) : (
        <AttachmentDisabledPlaceholder />
      )
    ) : editorAvailable ? (
      <EditorPane key={tab.id} tab={tab} autoFocus={autoFocus} />
    ) : (
      <EditorDisabledPlaceholder />
    );

  return (
    <section
      className={`pane${isActive ? " is-active" : ""}`}
      data-testid={`pane-${leaf.id}`}
      data-active={isActive || undefined}
      onMouseDownCapture={() => {
        if (!isActive) app.workspace.setActivePane(leaf.id);
      }}
    >
      <TabBar leaf={leaf} />
      <div className={`main-content${stacked ? " is-stacked" : ""}`}>
        {stacked ? (
          // R254 Stacked tabs: render EVERY tab as a horizontal-cascade column,
          // all mounted (autosave stays per-file). Clicking a column activates it
          // (setActiveTab re-keys leaf.activeTabId; EditorPane focuses on activation).
          leaf.tabs.map((tab) => (
            <div
              key={tab.id}
              className={`stacked-column${tab.id === leaf.activeTabId ? " is-active" : ""}`}
              data-testid={`stacked-column-${tab.id}`}
              onMouseDownCapture={() => {
                if (tab.id !== leaf.activeTabId) app.workspace.setActiveTab(tab.id);
              }}
            >
              <button
                type="button"
                className="stacked-column-header"
                data-testid={`stacked-column-header-${tab.id}`}
                title={tab.title}
                // don't let the button grab focus on mousedown — the column's
                // onMouseDownCapture already activates the tab, and EditorPane's
                // activation effect then focuses the editor; without this the button
                // would steal that focus back on mouseup (R255 review).
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => app.workspace.setActiveTab(tab.id)}
              >
                <span className="stacked-column-title">{tab.title}</span>
              </button>
              <div className="stacked-column-body">{renderTab(tab, tab.id === leaf.activeTabId)}</div>
            </div>
          ))
        ) : activeTab ? (
          renderTab(activeTab, true)
        ) : (
          <EmptyState />
        )}
        {/* five-zone drop overlay, mounted only while a tab drag is in flight so it
            sits above the editor and owns the dragover/drop events */}
        {draggingTabId !== null && (
          <div
            className="pane-drop-overlay"
            data-testid="pane-drop-overlay"
            onDragOver={(e) => {
              if (!isTabDrag(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const zone = zoneFromEvent(e);
              setDropZone((prev) => (prev === zone ? prev : zone));
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDropZone(null);
            }}
            onDrop={(e) => {
              if (!isTabDrag(e)) return;
              e.preventDefault();
              e.stopPropagation();
              const tabId = e.dataTransfer.getData(TAB_MIME);
              const zone = zoneFromEvent(e);
              setDropZone(null);
              setDraggingTabId(null);
              if (!tabId) return;
              if (zone === "center") {
                // dropping a tab onto its own pane's center is a no-op (would
                // otherwise silently reorder it to the end)
                if (findTabLeaf(ws.root, tabId)?.id === leaf.id) return;
                app.workspace.moveTab(tabId, leaf.id);
              } else {
                app.workspace.moveTabToEdge(tabId, leaf.id, zone);
              }
            }}
          >
            {dropZone && <div className={`pane-drop-zone pane-drop-zone-${dropZone}`} />}
          </div>
        )}
      </div>
    </section>
  );
}

function TabBar({ leaf }: { leaf: PaneLeaf }) {
  const app = useApp();
  const t = useI18n();
  const tabBarVisible = useStore(showTabTitleBar); // R100: hide each pane's tab strip when off
  const { setDraggingTabId } = useContext(TabDragContext);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // R81: tab right-click context menu (TagsPanel inline pattern). R256: `kind`
  // discriminates the tab right-click menu ("tab") from the view-header "…"
  // more-options menu ("viewopts"), which share the dismiss/runMenu machinery.
  const [menu, setMenu] = useState<{ x: number; y: number; tabId: string; kind: "tab" | "viewopts" } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  const menuTab = menu ? leaf.tabs.find((tb) => tb.id === menu.tabId) ?? null : null;
  const runMenu = (fn: () => void) => {
    fn();
    setMenu(null);
  };
  // R256: render a view-options menu item that delegates to an existing vetted
  // command (mirrors R252 editorMenu's addFileActionItems, but as React JSX — the
  // shell can't import compat). Hidden when the command is missing or its
  // available() gate is false (desktop-only reveal/open hide in the browser).
  const cmdMenuItem = (id: string, testid: string, danger = false) => {
    const cmd = app.commands.list().find((c) => c.id === id);
    if (!cmd || cmd.available?.() === false) return null;
    return (
      <button
        key={id}
        role="menuitem"
        data-testid={testid}
        className={danger ? "is-danger" : undefined}
        onClick={() => runMenu(() => void app.commands.execute(id))}
      >
        {getCommandName(cmd)}
      </button>
    );
  };

  /** Insert index from the pointer x relative to each tab's midpoint. */
  const indexFromEvent = (e: React.DragEvent<HTMLElement>): number => {
    const tabEls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(":scope > .tab"));
    for (let i = 0; i < tabEls.length; i++) {
      const r = tabEls[i]!.getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) return i;
    }
    return tabEls.length;
  };

  // R100: tabs stay reachable via Ctrl+Tab / the command palette when hidden
  if (!tabBarVisible) return null;

  return (
    <div
      className="tab-bar"
      role="tablist"
      data-testid={`tab-bar-${leaf.id}`}
      onDragOver={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const idx = indexFromEvent(e);
        setDropIndex((prev) => (prev === idx ? prev : idx));
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropIndex(null);
      }}
      onDrop={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const tabId = e.dataTransfer.getData(TAB_MIME);
        const idx = indexFromEvent(e);
        setDropIndex(null);
        setDraggingTabId(null);
        if (tabId) app.workspace.moveTab(tabId, leaf.id, idx);
      }}
    >
      <div className="tab-nav">
        <button
          className="tab-nav-btn"
          aria-label={t("app.navigateBack")}
          disabled={!leaf.activeTabId || !app.workspace.canTabNavigateBack(leaf.activeTabId)}
          onClick={() => app.workspace.navigateBack()}
        >
          <Icon name="arrow-left" size={16} />
        </button>
        <button
          className="tab-nav-btn"
          aria-label={t("app.navigateForward")}
          disabled={!leaf.activeTabId || !app.workspace.canTabNavigateForward(leaf.activeTabId)}
          onClick={() => app.workspace.navigateForward()}
        >
          <Icon name="arrow-right" size={16} />
        </button>
      </div>
      {leaf.tabs.map((tab, i) => {
        /* the graph tab's stored title is persisted in workspace state —
           ignore it at render time so the label follows the UI locale;
           file tabs keep the basename verbatim */
        const title =
          tab.viewType === "graph" ? t("app.graphTab")
          : tab.viewType === "graphgpu" ? t("app.gpuGraphTab")
          : tab.viewType === "backlinks" ? t("app.backlinksTab")
          : tab.viewType === "outgoinglinks" ? t("app.outgoingLinksTab")
          : tab.viewType === "outline" ? t("app.outlineTab")
          : tab.viewType === "docaudit" ? t("app.docAuditTab")
          : tab.viewType === "bilingualalign" ? t("app.bilingualAlignTab")
          : tab.viewType === "refcheck" ? t("app.refcheckTab")
          : tab.title;
        return (
        <div
          key={tab.id}
          role="tab"
          aria-selected={tab.id === leaf.activeTabId}
          className={`tab${tab.id === leaf.activeTabId ? " is-active" : ""}${
            tab.pinned ? " is-pinned" : ""
          }${dropIndex === i ? " tab-drop-before" : ""}${
            dropIndex === leaf.tabs.length && i === leaf.tabs.length - 1 ? " tab-drop-after" : ""
          }`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(TAB_MIME, tab.id);
            e.dataTransfer.effectAllowed = "move";
            // defer so the DOM is not mutated inside dragstart (Chromium cancels the drag)
            window.setTimeout(() => setDraggingTabId(tab.id), 0);
          }}
          onDragEnd={() => setDraggingTabId(null)}
          onClick={() => app.workspace.setActiveTab(tab.id)}
          onDoubleClick={() => app.workspace.toggleTabPin(tab.id)}
          onAuxClick={(e) => e.button === 1 && app.workspace.closeTab(tab.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id, kind: "tab" });
          }}
          title={tab.filePath ?? title}
        >
          {tab.viewType === "graph" && <Icon name="graph" size={14} />}
          {tab.viewType === "graphgpu" && <Icon name="graph" size={14} />}
          {tab.viewType === "backlinks" && <Icon name="link" size={14} />}
          {tab.viewType === "outgoinglinks" && <Icon name="external-link" size={14} />}
          {tab.viewType === "outline" && <Icon name="list" size={14} />}
          {tab.viewType === "docaudit" && <Icon name="file-text" size={14} />}
          {tab.viewType === "bilingualalign" && <Icon name="list-tree" size={14} />}
          {tab.viewType === "refcheck" && <Icon name="list" size={14} />}
          {tab.viewType === "attachment" && <Icon name="file-text" size={14} />}
          {tab.pinned && (
            <span className="tab-pin" aria-label={t("app.pinnedTab")} title={t("app.pinnedTab")}>
              <Icon name="pin" size={12} />
            </span>
          )}
          <span className="tab-title">{title}</span>
          <button
            className="tab-close"
            aria-label={t("app.closeTab", { title })}
            onClick={(e) => {
              e.stopPropagation();
              app.workspace.closeTab(tab.id);
            }}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
        );
      })}
      <button
        className="tab-new"
        title={t("app.newNoteTitle")}
        aria-label={t("app.newNote")}
        onClick={() => app.commands.execute("app:new-note")}
      >
        <Icon name="plus" size={16} />
      </button>
      {/* R256: view-header "…" more-options menu (Obsidian native·tab/view 顶部「更多选项」)
          — opens an aggregate menu of view-mode + file actions + tab/pane ops for the
          active tab. The "…" button activates its own pane via the pane's mousedown
          capture, so the wired commands target this leaf's active file. */}
      <button
        className="tab-more-options"
        data-testid={`view-header-more-${leaf.id}`}
        title={t("app.moreOptions")}
        aria-label={t("app.moreOptions")}
        disabled={!leaf.activeTabId}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (leaf.activeTabId) setMenu({ x: r.left, y: r.bottom, tabId: leaf.activeTabId, kind: "viewopts" });
        }}
      >
        <Icon name="more-vertical" size={16} />
      </button>
      {menu && menuTab && menu.kind === "tab" && (
        <div
          ref={menuRef}
          className="tab-context-menu"
          data-testid="tab-context-menu"
          role="menu"
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 200)),
            top: Math.max(0, Math.min(menu.y, window.innerHeight - 280)),
          }}
        >
          <button role="menuitem" data-testid="tabctx-close" onClick={() => runMenu(() => app.workspace.closeTab(menu.tabId))}>
            {t("app.tabClose")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-others" onClick={() => runMenu(() => app.workspace.closeOtherTabs(menu.tabId))}>
            {t("app.tabCloseOthers")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-right" onClick={() => runMenu(() => app.workspace.closeTabsToRight(menu.tabId))}>
            {t("app.tabCloseRight")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-all" onClick={() => runMenu(() => app.workspace.closeAllTabs(menu.tabId))}>
            {t("app.tabCloseAll")}
          </button>
          <div className="tab-context-sep" />
          <button role="menuitem" data-testid="tabctx-pin" onClick={() => runMenu(() => app.workspace.toggleTabPin(menu.tabId))}>
            {t(menuTab.pinned ? "app.tabUnpin" : "app.tabPin")}
          </button>
          <button
            role="menuitem"
            data-testid="tabctx-split-right"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("row"); })}
          >
            {t("app.tabSplitRight")}
          </button>
          <button
            role="menuitem"
            data-testid="tabctx-split-down"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("column"); })}
          >
            {t("app.tabSplitDown")}
          </button>
          <div className="tab-context-sep" />
          {/* R254: Stack/Unstack the whole tab group (Obsidian "Stack tabs") */}
          <button role="menuitem" data-testid="tabctx-toggle-stacked" onClick={() => runMenu(() => app.workspace.toggleStacked(leaf.id))}>
            {t(leaf.stacked ? "app.tabUnstack" : "app.tabStack")}
          </button>
        </div>
      )}
      {menu && menuTab && menu.kind === "viewopts" && (
        <div
          ref={menuRef}
          className="tab-context-menu"
          data-testid="view-options-menu"
          role="menu"
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 220)),
            top: Math.max(0, Math.min(menu.y, window.innerHeight - 380)),
          }}
        >
          {/* view mode (markdown only) */}
          {menuTab.viewType === "markdown" && cmdMenuItem("app:toggle-mode", "viewopt-toggle-mode")}
          {menuTab.viewType === "markdown" && <div className="tab-context-sep" />}
          {/* file actions (file-bearing tabs; markdown-only ones gated separately) */}
          {menuTab.filePath !== null && cmdMenuItem("bookmarks:bookmark-file", "viewopt-bookmark")}
          {menuTab.viewType === "markdown" && cmdMenuItem("editor:add-property", "viewopt-add-property")}
          {menuTab.viewType === "markdown" && cmdMenuItem("app:export-pdf", "viewopt-export-pdf")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:copy-path", "viewopt-copy-path")}
          {menuTab.filePath !== null && cmdMenuItem("workspace:copy-url", "viewopt-copy-url")}
          {/* R256 review: in-app "Reveal file in navigation" — cross-platform, so the only
              reveal option in the browser (both desktop reveals below hide via available()) */}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:reveal-active-file", "viewopt-reveal-nav")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:reveal-in-system", "viewopt-reveal")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:open-in-default-app", "viewopt-open-default")}
          {menuTab.filePath !== null && cmdMenuItem("workspace:edit-file-title", "viewopt-rename")}
          {menuTab.filePath !== null && cmdMenuItem("app:delete-file", "viewopt-delete", true)}
          {(menuTab.viewType === "markdown" || menuTab.filePath !== null) && <div className="tab-context-sep" />}
          {/* tab / pane ops (always available) */}
          <button role="menuitem" data-testid="viewopt-pin" onClick={() => runMenu(() => app.workspace.toggleTabPin(menu.tabId))}>
            {t(menuTab.pinned ? "app.tabUnpin" : "app.tabPin")}
          </button>
          <button
            role="menuitem"
            data-testid="viewopt-split-right"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("row"); })}
          >
            {t("app.tabSplitRight")}
          </button>
          <button
            role="menuitem"
            data-testid="viewopt-split-down"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("column"); })}
          >
            {t("app.tabSplitDown")}
          </button>
          <button role="menuitem" data-testid="viewopt-close" onClick={() => runMenu(() => app.workspace.closeTab(menu.tabId))}>
            {t("app.tabClose")}
          </button>
          <button role="menuitem" data-testid="viewopt-close-others" onClick={() => runMenu(() => app.workspace.closeOtherTabs(menu.tabId))}>
            {t("app.tabCloseOthers")}
          </button>
        </div>
      )}
    </div>
  );
}

function EmptyState() {
  const app = useApp();
  const t = useI18n();
  useStore(app.plugins.revision);
  const graphAvailable = isGraphEnabled(app.plugins);
  return (
    <div className="empty-state" data-testid="empty-state">
      <div className="empty-state-card">
        <h2>{t("app.emptyTitle")}</h2>
        <div className="empty-actions">
          <button onClick={() => app.commands.execute("app:new-note")}>{t("app.emptyNewNote")}</button>
          <button onClick={() => app.workspace.openModal("switcher")}>{t("app.emptySwitcher")}</button>
          {graphAvailable && (
            <>
              <button onClick={() => app.workspace.openGraph()}>{t("app.emptyGraph")}</button>
              <button onClick={() => app.workspace.openGpuGraph()}>{t("app.emptyGpuGraph")}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export { PaneTree };
