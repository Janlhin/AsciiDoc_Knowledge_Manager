import { useEffect, useRef } from "react";
import type * as React from "react";
import { useApp } from "../AppContext";
import type { SidebarPanelContribution } from "@core/plugins";
import { Icon } from "../icons";

/* ---------------- pieces ---------------- */

/** Drag handle on the inner edge of a sidebar. */
function SidebarResizer({ side }: { side: "left" | "right" }) {
  const app = useApp();
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side === "left" ? app.workspace.state.get().leftWidth : app.workspace.state.get().rightWidth;
    const onMove = (ev: MouseEvent) => {
      if (ev.buttons === 0) {
        // mouseup happened outside the window — treat as drag end
        cleanup();
        return;
      }
      const dx = ev.clientX - startX;
      app.workspace.setSidebarWidth(side, side === "left" ? startW + dx : startW - dx);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  };
  return (
    <div
      className={`sidebar-resizer sidebar-resizer-${side}`}
      data-testid={`resizer-${side}`}
      onMouseDown={onMouseDown}
    />
  );
}

/**
 * Hosts plugin-owned DOM elements (compat ribbon icons / status bar items).
 * `display: contents` makes each el a direct flex item of the surrounding
 * ribbon/status-bar container, so they pick up the native layout. The els
 * carry their own event handlers — we only append/remove them.
 */
function PluginElementHost({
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

/**
 * Hosts a plugin-owned sidebar panel body (compat registerView custom views).
 * Same append/remove pattern as PluginElementHost; keyed by panel id so a
 * panel switch unmounts the old element before the new one is appended.
 */
function SidebarPanelHost({ panel }: { panel: SidebarPanelContribution }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.appendChild(panel.el);
    return () => {
      if (panel.el.parentNode === host) host.removeChild(panel.el);
    };
  }, [panel]);
  return (
    <div ref={hostRef} className="sidebar-panel-host" data-testid={`sidebar-panel-${panel.id}`} />
  );
}

/**
 * True when the markup parses to exactly one root element and that element is
 * an <svg> (no siblings). Anything else falls back to the letter icon instead
 * of being injected via dangerouslySetInnerHTML.
 */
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
function SidebarPanelIcon({ panel }: { panel: SidebarPanelContribution }) {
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

function RibbonButton(props: {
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

/**
 * C5: dedicated collapse/expand affordance for a sidebar. Always rendered (an
 * overlay anchored to `.app-body`); `offset` is the live pixel distance of the
 * sidebar↔main border from the matching edge, so it tracks resize + collapse.
 * Chevron points inward to collapse when open, outward to expand when closed.
 */
function SidebarToggle(props: {
  side: "left" | "right";
  open: boolean;
  offset: number;
  label: string;
  onToggle: () => void;
}) {
  const inward = props.side === "left" ? "chevron-left" : "chevron-right";
  const outward = props.side === "left" ? "chevron-right" : "chevron-left";
  return (
    <button
      className={`sidebar-toggle sidebar-toggle-${props.side}`}
      style={props.side === "left" ? { left: props.offset } : { right: props.offset }}
      aria-label={props.label}
      title={props.label}
      data-testid={`sidebar-toggle-${props.side}`}
      onClick={props.onToggle}
    >
      <Icon name={props.open ? inward : outward} size={14} />
    </button>
  );
}

export { SidebarResizer, PluginElementHost, SidebarPanelHost, SidebarPanelIcon, RibbonButton, SidebarToggle };
