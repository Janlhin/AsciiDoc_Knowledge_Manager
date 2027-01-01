/**
 * #400 — options dialog for the batch HTML site package export.
 *
 * The Explorer folder menu and the SearchPanel "export results" action only
 * drop a one-shot `workspace.exportSiteRequest`; this host (mounted once by the
 * shell) turns it into a small modal with the two export options and then
 * calls `exportNotesSite`:
 *
 * - Include images (default OFF): keep attachments out of the package so a
 *   folder with hundreds of MB of attachments does not end up inside the ZIP;
 *   turn it on for fully self-contained pages (images inlined as data: URIs).
 * - Rewrite internal links: bound to the persisted
 *   `geode.exportPreserveInternalLinks` setting (default OFF).
 */
import { useState } from "react";
import { useApp } from "@app/AppContext";
import { useStore } from "@core/store";
import { useI18n } from "@core/i18n";
import {
  exportPreserveInternalLinks,
  setExportPreserveInternalLinks,
} from "@core/exportSettings";
import { exportNotesSite } from "./exportSite";
import "./siteDialog.scss";

export function ExportSiteDialog() {
  const app = useApp();
  const t = useI18n();
  const request = useStore(app.workspace.exportSiteRequest);
  const preserveLinks = useStore(exportPreserveInternalLinks);
  const [includeImages, setIncludeImages] = useState(false);

  if (request === null) return null;
  const close = () => app.workspace.exportSiteRequest.set(null);
  const confirm = () => {
    const current = request;
    app.workspace.exportSiteRequest.set(null);
    void exportNotesSite(app, current.title, current.paths, {
      includeImages,
      preserveInternalLinks: preserveLinks,
    });
  };

  return (
    <div
      className="modal-overlay"
      data-testid="export-site-dialog"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className="modal-panel export-site-dialog"
        role="dialog"
        aria-label={t("export.siteDialogAria")}
      >
        <div className="export-site-title">{t("export.siteDialogTitle", { title: request.title })}</div>
        <div className="export-site-desc">
          {t("export.siteDialogDesc", { count: request.paths.length })}
        </div>
        <div className="export-site-options">
          <label className="export-site-option">
            <input
              type="checkbox"
              data-testid="export-site-include-images"
              checked={includeImages}
              onChange={(e) => setIncludeImages(e.target.checked)}
            />
            <span className="export-site-option-text">
              <span className="export-site-option-name">{t("export.siteIncludeImages")}</span>
              <span className="export-site-option-desc">{t("export.siteIncludeImagesDesc")}</span>
            </span>
          </label>
          <label className="export-site-option">
            <input
              type="checkbox"
              data-testid="export-site-preserve-links"
              checked={preserveLinks}
              onChange={(e) => setExportPreserveInternalLinks(e.target.checked)}
            />
            <span className="export-site-option-text">
              <span className="export-site-option-name">{t("export.sitePreserveLinks")}</span>
              <span className="export-site-option-desc">{t("export.sitePreserveLinksDesc")}</span>
            </span>
          </label>
        </div>
        <div className="export-site-actions">
          <button type="button" data-testid="export-site-cancel" onClick={close}>
            {t("export.siteCancel")}
          </button>
          <button
            type="button"
            className="is-primary"
            data-testid="export-site-confirm"
            onClick={confirm}
          >
            {t("export.siteConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
