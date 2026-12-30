import type { SidebarPanelContribution } from "@core/plugins";
import { sanitizeSvgIconMarkup } from "@core/iconSvg";

/** Selector icon for a plugin sidebar panel: sanitized <svg> markup, or the title's first letter. */
export function SidebarPanelIcon({ panel }: { panel: SidebarPanelContribution }) {
  const safeSvg = panel.iconSvg ? sanitizeSvgIconMarkup(panel.iconSvg) : null;
  if (safeSvg) {
    return (
      <span
        className="sidebar-panel-icon"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: safeSvg }}
      />
    );
  }
  return (
    <span className="sidebar-panel-icon sidebar-panel-icon-fallback" aria-hidden="true">
      {panel.title.charAt(0).toUpperCase()}
    </span>
  );
}
