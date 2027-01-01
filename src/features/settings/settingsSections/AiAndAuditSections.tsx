import {
  useEffect,
  useState,
} from "react";
import { confirmAction } from "@core/confirm";
import { auditConfigStore, setAuditRuleEnabled, updateAuditConfig } from "@core/auditSettings";
import { applyRequireDiff, setApplyRequireDiff } from "@core/llm/applySettings";
import { AUDIT_CATEGORIES, type AuditCategory } from "@core/audit/docAudit";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import { aiApplyRequireDiff, setAiApplyRequireDiff } from "@core/settingsBatch3";
import { auditRequiredAttributesForAdoc, setAuditRequiredAttributesForAdoc } from "@core/issue388Settings";
import { testProvider } from "@core/llm/client";
import {
  listSecretNames,
  secretDelete,
  secretExists,
  secretIdleTimeoutMinutes,
  secretSet,
  setSecretIdleTimeoutMinutes,
} from "@core/llm/secrets";
import {
  addProvider,
  activeLlmProviderId,
  isProviderUsable,
  llmProviders,
  removeProvider,
  setActiveLlmProvider,
  uniqueProviderId,
  updateProvider,
} from "@core/llm/store";
import {
  defaultSecretName,
  PROVIDER_PRESETS,
  providerFromPreset,
  type LlmProvider,
} from "@core/llm/types";

export { KeychainSection, AiSection, DocAuditSection, ProviderEditor };

/* ---------------- Keychain ---------------- */

function KeychainSection() {
  const t = useI18n();
  const [names, setNames] = useState<string[]>(() => listSecretNames());
  const idleTimeout = useStore(secretIdleTimeoutMinutes);

  const remove = async (name: string) => {
    const ok = await confirmAction(
      `${t("settings.keychainDelete")}: ${name}`,
      t("settings.section.keychain"),
    );
    if (!ok) return;
    await secretDelete(name).catch(() => {});
    setNames(listSecretNames());
  };

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.keychain")}</h2>
      {/* Issue #405 (settings batch 2): idle auto-relock minutes (1–120) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.secretIdleTimeout")}</div>
          <div className="setting-desc">{t("settings.secretIdleTimeoutDesc")}</div>
        </div>
        <input
          type="number"
          min={1}
          max={120}
          step={1}
          className="settings-text-input"
          value={idleTimeout}
          aria-label={t("settings.secretIdleTimeout")}
          data-testid="settings-secret-idle-timeout"
          onChange={(e) => {
            const minutes = Number(e.target.value);
            if (Number.isFinite(minutes)) setSecretIdleTimeoutMinutes(minutes);
          }}
        />
      </div>
      {names.length === 0 ? (
        <div className="setting-item" data-testid="settings-keychain-empty">
          <div className="setting-info">
            <div className="setting-desc">{t("settings.keychainEmpty")}</div>
          </div>
        </div>
      ) : (
        <div className="settings-card">
          <div className="setting-item">
            <div className="setting-info">
              <div className="setting-desc">{t("settings.keychainHint")}</div>
            </div>
          </div>
          {names.map((name) => (
            <div className="setting-item" key={name} data-testid={`settings-keychain-${name}`}>
              <div className="setting-info">
                <div className="setting-name">{name}</div>
              </div>
              <button
                className="settings-action-btn"
                onClick={() => void remove(name)}
                data-testid={`settings-keychain-delete-${name}`}
              >
                {t("settings.keychainDelete")}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ---------------- AI models (ADKM) ---------------- */

function AiSection() {
  const t = useI18n();
  const providers = useStore(llmProviders);
  const activeId = useStore(activeLlmProviderId);
  const requireDiff = useStore(applyRequireDiff);
  /* Issue #482: require a line-level diff before AI suggestions are applied (default ON) */
  const applyDiff = useStore(aiApplyRequireDiff);
  const [presetId, setPresetId] = useState<string>(PROVIDER_PRESETS[0]?.id ?? "custom");
  const [selectedId, setSelectedId] = useState<string>(activeId);
  const selected = providers.find((p) => p.id === selectedId) ?? providers[0] ?? null;

  const add = () => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (preset === undefined) return;
    const id = uniqueProviderId(preset.id, providers);
    const provider = providerFromPreset(preset, id);
    addProvider(provider);
    setActiveLlmProvider(provider.id);
    setSelectedId(provider.id);
  };

  return (
    <section>
      <h2 className="settings-heading">{t("settings.aiHeading")}</h2>
      <div className="settings-card">
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.aiPreset")}</div>
            <div className="setting-desc">{t("settings.aiDesc")}</div>
          </div>
          <div className="ai-preset-row">
            <select
              className="settings-text-input"
              value={presetId}
              aria-label={t("settings.aiPreset")}
              data-testid="settings-ai-preset"
              onChange={(e) => setPresetId(e.target.value)}
            >
              {PROVIDER_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
            <button className="settings-action-btn" onClick={add} data-testid="settings-ai-add">
              {t("settings.aiAdd")}
            </button>
          </div>
        </div>

        {/* Issue #482: gate AI suggestion apply behind a line-level diff */}
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.aiApplyRequireDiff")}</div>
            <div className="setting-desc">{t("settings.aiApplyRequireDiffDesc")}</div>
          </div>
          <button
            className={`settings-toggle${applyDiff ? " is-on" : ""}`}
            role="switch"
            aria-checked={applyDiff}
            aria-label={t("settings.aiApplyRequireDiff")}
            data-testid="settings-ai-apply-require-diff-toggle"
            onClick={() => setAiApplyRequireDiff(!applyDiff)}
          >
            <span className="settings-toggle-thumb" />
          </button>
        </div>
      </div>

      {/* #478: applying AI proofreading findings always requires the diff confirm unless turned off */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiApplyRequireDiff")}</div>
          <div className="setting-desc">{t("settings.aiApplyRequireDiffDesc")}</div>
        </div>
        <button
          className={`settings-toggle${requireDiff ? " is-on" : ""}`}
          role="switch"
          aria-checked={requireDiff}
          aria-label={t("settings.aiApplyRequireDiff")}
          data-testid="settings-ai-apply-require-diff"
          onClick={() => setApplyRequireDiff(!requireDiff)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {providers.length === 0 ? (
        <div className="setting-item" data-testid="settings-ai-empty">
          <div className="setting-info">
            <div className="setting-desc">{t("settings.aiEmpty")}</div>
          </div>
        </div>
      ) : (
        <>
          <div className="ai-provider-tabs" role="tablist" aria-label={t("settings.aiHeading")}>
            {providers.map((entry) => (
              <button
                key={entry.id}
                role="tab"
                aria-selected={selected?.id === entry.id}
                className={`ai-provider-tab${selected?.id === entry.id ? " is-active" : ""}`}
                data-testid={`settings-ai-provider-${entry.id}`}
                onClick={() => setSelectedId(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          {selected !== null && <ProviderEditor key={selected.id} provider={selected} />}
        </>
      )}
    </section>
  );
}

function DocAuditSection() {
  const t = useI18n();
  const cfg = useStore(auditConfigStore);
  const requiredAttrsForAdoc = useStore(auditRequiredAttributesForAdoc);

  const toggleRow = (category: AuditCategory, enabled: boolean) => (
    <div className="setting-item" key={category}>
      <div className="setting-info">
        <div className="setting-name">{t(`docaudit.cat.${category}` as Parameters<typeof t>[0])}</div>
      </div>
      <button
        className={`settings-toggle${enabled ? " is-on" : ""}`}
        role="switch"
        aria-checked={enabled}
        aria-label={t(`docaudit.cat.${category}` as Parameters<typeof t>[0])}
        data-testid={`settings-audit-rule-${category}`}
        onClick={() => setAuditRuleEnabled(category, !enabled)}
      >
        <span className="settings-toggle-thumb" />
      </button>
    </div>
  );

  const jump = Number.isFinite(cfg.maxHeadingLevelJump) ? cfg.maxHeadingLevelJump : 1;

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.docAudit")}</h2>
      <p className="setting-desc">{t("settings.auditRulesDesc")}</p>

      {AUDIT_CATEGORIES.map((cat) => toggleRow(cat, cfg.rules[cat] !== false))}

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditMaxJump")}</div>
        </div>
        <input
          className="settings-text-input"
          type="number"
          min={1}
          max={6}
          value={jump}
          aria-label={t("settings.auditMaxJump")}
          data-testid="settings-audit-max-jump"
          onChange={(e) => {
            const n = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(n)) {
              updateAuditConfig({ maxHeadingLevelJump: Math.max(1, Math.min(6, n)) });
            }
          }}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditSingleH1")}</div>
        </div>
        <button
          className={`settings-toggle${cfg.requireSingleH1 ? " is-on" : ""}`}
          role="switch"
          aria-checked={cfg.requireSingleH1}
          aria-label={t("settings.auditSingleH1")}
          data-testid="settings-audit-single-h1"
          onClick={() => updateAuditConfig({ requireSingleH1: !cfg.requireSingleH1 })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditPunctuation")}</div>
        </div>
        <button
          className={`settings-toggle${cfg.punctuationEnabled ? " is-on" : ""}`}
          role="switch"
          aria-checked={cfg.punctuationEnabled}
          aria-label={t("settings.auditPunctuation")}
          data-testid="settings-audit-punctuation"
          onClick={() => updateAuditConfig({ punctuationEnabled: !cfg.punctuationEnabled })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditRequiredFields")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={cfg.requiredFrontmatter.join(", ")}
          placeholder="title"
          spellCheck={false}
          aria-label={t("settings.auditRequiredFields")}
          data-testid="settings-audit-required-fields"
          onChange={(e) => updateAuditConfig({
            requiredFrontmatter: e.target.value.split(",").map((s) => s.trim()).filter(Boolean),
          })}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditRequiredAttributesForAdoc")}</div>
          <div className="setting-desc">{t("settings.auditRequiredAttributesForAdocDesc")}</div>
        </div>
        <button
          className={`settings-toggle${cfg.auditRequiredAttributesForAdoc ? " is-on" : ""}`}
          role="switch"
          aria-checked={cfg.auditRequiredAttributesForAdoc}
          aria-label={t("settings.auditRequiredAttributesForAdoc")}
          data-testid="settings-audit-adoc-attributes"
          onClick={() => updateAuditConfig({
            auditRequiredAttributesForAdoc: !cfg.auditRequiredAttributesForAdoc,
          })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      {/* #388: required fields check reads AsciiDoc header attributes */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditRequiredAttributesForAdoc")}</div>
          <div className="setting-desc">{t("settings.auditRequiredAttributesForAdocDesc")}</div>
        </div>
        <button
          className={`settings-toggle${requiredAttrsForAdoc ? " is-on" : ""}`}
          role="switch"
          aria-checked={requiredAttrsForAdoc}
          aria-label={t("settings.auditRequiredAttributesForAdoc")}
          data-testid="settings-audit-required-attributes-for-adoc"
          onClick={() => setAuditRequiredAttributesForAdoc(!requiredAttrsForAdoc)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
    </section>
  );
}

function ProviderEditor({ provider }: { provider: LlmProvider }) {
  const t = useI18n();
  const [form, setForm] = useState<LlmProvider>(provider);
  const [keyInput, setKeyInput] = useState("");
  const [keyStored, setKeyStored] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    if (form.secretName === "") {
      setKeyStored(false);
      return;
    }
    void secretExists(form.secretName).then((exists) => {
      if (alive) setKeyStored(exists);
    });
    return () => {
      alive = false;
    };
  }, [form.secretName]);

  const patch = (next: Partial<LlmProvider>) => setForm((prev) => ({ ...prev, ...next }));

  /**
   * Persist form + optional new key. Returns the saved provider so callers
   * (test connection) act on exactly what was written, not stale state.
   */
  const persist = async (): Promise<LlmProvider | null> => {
    if (!isProviderUsable(form)) {
      setStatus({ kind: "err", text: t("settings.aiRequired") });
      return null;
    }
    const trimmedKey = keyInput.trim();
    const secretName =
      form.secretName !== ""
        ? form.secretName
        : trimmedKey !== ""
          ? defaultSecretName(form.id)
          : "";
    const next: LlmProvider = {
      ...form,
      label: form.label.trim() === "" ? form.id : form.label.trim(),
      secretName,
    };
    if (secretName !== "" && trimmedKey !== "") {
      await secretSet(secretName, trimmedKey);
      setKeyInput("");
      setKeyStored(true);
    }
    updateProvider(next);
    setForm(next);
    return next;
  };

  const save = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const saved = await persist();
      if (saved !== null) setStatus({ kind: "info", text: t("settings.aiSaved") });
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setStatus({ kind: "info", text: t("settings.aiTesting") });
    try {
      const saved = await persist();
      if (saved === null) return;
      const result = await testProvider(saved);
      setStatus({
        kind: "ok",
        text: t("settings.aiTestOk", { reply: result.reply }),
      });
    } catch (e) {
      setStatus({
        kind: "err",
        text: t("settings.aiTestFail", {
          message: e instanceof Error ? e.message : String(e),
        }),
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = await confirmAction(
      t("settings.aiRemoveConfirm").replace("{label}", form.label),
      t("settings.aiHeading"),
    );
    if (!ok) return;
    if (form.secretName !== "") await secretDelete(form.secretName).catch(() => {});
    removeProvider(form.id);
  };

  const clearKey = async () => {
    if (form.secretName === "") return;
    await secretDelete(form.secretName).catch(() => {});
    setKeyStored(false);
    setKeyInput("");
  };

  return (
    <div className="settings-card ai-editor" data-testid={`settings-ai-editor-${form.id}`}>
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiLabel")}</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={form.label}
          onChange={(e) => patch({ label: e.target.value })}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiBaseUrl")}</div>
          <div className="setting-desc">…/v1</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={form.baseUrl}
          placeholder="https://api.example.com/v1"
          spellCheck={false}
          onChange={(e) => patch({ baseUrl: e.target.value })}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiModel")}</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={form.model}
          spellCheck={false}
          onChange={(e) => patch({ model: e.target.value })}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiKey")}</div>
          <div className="setting-desc">
            {keyStored ? t("settings.aiKeyStored") : t("settings.aiKeyHint")}
            {form.secretName === "" && ` · ${t("settings.aiLocalNoKey")}`}
          </div>
        </div>
        <div className="ai-key-row">
          <input
            type="password"
            className="settings-text-input"
            value={keyInput}
            placeholder={t("settings.aiKeyPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setKeyInput(e.target.value)}
          />
          {keyStored && (
            <button className="settings-action-btn" onClick={() => void clearKey()}>
              {t("settings.keychainDelete")}
            </button>
          )}
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiTemperature")}</div>
        </div>
        <input
          type="number"
          className="settings-text-input"
          min={0}
          max={2}
          step={0.1}
          value={form.temperature}
          onChange={(e) => {
            const value = Number(e.target.value);
            patch({ temperature: Number.isFinite(value) ? Math.min(2, Math.max(0, value)) : 0 });
          }}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.aiMaxTokens")}</div>
        </div>
        <input
          type="number"
          className="settings-text-input"
          min={1}
          step={1}
          value={form.maxTokens ?? ""}
          onChange={(e) => {
            const raw = e.target.value.trim();
            if (raw === "") {
              patch({ maxTokens: undefined });
              return;
            }
            const value = Number(raw);
            patch({
              maxTokens:
                Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined,
            });
          }}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-desc">{t("settings.aiDesc")}</div>
        </div>
        <div className="ai-editor-actions">
          <button
            className="settings-action-btn"
            disabled={busy}
            onClick={() => void save()}
            data-testid="settings-ai-save"
          >
            {t("settings.aiSave")}
          </button>
          <button
            className="settings-action-btn"
            disabled={busy}
            onClick={() => void test()}
            data-testid="settings-ai-test"
          >
            {busy ? t("settings.aiTesting") : t("settings.aiTest")}
          </button>
          <button
            className="settings-action-btn"
            disabled={busy}
            onClick={() => void remove()}
            data-testid="settings-ai-remove"
          >
            {t("settings.aiRemove")}
          </button>
        </div>
      </div>

      {status !== null && (
        <div className="setting-item">
          <div className="setting-info">
            <div className={`setting-desc ai-status-${status.kind}`} data-testid="settings-ai-status">
              {status.text}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

