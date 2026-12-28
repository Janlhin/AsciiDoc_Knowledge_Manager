import { Icon } from "@app/icons";
import { useI18n, type I18nKey } from "@core/i18n";
import "./doc-tools.scss";

/**
 * Issue #70: rendered in place of a doc-tool view when its plugin is disabled.
 * Replacing the view unmounts it, so its report store subscriptions and
 * re-run handlers are torn down. The same shell mirrors GraphDisabledPlaceholder.
 */
interface DocToolDisabledPlaceholderProps {
  /** lucide icon name rendered above the title. */
  icon: string;
  /** title i18n key. */
  titleKey: I18nKey;
  /** desc i18n key; defaults to the shared doctools.disabledDesc. */
  descKey?: I18nKey;
  /** test id so the App shell's gating and tests can identify the placeholder. */
  testId: string;
}

export function DocToolDisabledPlaceholder({
  icon,
  titleKey,
  descKey = "doctools.disabledDesc",
  testId,
}: DocToolDisabledPlaceholderProps) {
  const t = useI18n();
  return (
    <div className="doc-tools-empty" data-testid={testId}>
      <div className="doc-tools-empty-card">
        <Icon name={icon} size={30} />
        <div className="doc-tools-empty-title">{t(titleKey)}</div>
        <div className="doc-tools-empty-hint">{t(descKey)}</div>
      </div>
    </div>
  );
}
