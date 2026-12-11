import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import { cloudWarning, dismissCloudWarning } from "@core/cloudGuard";
import "./cloud-guard.scss";

/**
 * Dismissible warning bar shown when the open vault appears to be held by a
 * cloud drive with online-only placeholders. Renders nothing while the
 * probe is clean or has been dismissed.
 */
export function CloudGuardBanner() {
  const t = useI18n();
  const warning = useStore(cloudWarning);
  if (!warning.visible) return null;

  return (
    <div className="cloud-guard-banner" data-testid="cloud-guard-banner" role="note">
      <div className="cloud-guard-banner-body">
        <strong className="cloud-guard-banner-title">{t("cloudGuard.title")}</strong>
        <span className="cloud-guard-banner-text">{t("cloudGuard.body")}</span>
        <span className="cloud-guard-banner-advice">{t("cloudGuard.advice")}</span>
      </div>
      <button
        type="button"
        className="cloud-guard-banner-close"
        aria-label={t("cloudGuard.close")}
        title={t("cloudGuard.close")}
        onClick={dismissCloudWarning}
      >
        ×
      </button>
    </div>
  );
}
