"use client";

import { useEffect, useState, useId } from "react";
import PropTypes from "prop-types";
import { Button, Badge, Input, Modal, Select } from "@/shared/components";
import { AI_PROVIDERS, isAnthropicCompatibleProvider, isOpenAICompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import CustomApiOptions from "@/shared/components/CustomApiOptions";
import { nextConnectionName, planBulkAdd } from "@/shared/utils/bulkAdd";
import { validateBulkEntry, usesClaudeCodeModelCheck } from "@/shared/utils/bulkValidation";
import { importBulkApiKeys } from "@/shared/utils/bulkImport";
import AzureDeploymentPoolFields from "@/shared/components/AzureDeploymentPoolFields";
import { parseAzureDeploymentNames } from "open-sse/providers/azureDeployment.js";

const BULK_PLACEHOLDER = `name1|sk-key1\nname2|sk-key2\nsk-key-only-auto-named`;

export default function AddApiKeyModal({ isOpen, initialMode = "single", provider, providerName, isCompatible, isAnthropic, authType, authHint, website, proxyPools, error, existingNames, onSave, onBulkDone, onClose }) {
  const NONE_PROXY_POOL_VALUE = "__none__";
  const isOllamaLocal = provider === "ollama-local";
  const isCookie = authType === "cookie";
  const isXaiApiKey = provider === "xai" && !isCookie;
  const credentialLabel = isCookie ? "Cookie Value" : provider === "qoder" || provider === "qoder-cn" ? "Personal Access Token (PAT)" : "API Key";
  const credentialPlaceholder = isCookie
    ? (provider === "grok-web" ? "sso=xxxxx... or just the raw value" : "eyJhbGciOi...")
    : (isXaiApiKey ? "xai-..." : provider === "qoder" || provider === "qoder-cn" ? "pt-..." : "");

  const isAzure = provider === "azure";
  const isCloudflareAi = provider === "cloudflare-ai";
  const isCustomAnthropic = isAnthropicCompatibleProvider(provider);
  const isCustomApi = isCustomAnthropic || isOpenAICompatibleProvider(provider) || isCustomEmbeddingProvider(provider);
  // Capability, not identity: gating this on `provider === "bedrock"` left bedrock-xai with no
  // way to enter a profile at all, which is the same mistake as hardcoding the API-key exemption.
  const usesAwsCredentialForm =
    AI_PROVIDERS?.[provider]?.credentialForm === "aws";
  // Registry-declared: names the providerSpecificData field that stands in for an API key, so
  // a provider whose credential lives outside the key field can be saved without one.
  const apiKeyOptionalWith = AI_PROVIDERS?.[provider]?.apiKeyOptionalWith || null;
  const providerRegions = AI_PROVIDERS?.[provider]?.regions || null;
  const defaultRegion = AI_PROVIDERS?.[provider]?.defaultRegion || providerRegions?.[0]?.id || "";

  const [formData, setFormData] = useState({
    name: "",
    apiKey: "",
    defaultModel: "",
    priority: 1,
    proxyPoolId: NONE_PROXY_POOL_VALUE,
    ollamaHostUrl: "",
  });
  const [azureData, setAzureData] = useState({
    azureEndpoint: "",
    apiVersion: "2024-10-01-preview",
    deployment: "",
    deploymentMode: "fixed",
    deploymentNames: "",
    organization: "",
  });
  const azurePool = parseAzureDeploymentNames(azureData.deploymentNames);
  const [cloudflareData, setCloudflareData] = useState({ accountId: "" });
  const [bedrockData, setBedrockData] = useState({
    profile: "",
    region: "",
    accessKeyId: "",
    sessionToken: "",
  });
  const [region, setRegion] = useState(defaultRegion);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  // Separate from validationResult: the key can be accepted while the model the user
  // typed is rejected (wrong id, no access, not served by this gateway), and the two
  // failures need different fixes — so they get their own state and their own badge.
  const [modelChecking, setModelChecking] = useState(false);
  const [modelResult, setModelResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [executionModeState, setExecutionModeState] = useState({ provider, isOpen, value: "direct" });
  const executionModeHintId = useId();
  if (executionModeState.provider !== provider || executionModeState.isOpen !== isOpen) {
    setExecutionModeState({ provider, isOpen, value: "direct" });
  }
  const executionMode = executionModeState.value;
  const setExecutionMode = (value) => setExecutionModeState({ provider, isOpen, value });
  const [customApiOptionsState, setCustomApiOptionsState] = useState({ provider, isOpen, value: { anonymizeRequests: false, customApiSessionPinning: false } });
  if (customApiOptionsState.provider !== provider || customApiOptionsState.isOpen !== isOpen) {
    setCustomApiOptionsState({ provider, isOpen, value: { anonymizeRequests: false, customApiSessionPinning: false } });
  }
  const customApiOptions = customApiOptionsState.value;
  const requiresDirect = customApiOptions.anonymizeRequests || customApiOptions.customApiSessionPinning;
  const proxyPoolInputId = useId();
  const handleCustomApiOptionsChange = (value) => {
    setCustomApiOptionsState({ provider, isOpen, value });
    if (value.anonymizeRequests || value.customApiSessionPinning) setExecutionMode("direct");
    setValidationResult(null);
    setModelResult(null);
    setBulkResult(null);
  };
  const [cliDetecting, setCliDetecting] = useState(false);
  const [cliDetectError, setCliDetectError] = useState(null);

  // Prefill the connection name as "<provider> <n>" using the indexes already
  // taken. existingNames arrives as a new array every render, so depend on a
  // stable key to avoid resetting what the user is typing.
  const existingNamesKey = (existingNames || []).join("\n");
  useEffect(() => {
    if (!isOpen) return;
    const names = existingNamesKey ? existingNamesKey.split("\n") : [];
    // Reset to the suggested name whenever the dialog opens.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFormData((prev) => ({ ...prev, name: nextConnectionName(providerName || provider, names) }));
  }, [isOpen, providerName, provider, existingNamesKey]);

  const handleCommandCodeAutoImport = async () => {
    setCliDetecting(true);
    setCliDetectError(null);
    try {
      const res = await fetch("/api/oauth/commandcode/auto-import");
      const data = await res.json();
      if (data.found && data.apiKey) {
        setFormData((prev) => ({
          ...prev,
          name: prev.name || data.userName || data.keyName || "CommandCode CLI",
          apiKey: data.apiKey,
        }));
      } else {
        setCliDetectError(data.error || "Could not find Command Code credentials");
      }
    } catch {
      setCliDetectError("Failed to auto-import from Command Code CLI");
    } finally {
      setCliDetecting(false);
    }
  };
  const bulkPlaceholder = isCloudflareAi
    ? `name1|sk-key1|acc123456\nname2|sk-key2|def789012\nsk-key-only-auto-named`
    : provider === "qoder" || provider === "qoder-cn"
      ? `name1|pt-xxxxx\nname2|pt-yyyyy\npt-only-auto-named`
      : BULK_PLACEHOLDER;

  const [mode, setMode] = useState(usesAwsCredentialForm ? "single" : initialMode);
  const [bulkText, setBulkText] = useState("");
  const [bulkResult, setBulkResult] = useState(null);
  const [bulkError, setBulkError] = useState("");
  const [bulkProgress, setBulkProgress] = useState(null);
  const [importedNames, setImportedNames] = useState([]);
  const bulkInputId = useId();
  const handleClose = () => { if (!saving) onClose(); };

  const buildProviderSpecificData = () => {
    if (isCustomApi) {
      return {
        ...customApiOptions,
        ...(isCustomAnthropic ? { executionMode: requiresDirect ? "direct" : executionMode } : {}),
        ...(formData.proxyPoolId === NONE_PROXY_POOL_VALUE ? {} : { proxyPoolId: formData.proxyPoolId }),
      };
    }
    if (isOllamaLocal && formData.ollamaHostUrl.trim()) {
      return { baseUrl: formData.ollamaHostUrl.trim() };
    }
    if (isAzure) {
      return {
        azureEndpoint: azureData.azureEndpoint,
        apiVersion: azureData.apiVersion,
        deployment: azureData.deployment,
        deploymentMode: azureData.deploymentMode,
        ...(azureData.deploymentMode === "pool" ? { enabledModels: azurePool } : {}),
        organization: azureData.organization,
      };
    }
    if (isCloudflareAi) {
      return { accountId: cloudflareData.accountId };
    }
    if (usesAwsCredentialForm) {
      // Only send what the user filled in: an empty `profile` would otherwise select profile
      // mode and shadow static keys, since detectCredentialMode prefers a profile.
      const data = {};
      if (bedrockData.profile.trim()) data.profile = bedrockData.profile.trim();
      if (bedrockData.region.trim()) data.region = bedrockData.region.trim();
      if (bedrockData.accessKeyId.trim()) data.accessKeyId = bedrockData.accessKeyId.trim();
      if (bedrockData.sessionToken.trim()) data.sessionToken = bedrockData.sessionToken.trim();
      return Object.keys(data).length ? data : undefined;
    }
    if (providerRegions && region) {
      return { region };
    }
    return undefined;
  };

  // One place decides whether the credential requirement is met. The button's disabled state and
  // handleSubmit's early return both read it; encoding the rule twice is what let Save look
  // clickable while silently doing nothing for profile-only Bedrock connections.
  const apiKeySatisfied = () => {
    const psd = buildProviderSpecificData();
    if (apiKeyOptionalWith && psd?.[apiKeyOptionalWith]) return true;
    // AWS static keys are a pair: a secret alone saves a connection that can never sign.
    if (usesAwsCredentialForm) return !!formData.apiKey && !!psd?.accessKeyId;
    return !!formData.apiKey;
  };

  const runKeyCheck = async () => {
    try {
      const res = await fetch("/api/providers/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, apiKey: formData.apiKey, providerSpecificData: buildProviderSpecificData() }),
      });
      const data = await res.json().catch(() => ({}));
      return !!data.valid;
    } catch {
      return false;
    }
  };

  // One real completion against the model the user typed. Returns null when no model
  // was entered — the field is optional, so "not checked" must stay distinct from
  // "checked and failed".
  const runModelCheck = async () => {
    const model = formData.defaultModel.trim();
    if (!model) return null;
    try {
      const res = await fetch("/api/providers/validate-model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, apiKey: formData.apiKey, model, providerSpecificData: buildProviderSpecificData() }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.error && data.ok === undefined) return { ok: false, supported: true, error: data.error };
      return { ok: !!data.ok, supported: data.supported !== false, error: data.error || null, note: data.note || null, latencyMs: data.latencyMs ?? null };
    } catch {
      return { ok: false, supported: true, error: "Model check failed to run" };
    }
  };

  const handleValidate = async () => {
    setValidating(true);
    try {
      setValidationResult(await runKeyCheck() ? "success" : "failed");
    } finally {
      setValidating(false);
    }
  };

  const handleValidateModel = async () => {
    setModelChecking(true);
    try {
      setModelResult(await runModelCheck());
    } finally {
      setModelChecking(false);
    }
  };

  const handleSubmit = async () => {
    if (!provider) return;
    if (!isOllamaLocal && !apiKeySatisfied()) return;
    if (!isOllamaLocal) {
      // Non-ollama providers require a name
      if (!formData.name) return;
    }

    setSaving(true);
    try {
      setValidating(true);
      setValidationResult(null);
      setModelResult(null);
      let isValid;
      let modelCheck = null;
      const credential = {
        provider,
        apiKey: formData.apiKey,
        providerSpecificData: buildProviderSpecificData(),
        model: formData.defaultModel.trim(),
      };
      if (usesClaudeCodeModelCheck(credential)) {
        setValidating(false);
        setModelChecking(true);
        const result = await validateBulkEntry(credential);
        isValid = result.keyValid;
        modelCheck = result.modelResult;
        setModelResult(modelCheck);
        setModelChecking(false);
      } else {
        isValid = await runKeyCheck();
        setValidating(false);
        // A rejected direct key cannot complete a model request either.
        if (isValid) {
          setModelChecking(true);
          modelCheck = await runModelCheck();
          setModelResult(modelCheck);
          setModelChecking(false);
        }
      }
      setValidationResult(isValid ? "success" : "failed");

      // A model the user named that does not answer is not a working connection, so
      // it stays "unknown" until a later test proves otherwise. A provider that
      // cannot be model-probed at all does not count against the key.
      const modelOk = !modelCheck || modelCheck.ok || modelCheck.supported === false;

      await onSave({
        name: formData.name || (isOllamaLocal ? "Ollama Local" : ""),
        apiKey: formData.apiKey,
        defaultModel: isCompatible ? formData.defaultModel.trim() : undefined,
        priority: formData.priority,
        proxyPoolId: formData.proxyPoolId === NONE_PROXY_POOL_VALUE ? null : formData.proxyPoolId,
        testStatus: isValid && modelOk ? "active" : "unknown",
        providerSpecificData: buildProviderSpecificData()
      });
    } finally {
      setValidating(false);
      setModelChecking(false);
      setSaving(false);
    }
  };

  const handleBulkSubmit = async () => {
    if (saving) return;
    const lines = bulkText.split("\n").filter((line) => planBulkAdd([line], [], { isCloudflareAi }).length > 0);
    // Plan collision-free names against existing connections so a generated
    // "Key N" never matches a saved name (which the backend would upsert /
    // overwrite instead of inserting). See bulkAdd.js for the full rationale.
    const plan = planBulkAdd(lines, [...(existingNames || []), ...importedNames], { isCloudflareAi });
    if (!plan.length) {
      setBulkError("Enter at least one API key. Use one key per line, or name|apiKey.");
      return;
    }
    setSaving(true);
    setBulkResult(null);
    setBulkError("");
    setBulkProgress({ completed: 0, total: plan.length });
    try {
      const result = await importBulkApiKeys({
        provider, entries: plan,
        providerSpecificData: buildProviderSpecificData(),
        defaultModel: isCompatible ? formData.defaultModel.trim() : undefined,
        priority: formData.priority,
        proxyPoolId: formData.proxyPoolId === NONE_PROXY_POOL_VALUE ? null : formData.proxyPoolId,
        onProgress: setBulkProgress,
      });
      setBulkResult(result);
      // Preserve successful names even if refreshing the connection list fails.
      const failedIndexes = new Set(result.failedIndexes);
      setImportedNames((names) => [...names, ...plan.filter((_, index) => !failedIndexes.has(index)).map((entry) => entry.name)]);
      // Keep only failed lines so retrying cannot re-add successful keys.
      setBulkText(result.failedIndexes.map((index) => lines[index]).join("\n"));
      if (result.success > 0 && onBulkDone) await onBulkDone();
    } finally {
      setSaving(false);
      setBulkProgress(null);
    }
  };

  if (!provider) return null;

  return (
    <Modal isOpen={isOpen} title={`Add ${providerName || provider} ${credentialLabel}`} onClose={handleClose}>
      <div className="flex flex-col gap-4" aria-busy={saving}>
        {/* Mode switcher. Hidden for AWS credentials: bulk lines carry only a key, so a
            Bedrock entry would be saved with no access key id or profile and never work. */}
        {!usesAwsCredentialForm && (
          <div className="flex gap-2">
            <Button size="sm" variant={mode === "single" ? "primary" : "ghost"} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-main ${mode === "single" ? "bg-brand-700 hover:bg-brand-800" : ""}`} disabled={saving} aria-pressed={mode === "single"} onClick={() => { setMode("single"); setBulkResult(null); setBulkError(""); }}>Single</Button>
            <Button size="sm" variant={mode === "bulk" ? "primary" : "ghost"} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-main ${mode === "bulk" ? "bg-brand-700 hover:bg-brand-800" : ""}`} disabled={saving} aria-pressed={mode === "bulk"} onClick={() => { setMode("bulk"); setBulkResult(null); setBulkError(""); }}>Bulk Add</Button>
          </div>
        )}

        {isCustomAnthropic && (
          <div className="flex flex-col gap-1.5">
            <label className="flex min-h-10 items-center gap-2 text-sm font-medium text-text-main cursor-pointer">
              <input
                type="checkbox"
                checked={executionMode === "claude-code"}
                onChange={(e) => setExecutionMode(e.target.checked ? "claude-code" : "direct")}
                disabled={saving || requiresDirect}
                aria-describedby={`${executionModeHintId} ${executionModeHintId}-header`}
                className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              />
              Use server Claude Code
            </label>
            <p id={executionModeHintId} className="text-xs text-text-muted">
              {requiresDirect ? "Request anonymization and session pinning use direct execution." : "Other clients use server Claude Code; Claude Code clients connect directly."}
            </p>
            <p id={`${executionModeHintId}-header`} className="text-xs text-text-muted break-words">
              Unrecognized clients can opt in with <code>x-9router-client-mode: harness</code>.
            </p>
          </div>
        )}

        {isCustomApi && (
          <>
            <CustomApiOptions value={customApiOptions} onChange={handleCustomApiOptionsChange} disabled={saving} />
            <Select
              label="Proxy Pool"
              id={proxyPoolInputId}
              aria-label="Proxy Pool"
              value={formData.proxyPoolId}
              onChange={(event) => { setFormData({ ...formData, proxyPoolId: event.target.value }); setValidationResult(null); setModelResult(null); setBulkResult(null); }}
              disabled={saving}
              options={[
                { value: NONE_PROXY_POOL_VALUE, label: "None" },
                ...(proxyPools || []).map((pool) => ({ value: pool.id, label: `${pool.name}${pool.isActive === false ? " (inactive)" : ""}` })),
              ]}
              hint={(proxyPools || []).length === 0 ? "Create an active proxy pool in Proxy Pools to use session pinning." : undefined}
            />
          </>
        )}

        {mode === "bulk" && (
          <div className="flex flex-col gap-3">
            <label htmlFor={bulkInputId} className="text-sm font-medium text-text-main">API keys</label>
            <p id={`${bulkInputId}-hint`} className="text-xs text-text-muted">
              {isCloudflareAi
                ? <>One key per line. Format: <code>name|apiKey|accountId</code> or just <code>apiKey</code> (auto-named by index).</>
                : provider === "qoder" || provider === "qoder-cn"
                  ? <>One PAT per line. Format: <code>name|pt-...</code> or just <code>pt-...</code> (auto-named by index).</>
                  : <>One key per line. Format: <code>name|apiKey</code> or just <code>apiKey</code> (auto-named by index).</>
              }
            </p>
            <textarea
              id={bulkInputId}
              aria-describedby={`${bulkInputId}-hint`}
              aria-invalid={!!bulkError}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded border border-text-muted bg-surface-2 p-2 text-[16px] sm:text-sm text-text-main font-mono resize-y min-h-[140px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-main"
              placeholder={bulkPlaceholder}
              value={bulkText}
              onChange={(e) => { setBulkText(e.target.value); setBulkError(""); }}
              disabled={saving}
            />
            {isCompatible && (
              <div className="flex flex-col gap-1.5">
                <Input
                  label="Default Model (optional)"
                  value={formData.defaultModel}
                  onChange={(e) => { setFormData({ ...formData, defaultModel: e.target.value }); setBulkResult(null); }}
                  placeholder={isAnthropic ? "claude-3-5-sonnet-latest" : "gpt-4o-mini"}
                  disabled={saving}
                />
                <p className="text-xs text-text-muted">Each valid key checks this model before it is saved.</p>
              </div>
            )}
            {bulkResult && (
              <div role="status" className="text-sm text-text-main">
                {bulkResult.success} added{bulkResult.failed > 0 ? `, ${bulkResult.failed} failed. Retry the remaining keys.` : "."}
                {(bulkResult.modelsPassed > 0 || bulkResult.modelsFailed > 0) && (
                  <p className="text-xs">Models: {bulkResult.modelsPassed} passed, {bulkResult.modelsFailed} failed</p>
                )}
              </div>
            )}
            {bulkError && <p role="alert" className="text-sm text-text-main">{bulkError}</p>}
            {bulkProgress && <p role="status" className="text-sm text-text-main">Adding {bulkProgress.completed} of {bulkProgress.total} keys...</p>}
            <div className="flex gap-2">
              <Button onClick={handleBulkSubmit} fullWidth className="min-h-11 bg-brand-700 hover:bg-brand-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-main" disabled={saving || !bulkText.trim()}>
                {saving ? "Adding..." : "Add All Keys"}
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth className="min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-main" disabled={saving}>Cancel</Button>
            </div>
          </div>
        )}

        {mode === "single" && (<>
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={isOllamaLocal ? "Ollama Local" : "Production Key"}
        />
        {isOllamaLocal && (
          <div className="flex gap-2">
            <Input
              label="Ollama Host URL"
              value={formData.ollamaHostUrl}
              onChange={(e) => setFormData({ ...formData, ollamaHostUrl: e.target.value })}
              placeholder="http://localhost:11434"
              className="flex-1"
            />
            <div className="pt-7">
              <Button onClick={handleValidate} disabled={validating || saving} variant="secondary">
                {validating ? "Checking..." : "Check"}
              </Button>
            </div>
          </div>
        )}
        {provider === "commandcode" && (
          <div className="flex items-center justify-between p-3 rounded bg-accent/10 border border-accent/20">
            <div>
              <div className="text-xs font-medium text-text-main">Command Code CLI detected?</div>
              <div className="text-xs text-text-muted">Import API key directly from ~/.commandcode/auth.json</div>
              {cliDetectError && <div className="text-xs text-red-700 dark:text-red-400 mt-1">{cliDetectError}</div>}
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={handleCommandCodeAutoImport}
              disabled={cliDetecting || saving}
            >
              {cliDetecting ? "Importing..." : "Import from CLI"}
            </Button>
          </div>
        )}
        {!isOllamaLocal && (
          <div className="flex gap-2">
            <Input
              label={credentialLabel}
              type={isCookie ? "text" : "password"}
              value={formData.apiKey}
              onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
              placeholder={credentialPlaceholder}
              className="flex-1"
            />
            <div className="pt-7">
              <Button onClick={handleValidate} disabled={!apiKeySatisfied() || validating || saving} variant="secondary">
                {validating ? "Checking..." : "Check"}
              </Button>
            </div>
          </div>
        )}
        {isXaiApiKey && (
          <p className="text-xs text-text-muted">
            Use a direct xAI API key from console.x.ai. This is separate from Grok Build OAuth.
          </p>
        )}
        {isCookie && authHint && (
          <p className="text-xs text-text-muted">
            {authHint}
            {website && (
              <>
                {" "}
                <a href={website} target="_blank" rel="noopener noreferrer" className="text-primary underline">
                  Open {website.replace(/^https?:\/\//, "")}
                </a>
              </>
            )}
          </p>
        )}
        {providerRegions && (
          <Select
            label="Region"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            options={providerRegions.map((r) => ({ value: r.id, label: r.label }))}
          />
        )}
        {isCompatible && (
          <div className="flex gap-2">
            <Input
              label="Default Model (optional)"
              value={formData.defaultModel}
              onChange={(e) => { setFormData({ ...formData, defaultModel: e.target.value }); setModelResult(null); }}
              placeholder={isAnthropic ? "claude-3-5-sonnet-latest" : "gpt-4o-mini"}
              className="flex-1"
            />
            <div className="pt-6">
              <Button
                onClick={handleValidateModel}
                disabled={!formData.defaultModel.trim() || (!formData.apiKey && !isOllamaLocal) || modelChecking || saving}
                variant="secondary"
              >
                {modelChecking ? "Checking..." : "Check Model"}
              </Button>
            </div>
          </div>
        )}
        {isOllamaLocal && (
          <p className="text-xs text-text-muted">
            Leave blank to use <code>http://localhost:11434</code>. For remote Ollama, enter the full host URL (e.g. <code>http://192.168.1.10:11434</code>).
          </p>
        )}
        {(validationResult || modelResult) && (
          <div className="flex flex-wrap items-center gap-2">
            {validationResult && (
              <Badge variant={validationResult === "success" ? "success" : "error"}>
                {validationResult === "success" ? "Key valid" : "Key invalid"}
              </Badge>
            )}
            {modelResult && (
              <Badge variant={modelResult.ok ? "success" : (modelResult.supported === false ? "warning" : "error")}>
                {modelResult.ok
                  ? `Model responded${modelResult.latencyMs ? ` (${modelResult.latencyMs}ms)` : ""}`
                  : modelResult.supported === false
                    ? "Model check unavailable"
                    : "Model failed"}
              </Badge>
            )}
          </div>
        )}
        {modelResult && !modelResult.ok && modelResult.error && (
          <p className="text-xs text-yellow-400 break-words">{modelResult.error}</p>
        )}
        {modelResult?.ok && modelResult.note && (
          <p className="text-xs text-text-muted break-words">{modelResult.note}</p>
        )}
        {error && (
          <p className="text-xs text-red-500 break-words">{error}</p>
        )}
        {isCompatible && (
          <p className="text-xs text-text-muted">
            Optional. Enter the model ID exactly as your compatible endpoint expects it — it is saved as the connection default, and &quot;Check Model&quot; sends one short completion to confirm it answers.
          </p>
        )}
        {isCloudflareAi && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Cloudflare Workers AI</h3>
            <Input
              label="Account ID"
              value={cloudflareData.accountId}
              onChange={(e) => setCloudflareData({ ...cloudflareData, accountId: e.target.value })}
              placeholder="abc123def456..."
            />
            <p className="text-xs text-text-muted mt-2">
              Find your Account ID in the right sidebar of <a href="https://dash.cloudflare.com" target="_blank" rel="noopener noreferrer" className="text-primary underline">dash.cloudflare.com</a>
            </p>
          </div>
        )}
        {usesAwsCredentialForm && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">AWS Bedrock Credentials</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="AWS Profile (SSO — recommended)"
                value={bedrockData.profile}
                onChange={(e) => setBedrockData({ ...bedrockData, profile: e.target.value })}
                placeholder="my-sso-profile"
              />
              <Input
                label="Region"
                value={bedrockData.region}
                onChange={(e) => setBedrockData({ ...bedrockData, region: e.target.value })}
                placeholder="us-east-1"
              />
            </div>
            <p className="text-xs text-text-muted mt-2">
              Set a profile from <code>~/.aws/config</code> and leave the API key empty, then run
              {" "}<code>aws sso login --profile {bedrockData.profile || "my-sso-profile"}</code>.
              Credentials refresh automatically.
            </p>
            <div className="flex flex-col gap-3 mt-4">
              <Input
                label="Access Key ID (only for static keys)"
                value={bedrockData.accessKeyId}
                onChange={(e) => setBedrockData({ ...bedrockData, accessKeyId: e.target.value })}
                placeholder="AKIA..."
              />
              <Input
                label="Session Token (only for temporary ASIA… keys)"
                type="password"
                value={bedrockData.sessionToken}
                onChange={(e) => setBedrockData({ ...bedrockData, sessionToken: e.target.value })}
                placeholder="FwoGZXIvYXdz..."
              />
            </div>
            <p className="text-xs text-text-muted mt-2">
              For static keys instead: put the AWS <strong>secret</strong> access key in the API Key
              field above and the access key id here. A profile, if set, takes precedence.
            </p>
          </div>
        )}
        {isAzure && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Azure OpenAI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="Azure Endpoint"
                value={azureData.azureEndpoint}
                onChange={(e) => setAzureData({ ...azureData, azureEndpoint: e.target.value })}
                placeholder="https://your-resource.openai.azure.com"
              />
              <Input
                label="Deployment Name"
                value={azureData.deployment}
                onChange={(e) => setAzureData({ ...azureData, deployment: e.target.value })}
                placeholder="gpt-4"
              />
              <Input
                label="API Version"
                value={azureData.apiVersion}
                onChange={(e) => setAzureData({ ...azureData, apiVersion: e.target.value })}
                placeholder="2024-10-01-preview"
              />
              <AzureDeploymentPoolFields data={azureData} onChange={setAzureData} />
              <Input
                label="Organization"
                value={azureData.organization}
                onChange={(e) => setAzureData({ ...azureData, organization: e.target.value })}
                placeholder="Organization ID"
              />
            </div>
          </div>
        )}

        <Input
          label="Priority"
          type="number"
          value={formData.priority}
          onChange={(e) => setFormData({ ...formData, priority: Number.parseInt(e.target.value) || 1 })}
        />

        {!isCustomApi && <Select
          label="Proxy Pool"
          value={formData.proxyPoolId}
          onChange={(e) => setFormData({ ...formData, proxyPoolId: e.target.value })}
          options={[
            { value: NONE_PROXY_POOL_VALUE, label: "None" },
            ...(proxyPools || []).map((pool) => ({ value: pool.id, label: pool.name })),
          ]}
          placeholder="None"
        />}

        {!isCustomApi && (proxyPools || []).length === 0 && (
          <p className="text-xs text-text-muted">
            No active proxy pools available. Create one in Proxy Pools page first.
          </p>
        )}

        <p className="text-xs text-text-muted">
          Legacy manual proxy fields are still accepted by API for backward compatibility.
        </p>

        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={saving || (!isOllamaLocal && (!formData.name || !apiKeySatisfied())) || (isAzure && (!azureData.azureEndpoint || !azureData.deployment || !azureData.organization || (azureData.deploymentMode === "pool" && !azurePool.length))) || (isCloudflareAi && !cloudflareData.accountId)}>
            {saving ? "Saving..." : "Save"}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth disabled={saving}>
            Cancel
          </Button>
        </div>
        </>)}
      </div>
    </Modal>
  );
}

AddApiKeyModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  initialMode: PropTypes.oneOf(["single", "bulk"]),
  provider: PropTypes.string,
  providerName: PropTypes.string,
  isCompatible: PropTypes.bool,
  isAnthropic: PropTypes.bool,
  authType: PropTypes.string,
  authHint: PropTypes.string,
  website: PropTypes.string,
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  })),
  error: PropTypes.string,
  existingNames: PropTypes.arrayOf(PropTypes.string),
  onSave: PropTypes.func.isRequired,
  onBulkDone: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
