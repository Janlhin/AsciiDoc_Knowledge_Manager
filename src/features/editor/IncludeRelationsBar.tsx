/**
 * #387: direct `include::` assembly relations for the open AsciiDoc document.
 *
 * Shows "被 N 篇引用" (included by) and "本文件引入了哪些片段" (includes),
 * with one clickable link per resolved vault path. Renders nothing when the
 * current file has no include relations, so ordinary notes keep their layout.
 */
import { useI18n } from "@core/i18n";
import type { IncludeRelations } from "@core/docsAsCode";

export function IncludeRelationsBar({
  relations,
  onJump,
}: {
  relations: IncludeRelations;
  onJump: (path: string) => void;
}) {
  const t = useI18n();
  if (relations.includedBy.length === 0 && relations.includes.length === 0) return null;

  return (
    <div className="adoc-include-relations" data-testid="include-relations-bar">
      {relations.includedBy.length > 0 && (
        <div className="adoc-include-relations-row">
          <span className="adoc-include-relations-label">
            {t("editor.includeIncludedBy", { n: relations.includedBy.length })}
          </span>
          {relations.includedBy.map((path) => (
            <button
              type="button"
              key={path}
              className="adoc-include-relations-link"
              data-target={path}
              title={path}
              onClick={() => onJump(path)}
            >
              {path}
            </button>
          ))}
        </div>
      )}
      {relations.includes.length > 0 && (
        <div className="adoc-include-relations-row">
          <span className="adoc-include-relations-label">{t("editor.includeIncludes")}</span>
          {relations.includes.map((path) => (
            <button
              type="button"
              key={path}
              className="adoc-include-relations-link"
              data-target={path}
              title={path}
              onClick={() => onJump(path)}
            >
              {path}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
