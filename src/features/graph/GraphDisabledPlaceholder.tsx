import { Icon } from "@app/icons";
import { useI18n } from "@core/i18n";

/**
 * Issue #70: rendered in place of the CPU/GPU graph view when the graph plugin
 * is disabled. Replacing the view unmounts it, so its rAF loop, force
 * simulation, event listeners and GPU layout worker are torn down.
 */
export function GraphDisabledPlaceholder() {
  const t = useI18n();
  return (
    <div className="graph-empty" data-testid="graph-disabled-placeholder">
      <div className="graph-empty-card">
        <Icon name="graph" size={30} />
        <div className="graph-empty-title">{t("graph.disabledTitle")}</div>
        <div className="graph-empty-hint">{t("graph.disabledDesc")}</div>
      </div>
    </div>
  );
}
