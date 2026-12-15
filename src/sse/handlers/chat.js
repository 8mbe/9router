import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { detectClientTool, isClaudeCodeClient } from "open-sse/utils/clientDetector.js";
import { getClaudeCodeContinuation } from "open-sse/shared/claudeCode/sessions.js";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { CLAUDE_CODE } from "open-sse/config/claudeCodeConstants.js";
import { assertNoClaudeCodeLoop } from "open-sse/shared/claudeCode/loopGuard.js";
import { isClaudeCodeRuntimeClient } from "open-sse/shared/claudeCode/policy.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { resolveAutoCombo } from "../services/autoCombo.js";
import { markAutoComboHealthy, markAutoComboUnavailable } from "open-sse/services/autoComboHealth.js";
import { checkFallbackError } from "open-sse/services/accountFallback.js";
import { AUTO_COMBO_STREAM_ERROR_TYPES, AUTO_COMBO_STREAM_FRAME_LIMIT } from "open-sse/config/autoComboConstants.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels, extractClientApiKey } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

const runtimeRequestContexts = new WeakMap();
const runtimeClientModes = new Set([CLAUDE_CODE.directMode, CLAUDE_CODE.executionMode, "harness"]);

async function getRuntimeRequestContext(request, body, apiKey) {
  if (request && runtimeRequestContexts.has(request)) return runtimeRequestContexts.get(request);
  const resolveContext = async () => {
    const declaredMode = request?.headers?.get(CLAUDE_CODE.clientModeHeader)?.trim().toLowerCase() || null;
    if (declaredMode && !runtimeClientModes.has(declaredMode)) {
      const error = new Error("Invalid x-9router-client-mode: expected direct, claude-code, or harness");
      error.statusCode = HTTP_STATUS.BAD_REQUEST;
      throw error;
    }
    const headers = request?.headers ? Object.fromEntries(request.headers.entries()) : {};
    // Client declarations select a route; they never authenticate a session owner.
    const runtimeClientTool = isClaudeCodeClient(headers) ? "claude" : detectClientTool(headers, body);
    const clientMode = runtimeClientTool === "claude" ? CLAUDE_CODE.executionMode : declaredMode;
    const presentedKey = extractClientApiKey(request) || apiKey;
    const keyRecord = presentedKey ? await getApiKeyByKey(presentedKey) : null;
    return {
      runtimeOwnerId: keyRecord?.isActive && keyRecord.id ? `api-key:${keyRecord.id}` : "anonymous:local",
      runtimeConversationId: request?.headers?.get(CLAUDE_CODE.sessionHeader)?.trim() || null,
      clientMode,
      runtimeClientTool,
    };
  };
  const context = resolveContext();
  if (request) runtimeRequestContexts.set(request, context);
  return context;
}

function runtimeContinuationError(error) {
  const status = Number(error?.statusCode);
  return errorResponse(status >= 400 && status <= 599 ? status : 409,
    error?.message || "Claude Code session cannot be resumed", { "x-should-retry": "false" });
}

function preventResponseFallback(response) {
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  try { assertNoClaudeCodeLoop(request.headers); }
  catch (error) { return runtimeContinuationError(error); }
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, contextMarker);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, contextMarker),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Bare model name with no provider prefix and no explicit combo/alias: route
  // it across every connected provider that carries the model (auto-combo).
  // Known working members go first; failed members remain as later fallbacks.
  const autoCombo = await resolveAutoCombo(modelStr, settings);
  if (autoCombo && autoCombo.models.length > 0) {
    const trackedSingleModel = (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, contextMarker);
    // Capacity adapters apply here exactly as they do to a hand-built combo: a
    // single-provider auto-combo must still be able to borrow a vision model.
    const autoAugmented = augmentModelsWithCapacityAdapter(autoCombo.models, requiredCapabilities, settings);
    const autoAdapterAdded = autoAugmented.filter((m) => !autoCombo.models.includes(m));

    if (autoAugmented.length === 1) {
      log.info("AUTOCOMBO", `"${modelStr}" → ${autoAugmented[0]} (only provider carrying it)`);
      return trackedSingleModel(body, autoAugmented[0]);
    }

    // An adapter-only expansion of a single provider follows the adapter's own
    // strategy, the same as the solo path below.
    const autoStrategy = autoCombo.models.length === 1
      ? getActiveAdapterStrategy(requiredCapabilities, settings)
      : "fallback";
    const failedNote = autoCombo.benched.length ? `, previous failures: ${autoCombo.benched.join(", ")}` : "";
    log.info("AUTOCOMBO", `"${modelStr}" → ${autoAugmented.length} members: ${autoAugmented.join(", ")}${failedNote}`);

    return handleComboChat({
      body,
      models: autoAugmented,
      handleSingleModel: withCapacityAdapterStripping(trackedSingleModel, autoAdapterAdded),
      log,
      comboName: `auto:${modelStr}`,
      comboStrategy: autoStrategy,
      comboStickyLimit: settings.comboStickyRoundRobinLimit,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, contextMarker),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, contextMarker = null) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, contextMarker);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, contextMarker),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  const member = modelStr.includes("/") ? modelStr : `${provider}/${model}`;
  return withAutoComboHealth(() => handleProviderModelChat(
    body, modelInfo, clientRawRequest, request, apiKey, contextMarker
  ))(body, member);
}

async function handleProviderModelChat(body, { provider, model }, clientRawRequest, request, apiKey, contextMarker) {
  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";
  let runtimeContext = null;
  let runtimeContinuation = null;
  if (provider.startsWith(CLAUDE_CODE.providerPrefix)) {
    try {
      runtimeContext = await getRuntimeRequestContext(request, body, apiKey);
      if (isClaudeCodeRuntimeClient({ clientMode: runtimeContext.clientMode, clientTool: runtimeContext.runtimeClientTool })) {
        runtimeContinuation = getClaudeCodeContinuation(body, {
          ownerId: runtimeContext.runtimeOwnerId,
          provider,
          conversationId: runtimeContext.runtimeConversationId,
        });
      }
    } catch (error) {
      return runtimeContinuationError(error);
    }
  }

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const requestedModel = contextMarker ? `${model}[${contextMarker}]` : model;
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel,
      ...(runtimeContinuation ? { preferredConnectionId: runtimeContinuation.connectionId } : {}),
    });
    // Account selection's preferred connection is a soft hint for normal calls.
    // A suspended tool invocation must resume on its original account.
    if (runtimeContinuation && (!credentials || credentials.allRateLimited || credentials.connectionId !== runtimeContinuation.connectionId)) {
      return runtimeContinuationError({ statusCode: 409, message: "Claude Code session's upstream connection is unavailable" });
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      // Carry the stripped `[1m]` marker to the executor: the 1M-context beta
      // flag is re-attached to anthropic-beta there, per provider and model.
      credentials: {
        ...refreshedCredentials,
        ...(contextMarker ? { contextMarker } : {}),
        ...(runtimeContext || {}),
        ...(runtimeContext && request?.url ? { runtimeRequestUrl: request.url } : {}),
        ...(runtimeContinuation ? { runtimeSessionId: runtimeContinuation.sessionId } : {}),
      },
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ...(runtimeContext || {}),
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model, provider);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    }).catch((error) => {
      if (!runtimeContinuation) throw error;
      const response = runtimeContinuationError({
        statusCode: error?.statusCode || HTTP_STATUS.BAD_GATEWAY,
        message: "Claude Code runtime failed while resuming this session",
      });
      return { success: false, status: response.status, response };
    });

    if (result.success) return result.response;
    if (runtimeContinuation || result.response?.headers?.get("x-should-retry") === "false") {
      return preventResponseFallback(result.response);
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}

/**
 * Track concrete provider/model outcomes for combo ordering and the dashboard.
 * Streaming successes are recorded when the body finishes without an error.
 */
function withAutoComboHealth(handleSingleModel) {
  return async (body, modelStr) => {
    let response;
    try {
      response = await handleSingleModel(body, modelStr);
    } catch (error) {
      recordAutoComboFailure(modelStr, HTTP_STATUS.BAD_GATEWAY, error?.message || String(error));
      throw error;
    }
    // Session conflicts and committed runtime turns describe this conversation,
    // rather than the provider/model's availability for another conversation.
    if (!response?.ok && response?.headers?.get("x-should-retry") === "false") return response;
    try {
      if (response?.ok) {
        if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
          return observeAutoComboStream(response, modelStr);
        }
        if (response.headers.get("content-type")?.includes("application/json")) {
          const payload = await response.clone().json().catch(() => null);
          if (payload?.error) {
            const error = payload.error;
            const code = Number(error?.status || error?.code);
            const status = code >= 400 && code <= 599 ? code : HTTP_STATUS.BAD_GATEWAY;
            recordAutoComboFailure(modelStr, status, typeof error === "string" ? error : error?.message || JSON.stringify(error));
            return new Response(response.body, { status, headers: response.headers });
          }
        }
        markAutoComboHealthy(modelStr);
      } else if (response?.status) {
        const errorText = await response.clone().text().catch(() => response.statusText || "");
        recordAutoComboFailure(modelStr, response.status, errorText);
      }
    } catch {
      // Health bookkeeping must never break the response path.
    }
    return response;
  };
}

function recordAutoComboFailure(member, status, errorText) {
  const { shouldFallback } = checkFallbackError(status, errorText);
  if (!shouldFallback) return;
  const until = markAutoComboUnavailable(member, status, errorText || null);
  log.warn("AUTOCOMBO", `${member} failed, cooldown until ${new Date(until).toISOString()} (${status})`);
}

function observeAutoComboStream(response, member) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let failed = false;
  let receivedData = false;
  let canceled = false;
  let discardingFrame = false;
  let observationComplete = true;

  function inspectFrame(frame) {
    const lines = frame.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let payload;
    try { payload = JSON.parse(data); } catch { return; }
    receivedData = true;
    const error = payload?.error || payload?.response?.error;
    if (!error && !AUTO_COMBO_STREAM_ERROR_TYPES.has(event) && !AUTO_COMBO_STREAM_ERROR_TYPES.has(payload?.type)) return;
    if (failed) return;
    failed = true;
    const status = Number(error?.status || error?.code || payload?.status);
    recordAutoComboFailure(member, status >= 400 && status <= 599 ? status : HTTP_STATUS.BAD_GATEWAY,
      typeof error === "string" ? error : error?.message || JSON.stringify(payload));
  }

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (canceled) return;
        if (done) {
          pending += decoder.decode();
          if (pending.trim()) inspectFrame(pending);
          if (!failed && receivedData && observationComplete) markAutoComboHealthy(member);
          reader.releaseLock();
          controller.close();
          return;
        }
        let decoded = decoder.decode(value, { stream: true });
        if (discardingFrame) {
          const boundary = decoded.match(/\r?\n\r?\n/);
          if (!boundary) {
            controller.enqueue(value);
            return;
          }
          decoded = decoded.slice(boundary.index + boundary[0].length);
          discardingFrame = false;
        }
        pending += decoded;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop() || "";
        for (const frame of frames) {
          if (frame.length <= AUTO_COMBO_STREAM_FRAME_LIMIT) inspectFrame(frame);
          else observationComplete = false;
        }
        if (pending.length > AUTO_COMBO_STREAM_FRAME_LIMIT) {
          pending = "";
          discardingFrame = true;
          observationComplete = false;
        }
        controller.enqueue(value);
      } catch (error) {
        if (canceled) return;
        if (!failed) recordAutoComboFailure(member, HTTP_STATUS.BAD_GATEWAY, error?.message || String(error));
        reader.releaseLock();
        controller.error(error);
      }
    },
    cancel(reason) {
      canceled = true;
      return reader.cancel(reason).finally(() => reader.releaseLock());
    },
  }, { highWaterMark: 0 });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}
