/**
 * Issue #275 — global settings search entry + keyboard-navigable result list.
 * Lives in its own file so SettingsModal.tsx only gains a small wiring block.
 */
import { useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import { useI18n } from "@core/i18n";
import { Icon } from "@app/icons";
import { sectionLabel, type SettingsSearchEntry } from "./settingsSearch";

export interface SettingsSearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  results: readonly SettingsSearchEntry[];
  onSelect: (entry: SettingsSearchEntry) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}

function resultContext(entry: SettingsSearchEntry): string {
  const parts = [
    entry.group,
    entry.plugin ?? (entry.kind === "section" ? null : sectionLabel(entry.sectionId)),
  ];
  return parts.filter((part): part is string => !!part).join(" · ");
}

export function SettingsSearchBox({
  value,
  onChange,
  results,
  onSelect,
  inputRef,
}: SettingsSearchBoxProps) {
  const t = useI18n();
  const [activeIndex, setActiveIndex] = useState(0);
  const open = value.trim() !== "";

  useEffect(() => {
    setActiveIndex(0);
  }, [value]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onChange("");
      return;
    }
    if (e.key === "ArrowDown" && results.length > 0) {
      e.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, results.length - 1));
      return;
    }
    if (e.key === "ArrowUp" && results.length > 0) {
      e.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (e.key === "Enter" && activeIndex >= 0 && results[activeIndex]) {
      e.preventDefault();
      onSelect(results[activeIndex]);
    }
  };

  return (
    <div className="settings-search-box">
      <div className="core-plugins-search settings-search-field">
        <Icon name="search" size={15} />
        <input
          ref={inputRef}
          type="text"
          value={value}
          placeholder={t("settings.searchPlaceholder")}
          spellCheck={false}
          role="combobox"
          aria-autocomplete="list"
          aria-label={t("settings.searchAria")}
          aria-controls={open ? "settings-search-results" : undefined}
          aria-expanded={open}
          data-testid="settings-search"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        {value !== "" && (
          <button
            type="button"
            className="settings-search-clear"
            aria-label={t("settings.searchClear")}
            data-testid="settings-search-clear"
            onClick={() => {
              onChange("");
              inputRef.current?.focus();
            }}
          >
            <Icon name="x" size={13} />
          </button>
        )}
      </div>
      {open && (
        <div
          className="settings-search-results"
          id="settings-search-results"
          role="listbox"
          aria-label={t("settings.searchAria")}
          data-testid="settings-search-results"
        >
          {results.length === 0 ? (
            <div className="settings-search-empty" data-testid="settings-search-empty">
              {t("settings.searchEmpty")}
            </div>
          ) : (
            results.map((entry, index) => (
              <button
                key={entry.id}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={`settings-search-result${index === activeIndex ? " is-active" : ""}`}
                data-testid={`settings-search-result-${index}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => onSelect(entry)}
              >
                <span className="settings-search-result-label">{entry.label}</span>
                <span className="settings-search-result-group">{resultContext(entry)}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
