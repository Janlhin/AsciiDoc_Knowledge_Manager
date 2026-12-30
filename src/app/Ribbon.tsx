import { useEffect, useRef } from "react";
import type { I18nKey } from "@core/i18n";
import type { SidebarPanelContribution } from "@core/plugins";
import type { LeftPanelKind, ModalKind, RightPanelKind, WorkspaceState } from "@core/types";
import { Icon } from "./icons";

/** Narrow workspace actions used by the ribbon; satisfied structurally by Workspace. */
export interface RibbonWorkspaceActions {
  setLeftPanel(panel: LeftPanelKind): void;
  toggleLeftSidebar(): void;
  setRightPanel(panel: RightPanelKind): void;
  toggleRightSidebar(): void;
  openGraph(): void;
  openGpuGraph(): void;
  openModal(modal: Exclude<ModalKind, null>): void;
  toggleTheme(): void;
}

export interface RibbonProps {
  t: (key: I18nKey) => string;
  ws: WorkspaceState;
  effectiveLeft: string | null;
  effectiveRight: string | null;
  explorerEnabled: boolean;
  searchEnabled: boolean;
  bookmarksEnabled: boolean;
  graphAvailable: boolean;
  rightPanelAvailable: (panelId: string) => boolean;
  leftPanels: ReadonlyArray<SidebarPanelContribution>;
  ribbonItems: ReadonlyArray<{ id: string; el: HTMLElement }>;
  workspace: RibbonWorkspaceActions;
}

/** Open/switch a right-panel ribbon entry, or close when that entry is already active. */
export function toggleRightRibbonPanel(
  panel: RightPanelKind,
  ws: WorkspaceState,
  effectiveRight: string | null,
  workspace: RibbonWorkspaceActions,
): void {
  if (ws.rightSidebarOpen && effectiveRight === panel) {
    workspace.toggleRightSidebar();
  } else {
    workspace.setRightPanel(panel);
  }
}

export function RibbonButton(props: {
  icon: string;
  title: string;
  active?: boolean;
  testid?: string;
  onClick: () => void;
}) {
  return (
    <button
      className={`ribbon-btn${props.active ? " is-active" : ""}`}
      title={props.title}
      aria-label={props.title}
      data-testid={props.testid}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={20} />
    </button>
  );
}

/** Hosts plugin-owned DOM elements (compat ribbon icons / status bar items). */
export function PluginElementHost({
  items,
  elClassName,
  testid,
}: {
  items: ReadonlyArray<{ id: string; el: HTMLElement }>;
  elClassName: string;
  testid: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    for (const { el } of items) {
      el.classList.add(elClassName);
      host.appendChild(el);
    }
    return () => {
      for (const { el } of items) {
        if (el.parentNode === host) host.removeChild(el);
      }
    };
  }, [items, elClassName]);
  return <div ref={hostRef} style={{ display: "contents" }} data-testid={testid} />;
}

function isSingleSvgMarkup(markup: string): boolean {
  try {
    const body = new DOMParser().parseFromString(markup, "text/html").body;
    const nodes = Array.from(body.childNodes).filter(
      (n) => !(n.nodeType === Node.TEXT_NODE && !(n.textContent ?? "").trim()),
    );
    const root = nodes[0];
    return nodes.length === 1 && root instanceof Element && root.tagName.toLowerCase() === "svg";
  } catch {
    return false;
  }
}

/** Selector icon for a plugin sidebar panel: raw svg markup, or the title's first letter. */
export function SidebarPanelIcon({ panel }: { panel: SidebarPanelContribution }) {
  if (panel.iconSvg && isSingleSvgMarkup(panel.iconSvg)) {
    return (
      <span
        className="sidebar-panel-icon"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: panel.iconSvg }}
      />
    );
  }
  return (
    <span className="sidebar-panel-icon sidebar-panel-icon-fallback" aria-hidden="true">
      {panel.title.charAt(0).toUpperCase()}
    </span>
  );
}

export function Ribbon({
  t,
  ws,
  effectiveLeft,
  effectiveRight,
  explorerEnabled,
  searchEnabled,
  bookmarksEnabled,
  graphAvailable,
  rightPanelAvailable,
  leftPanels,
  ribbonItems,
  workspace,
}: RibbonProps) {
  return (
    <nav className="ribbon workspace-ribbon side-dock-ribbon mod-left" aria-label={t("app.ribbonAria")}>
      {explorerEnabled && (
        <RibbonButton
          icon="folder"
          title={t("app.ribbonExplorer")}
          active={ws.leftSidebarOpen && effectiveLeft === "explorer"}
          onClick={() =>
            effectiveLeft === "explorer" && ws.leftSidebarOpen
              ? workspace.toggleLeftSidebar()
              : workspace.setLeftPanel("explorer")
          }
        />
      )}
      {searchEnabled && (
        <RibbonButton
          icon="search"
          title={t("app.ribbonSearch")}
          active={ws.leftSidebarOpen && effectiveLeft === "search"}
          onClick={() =>
            effectiveLeft === "search" && ws.leftSidebarOpen
              ? workspace.toggleLeftSidebar()
              : workspace.setLeftPanel("search")
          }
        />
      )}
      {bookmarksEnabled && (
        <RibbonButton
          icon="bookmark"
          title={t("app.ribbonBookmarks")}
          active={ws.leftSidebarOpen && effectiveLeft === "bookmarks"}
          onClick={() =>
            effectiveLeft === "bookmarks" && ws.leftSidebarOpen
              ? workspace.toggleLeftSidebar()
              : workspace.setLeftPanel("bookmarks")
          }
        />
      )}
      {graphAvailable && (
        <>
          <RibbonButton icon="graph" title={t("app.ribbonGraph")} onClick={() => workspace.openGraph()} />
          <RibbonButton icon="graph" title={t("app.ribbonGpuGraph")} onClick={() => workspace.openGpuGraph()} />
        </>
      )}
      <RibbonButton
        icon="command"
        title={t("app.ribbonPalette")}
        onClick={() => workspace.openModal("palette")}
      />
      {rightPanelAvailable("syntax-guide") && (
        <RibbonButton
          icon="help-circle"
          title={t("app.ribbonSyntaxGuide")}
          testid="ribbon-syntax-guide"
          active={ws.rightSidebarOpen && effectiveRight === "syntax-guide"}
          onClick={() => toggleRightRibbonPanel("syntax-guide", ws, effectiveRight, workspace)}
        />
      )}
      {rightPanelAvailable("tts") && (
        <RibbonButton
          icon="volume"
          title={t("app.ribbonTts")}
          testid="ribbon-tts"
          active={ws.rightSidebarOpen && effectiveRight === "tts"}
          onClick={() => toggleRightRibbonPanel("tts", ws, effectiveRight, workspace)}
        />
      )}
      {/* plugin-contributed sidebar panels (compat registerView): one selector button each */}
      {leftPanels.map((p) => (
        <button
          key={p.id}
          className={`ribbon-btn${ws.leftSidebarOpen && effectiveLeft === p.id ? " is-active" : ""}`}
          title={p.title}
          aria-label={p.title}
          data-testid={`sidebar-panel-btn-${p.id}`}
          onClick={() =>
            effectiveLeft === p.id && ws.leftSidebarOpen
              ? workspace.toggleLeftSidebar()
              : workspace.setLeftPanel(p.id)
          }
        >
          <SidebarPanelIcon panel={p} />
        </button>
      ))}
      {/* plugin-contributed ribbon icons (compat addRibbonIcon); els own their handlers */}
      <PluginElementHost
        items={ribbonItems}
        elClassName="ribbon-btn"
        testid="plugin-ribbon-items"
      />
      <div className="ribbon-spacer" />
      <RibbonButton
        icon={ws.theme === "dark" ? "sun" : "moon"}
        title={t("app.ribbonTheme")}
        onClick={() => workspace.toggleTheme()}
      />
      <RibbonButton icon="settings" title={t("app.ribbonSettings")} onClick={() => workspace.openModal("settings")} />
    </nav>
  );
}
