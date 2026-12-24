import { Icon } from "@app/icons";
import { useI18n } from "@core/i18n";

/**
 * Issue #70: rendered in place of the attachment preview view when the
 * attachment plugin is disabled. Replacing the view unmounts it, so its blob
 * URLs, object-URL revokes and format-previewer subscriptions are torn down.
 */
export function AttachmentDisabledPlaceholder() {
  const t = useI18n();
  return (
    <div className="attachment-view" data-testid="attachment-disabled-placeholder">
      <div className="attachment-placeholder">
        <Icon name="file-text" size={30} />
        <span className="attachment-name">{t("attachment.disabledTitle")}</span>
        <span className="attachment-meta">{t("attachment.disabledDesc")}</span>
      </div>
    </div>
  );
}
