/**
 * A6: include-expansion warning bar for the reading view.
 *
 * Shows a collapsible summary at the top of the preview when some `include::`
 * partials were not expanded or were truncated (remote target, out-of-jail,
 * cycle, over-limit, unresolved or read-failed). The bar renders nothing when
 * the warning list is empty, so clean previews keep their old layout.
 *
 * The reason buckets are localized here; the raw warning message rides along
 * as supplementary detail.
 */
import { useMemo, useState } from "react";
import { Icon } from "@app/icons";
import { useI18n, type I18nKey } from "@core/i18n";
import type { IncludeWarning } from "@core/includeExpand";
import {
  summarizeIncludeWarnings,
  type IncludeWarningReason,
} from "@core/adocWarnings";

const REASON_KEYS: Record<IncludeWarningReason, I18nKey> = {
  remote: "preview.warnRemote",
  escape: "preview.warnEscape",
  cycle: "preview.warnCycle",
  limit: "preview.warnLimit",
  missing: "preview.warnMissing",
  readFailed: "preview.warnReadFailed",
  other: "preview.warnOther",
};

export function IncludeWarningBar({ warnings }: { warnings: ReadonlyArray<IncludeWarning> }) {
  const t = useI18n();
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => summarizeIncludeWarnings(warnings), [warnings]);

  if (summary.total === 0) return null;

  return (
    <div className="adoc-warning-bar" data-testid="include-warning-bar">
      <button
        type="button"
        className="adoc-warning-bar-header"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="include-warning-toggle"
      >
        <Icon
          name="chevron-down"
          size={14}
          className={open ? "" : "is-collapsed"}
          aria-hidden="true"
        />
        <span>{t("preview.includeWarnings", { n: summary.total })}</span>
      </button>
      {open && (
        <ul className="adoc-warning-bar-list" data-testid="include-warning-list">
          {summary.entries.map((entry, i) => (
            <li key={i} className="adoc-warning-item">
              <span className="adoc-warning-reason">{t(REASON_KEYS[entry.reason])}</span>
              <span className="adoc-warning-line">
                {t("preview.includeWarningLine", { line: entry.line })}
              </span>
              <span className="adoc-warning-message">{entry.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
