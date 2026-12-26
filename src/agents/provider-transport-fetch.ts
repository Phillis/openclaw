import type { ModelFetchOptions } from "@openclaw/ai";
import {
  emitModelTransportDebug,
  emitModelTransportError,
  formatModelTransportDebugUrl,
} from "@openclaw/ai/diagnostics";
import { parseRetryAfterHeadersSeconds as parseRetryAfterSeconds } from "@openclaw/ai/internal/retry-after";
import {
  asFiniteNumberInRange,
  clampPositiveTimerTimeoutMs,
  parseStrictFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import {
  isManagedProxyActive,
  withTrustedEnvProxyGuardedFetchMode,
} from "../infra/net/fetch-guard.js";
import { wrapGuardedBodyStream } from "../infra/net/guarded-body-stream.js";
import { shouldUseEnvHttpProxyForUrl } from "../infra/net/proxy-env.js";
import { formatModelTransportContext } from "../llm/model-transport-context.js";
import {
  claimTargetedProbeFetch,
  waitForOrdinaryProviderSend,
} from "../llm/provider-rate-limit.js";
import type { Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import {
  readDebugProxyChildUpstreamEnv,
  resolveEnabledDebugProxySettings,
} from "../proxy-capture/env.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { isRetryableProviderHttpStatus } from "./failover/retry-evidence.js";
import {
  formatProviderErrorPayload,
  ProviderHttpError,
  readResponseTextLimited,
  summarizeProviderTransportError,
  truncateErrorDetail,
} from "./provider-http-errors.js";
import {
  attachLocalServiceDiagnostics,
  getLocalServiceDiagnosticTail,
} from "./provider-local-service-diagnostics.js";
import { withLocalServiceResponseDiagnostics } from "./provider-local-service-response.js";
import type { ProviderLocalServiceLease } from "./provider-local-service-target.js";
import { ensureModelProviderLocalService } from "./provider-local-service.js";
import {
  resolveProviderTransportSsrFPolicy,
  withModelProviderNetworkRemediation,
} from "./provider-network-policy.js";
import {
  buildProviderRequestDispatcherPolicy,
  getModelProviderRequestRouteFacts,
  getModelProviderRequestTransport,
  mergeModelProviderRequestOverrides,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import { redactProviderResponseErrorText } from "./provider-request-header-redaction.js";
import { fetchWithProviderHttpGuard } from "./provider-transport-dispatcher-pool.js";
import { requestBodyHasStreamTrue } from "./provider-transport-request-body.js";
import { swapSecretSentinelsForEgress } from "./provider-transport-secret-egress.js";
import {
  cancelReaderBestEffort,
  findSseEventEnd,
  hasReadableSseData,
  isProviderJsonContentType,
  prepareOpenAISdkSseResponse,
} from "./provider-transport-sse.js";

const DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS = 60;
const OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES = 2 * 1024;
const log = createSubsystemLogger("provider-transport-fetch");

const PLAIN_DECIMAL_NUMBER_RE = /^\d+(?:\.\d+)?$/;

function shouldSanitizeOpenAISdkSseResponse(model: Model): boolean {
  return (
    model.provider !== "openai" ||
    URL.parse(model.baseUrl)?.hostname.toLowerCase() !== "api.openai.com"
  );
}

type OpenAISdkStreamBodyKind = "html" | "json" | "sse" | "unknown";

function classifyOpenAISdkStreamBodyPrefix(text: string): OpenAISdkStreamBodyKind {
  const trimmed = text.replace(/^\uFEFF/u, "").trimStart();
  if (!trimmed) {
    return "unknown";
  }
  if (trimmed.startsWith("<")) {
    return "html";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "json";
  }
  if (/^(?::|(?:data|event|id|retry)(?::|\r?\n|\r))/u.test(trimmed)) {
    return "sse";
  }
  const end = findSseEventEnd(text);
  if (end !== -1 && hasReadableSseData(text.slice(0, end))) {
    return "sse";
  }
  return "unknown";
}

async function classifyOpenAISdkStreamBody(response: Response): Promise<OpenAISdkStreamBodyKind> {
  const reader = response.clone().body?.getReader();
  if (!reader) {
    return "unknown";
  }

  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (total < OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = OPENAI_SDK_STREAM_CONTENT_SNIFF_BYTES - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      total += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      const kind = classifyOpenAISdkStreamBodyPrefix(text);
      if (kind !== "unknown") {
        return kind;
      }
    }
    text += decoder.decode();
    return classifyOpenAISdkStreamBodyPrefix(text);
  } finally {
    void cancelReaderBestEffort(reader);
  }
}

function withOpenAISdkStreamContentType(response: Response, contentType: string): Response {
  const normalized = new Response(response.body, response);
  normalized.headers.set("content-type", contentType);
  return normalized;
}

async function normalizeOpenAISdkStreamContentType(params: {
  response: Response;
  model: Model;
  release: () => Promise<void>;
  localServiceLease?: ProviderLocalServiceLease;
}): Promise<Response> {
  const contentType = params.response.headers.get("content-type") ?? "";
  if (!params.response.ok || !params.response.body) {
    return params.response;
  }
  if (/\btext\/event-stream\b/i.test(contentType)) {
    return params.response;
  }
  const isJson = isProviderJsonContentType(contentType);
  if (isJson || !contentType.trim()) {
    const kind = await classifyOpenAISdkStreamBody(params.response).catch(() => "unknown" as const);
    if (kind === "sse") {
      return withOpenAISdkStreamContentType(params.response, "text/event-stream; charset=utf-8");
    }
    if (isJson) {
      return params.response;
    }
    if (kind === "json") {
      return withOpenAISdkStreamContentType(params.response, "application/json; charset=utf-8");
    }
  }
  const body = await readResponseTextLimited(params.response).catch(() => "");
  await params.release().catch(() => undefined);
  params.localServiceLease?.release();
  const hint =
    "OpenAI-compatible streamed responses must be text/event-stream or JSON; got " +
    `${contentType || "missing content-type"}. Check the provider baseUrl; ` +
    "OpenAI-compatible APIs commonly require a /v1 path prefix.";
  throw new ProviderHttpError(`${params.model.provider}/${params.model.id}: ${hint}`, {
    status: params.response.status,
    code: "invalid_provider_content_type",
    type: "invalid_response",
    body,
  });
}

function resolveMaxSdkRetryWaitSeconds(): number | undefined {
  const raw = process.env.OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS?.trim();
  if (!raw) {
    return DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS;
  }

  if (/^(?:0|false|off|none|disabled)$/i.test(raw)) {
    return undefined;
  }

  if (!PLAIN_DECIMAL_NUMBER_RE.test(raw)) {
    return DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS;
  }

  return (
    asFiniteNumberInRange(parseStrictFiniteNumber(raw), {
      min: 0,
      minExclusive: true,
      max: Number.MAX_SAFE_INTEGER,
    }) ?? DEFAULT_MAX_SDK_RETRY_WAIT_SECONDS
  );
}

function shouldBypassLongSdkRetry(response: Response): boolean {
  const maxWaitSeconds = resolveMaxSdkRetryWaitSeconds();
  if (maxWaitSeconds === undefined) {
    return false;
  }

  const status = response.status;
  if (!isRetryableProviderHttpStatus(status)) {
    return false;
  }

  const retryAfterSeconds = parseRetryAfterSeconds(response.headers, Date.now(), status);
  if (retryAfterSeconds !== undefined) {
    return retryAfterSeconds > maxWaitSeconds;
  }

  return status === 429;
}

function buildManagedResponse(
  response: Response,
  release: () => Promise<void>,
  refreshTimeout?: () => void,
  localServiceLease?: ProviderLocalServiceLease,
  signal?: AbortSignal,
): Response {
  const finalizeLocalServiceLease = () => {
    localServiceLease?.release();
  };
  if (!response.body) {
    void release().finally(finalizeLocalServiceLease);
    return response;
  }
  const wrappedBody = wrapGuardedBodyStream({
    body: response.body,
    task: "http:provider:body",
    cleanup: () => release().finally(finalizeLocalServiceLease),
    refreshTimeout,
    mapError: localServiceLease
      ? (error) => attachLocalServiceDiagnostics(error, localServiceLease, signal)
      : undefined,
  });
  return new Response(wrappedBody, response);
}

function resolveModelRequestPolicy(model: Model) {
  const debugProxy = resolveEnabledDebugProxySettings();
  const usesHttps = URL.parse(model.baseUrl)?.protocol === "https:";
  const proxyEnv =
    usesHttps && debugProxy?.required && !isManagedProxyActive()
      ? readDebugProxyChildUpstreamEnv()
      : undefined;
  const explicitDebugProxyUrl = usesHttps && !proxyEnv ? debugProxy?.proxyUrl : undefined;
  const request = mergeModelProviderRequestOverrides(getModelProviderRequestTransport(model), {
    proxy: explicitDebugProxyUrl
      ? {
          mode: "explicit-proxy",
          url: explicitDebugProxyUrl,
        }
      : undefined,
  });
  const routeFacts = getModelProviderRequestRouteFacts(model);
  const requestConfig = resolveProviderRequestPolicyConfig({
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    ...(routeFacts ? { routeFacts } : {}),
    capability: "llm",
    transport: "stream",
    request,
  });
  return { requestConfig, proxyEnv };
}

export function resolveModelRequestTimeoutMs(
  model: Model,
  timeoutMs: number | undefined,
): number | undefined {
  return clampPositiveTimerTimeoutMs(
    timeoutMs === undefined
      ? (model as { requestTimeoutMs?: unknown }).requestTimeoutMs
      : timeoutMs,
  );
}

export function buildGuardedModelFetch(
  model: Model,
  timeoutMs?: number,
  options?: ModelFetchOptions,
): typeof fetch {
  const assertAuthCurrent = getProviderAuthAuthority(model);
  const { requestConfig, proxyEnv } = resolveModelRequestPolicy(model);
  const dispatcherPolicy = buildProviderRequestDispatcherPolicy(requestConfig);
  const requestTimeoutMs = resolveModelRequestTimeoutMs(model, timeoutMs);
  return async (input, init) => {
    assertAuthCurrent?.();
    const diagnosticContext = formatModelTransportContext();
    let localServiceLease: ProviderLocalServiceLease | undefined;
    const request = input instanceof Request ? new Request(input, init) : undefined;
    const rawUrl =
      request?.url ??
      (input instanceof URL
        ? input.toString()
        : typeof input === "string"
          ? input
          : (() => {
              throw new Error("Unsupported fetch input for transport-aware model request");
            })());
    const rawHeaders = request?.headers ?? init?.headers;
    const swappedEgress = swapSecretSentinelsForEgress({
      url: rawUrl,
      headers: rawHeaders,
    });
    const url = swappedEgress.url;
    const policy = resolveProviderTransportSsrFPolicy({
      baseUrl: model.baseUrl,
      url,
      allowPrivateNetwork: requestConfig.allowPrivateNetwork,
      trustConfiguredBaseUrlOrigin: requestConfig.trustConfiguredBaseUrlOrigin,
    });
    const requestInit =
      request &&
      ({
        method: request.method,
        headers: swappedEgress.headers ?? request.headers,
        body: request.body ?? undefined,
        redirect: request.redirect,
        signal: request.signal,
        ...(request.body ? ({ duplex: "half" } as const) : {}),
      } satisfies RequestInit & { duplex?: "half" });
    const baseInit =
      requestInit ??
      (swappedEgress.headers && init ? { ...init, headers: swappedEgress.headers } : init);
    const baseSignal = baseInit?.signal ?? undefined;
    const timeoutSignal =
      requestTimeoutMs === undefined
        ? undefined
        : runInDetachedAsyncContext(() => AbortSignal.timeout(requestTimeoutMs));
    const localServiceSignal =
      baseSignal && timeoutSignal
        ? AbortSignal.any([baseSignal, timeoutSignal])
        : (baseSignal ?? timeoutSignal);
    const guardedFetchOptions = {
      url,
      init: baseInit,
      capture: {
        meta: {
          provider: model.provider,
          api: model.api,
          model: model.id,
        },
      },
      dispatcherPolicy,
      ...(proxyEnv ? { proxyEnv } : {}),
      timeoutMs: requestTimeoutMs,
      ...(baseSignal ? { signal: baseSignal } : {}),
      allowCrossOriginUnsafeRedirectReplay: false,
      beforeRequest: () => {
        assertAuthCurrent?.();
        claimTargetedProbeFetch(model, baseInit?.headers);
      },
      ...(policy ? { policy } : {}),
    };
    let result: Awaited<ReturnType<typeof fetchWithProviderHttpGuard>>;
    const fetchStartedAt = Date.now();
    const useEnvProxy = !dispatcherPolicy && shouldUseEnvHttpProxyForUrl(url, proxyEnv);
    emitModelTransportDebug(
      log,
      `[model-fetch] start provider=${model.provider} api=${model.api} model=${model.id} ` +
        `method=${baseInit?.method ?? "GET"} url=${formatModelTransportDebugUrl(rawUrl)} timeoutMs=${requestTimeoutMs} ` +
        `proxy=${dispatcherPolicy ? "configured" : useEnvProxy ? "env" : "none"} ` +
        `policy=${policy ? "custom" : "default"}${diagnosticContext}`,
    );
    try {
      localServiceLease = await ensureModelProviderLocalService(
        model,
        rawHeaders,
        localServiceSignal,
      );
      const wait = waitForOrdinaryProviderSend(
        model,
        rawHeaders,
        localServiceSignal,
        requestTimeoutMs,
      );
      if (wait) {
        await wait;
      }
      result = await fetchWithProviderHttpGuard(
        useEnvProxy
          ? withTrustedEnvProxyGuardedFetchMode(guardedFetchOptions)
          : guardedFetchOptions,
      );
    } catch (error) {
      const remediatedError = withModelProviderNetworkRemediation(
        await attachLocalServiceDiagnostics(error, localServiceLease, localServiceSignal),
        { baseUrl: model.baseUrl, providerId: model.provider, url },
      );
      emitModelTransportError(
        log,
        "model-fetch",
        `provider=${model.provider} api=${model.api} model=${model.id} ` +
          `elapsedMs=${Date.now() - fetchStartedAt} ${summarizeProviderTransportError(remediatedError)}${diagnosticContext}`,
        baseSignal,
      );
      localServiceLease?.release();
      throw remediatedError;
    }
    let response = result.response;
    if (localServiceLease && !response.ok) {
      response = await withLocalServiceResponseDiagnostics(
        response,
        getLocalServiceDiagnosticTail(localServiceLease),
        localServiceSignal,
        swappedEgress.headers ?? rawHeaders,
      );
    }
    const elapsedMs = Date.now() - fetchStartedAt;
    const responseMessage =
      `[model-fetch] response provider=${model.provider} api=${model.api} model=${model.id} ` +
      `status=${response.status} elapsedMs=${elapsedMs} ` +
      `dispatcher=${result.dispatcherReused ? "reused" : "new"} ` +
      `contentType=${response.headers.get("content-type") ?? ""} ` +
      `httpRequestId=${response.headers.get("x-request-id") ?? "unknown"}${diagnosticContext}`;
    if (!response.ok) {
      const errorDetail =
        response.status === 400
          ? await readResponseTextLimited(response.clone(), 16 * 1024, {
              signal: localServiceSignal
                ? AbortSignal.any([localServiceSignal, AbortSignal.timeout(1_000)])
                : AbortSignal.timeout(1_000),
            })
              .then((body) =>
                formatProviderErrorPayload(
                  JSON.parse(body, (_key, value: unknown) =>
                    typeof value === "string"
                      ? redactProviderResponseErrorText(
                          value,
                          swappedEgress.headers ?? rawHeaders ?? {},
                        )
                      : value,
                  ),
                ),
              )
              .catch(() => undefined)
          : undefined;
      log.info(
        responseMessage +
          (errorDetail
            ? ` providerError=${JSON.stringify(truncateErrorDetail(errorDetail, 500))}`
            : ""),
      );
    } else {
      emitModelTransportDebug(log, responseMessage);
    }
    // PHIL-FORK (BUG-018, 2026-09-04): transient pre-stream 5xx responses from
    // provider transports can terminate embedded agent runs outright — the
    // failover policy defers to plugin/harness-owned transports for
    // timeout-classified failures, and some provider transports (e.g.
    // opencode-go) do not self-retry. A 5xx returned as a plain error body
    // BEFORE any SSE stream started means the provider never processed the
    // request, so a bounded transport-level retry is safe (the request body is
    // replayable: string/Uint8Array JSON bodies only).
    response = await retryTransientPreStream5xx({
      model,
      response,
      guardedFetchOptions,
      log,
      fetchStartedAt,
      signal: localServiceSignal,
    });
    if (shouldBypassLongSdkRetry(response)) {
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", "false");
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    const synthesizeJsonAsSse =
      options?.sanitizeSse !== false &&
      !/\btext\/event-stream\b/i.test(response.headers.get("content-type") ?? "") &&
      requestBodyHasStreamTrue(request, baseInit);
    if (synthesizeJsonAsSse) {
      response = await normalizeOpenAISdkStreamContentType({
        response,
        model,
        release: result.release,
        localServiceLease,
      });
    }
    response = buildManagedResponse(
      response,
      result.release,
      result.refreshTimeout,
      localServiceLease,
      result.signal,
    );
    return prepareOpenAISdkSseResponse(response, {
      sanitize: options?.sanitizeSse !== false && shouldSanitizeOpenAISdkSseResponse(model),
      synthesizeJsonAsSse,
      formatJsonSseData: options?.formatJsonSseData,
      onSseComment: options?.onSseComment,
    });
  };
}

/** Pre-stream 5xx statuses eligible for the bounded transport retry. */
const TRANSPORT_5XX_RETRY_STATUSES = new Set([500, 502, 503, 504]);
/** Bounded backoff schedule for the transport-level 5xx retry. */
const TRANSPORT_5XX_RETRY_DELAY_MS = [2_000, 5_000];

function isReplayableModelFetchBody(init: { body?: unknown } | undefined): boolean {
  const body = init?.body;
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer
  );
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal || signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * PHIL-FORK (BUG-018): retry transient pre-stream 5xx responses up to twice
 * with bounded backoff. Only plain (non-SSE) error bodies are retried — an
 * SSE response means the provider accepted and started the request, where a
 * replay could duplicate model work. Each retry re-issues the same guarded
 * fetch options (same SSRF policy, dispatcher pool, timeout budget), so all
 * transport guards apply to the retried request.
 */
async function retryTransientPreStream5xx(params: {
  model: Model;
  response: Response;
  guardedFetchOptions: Parameters<typeof fetchWithProviderHttpGuard>[0];
  log: typeof log;
  fetchStartedAt: number;
  signal?: AbortSignal;
}): Promise<Response> {
  const { model, guardedFetchOptions } = params;
  let response = params.response;
  if (!isReplayableModelFetchBody(guardedFetchOptions.init)) {
    return response;
  }
  for (let attempt = 0; attempt < TRANSPORT_5XX_RETRY_DELAY_MS.length; attempt += 1) {
    if (!TRANSPORT_5XX_RETRY_STATUSES.has(response.status)) {
      return response;
    }
    if (/\btext\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
      return response;
    }
    const delay = TRANSPORT_5XX_RETRY_DELAY_MS[attempt] ?? 0;
    params.log.warn(
      `[model-fetch] transient ${response.status} from provider=${model.provider} ` +
        `api=${model.api} model=${model.id} — transport retry ` +
        `${attempt + 1}/${TRANSPORT_5XX_RETRY_DELAY_MS.length} in ${delay}ms`,
    );
    await sleepAbortable(delay, params.signal);
    const retried = await fetchWithProviderHttpGuard(guardedFetchOptions);
    response = retried.response;
    emitModelTransportDebug(
      params.log,
      `[model-fetch] response provider=${model.provider} api=${model.api} model=${model.id} ` +
        `status=${response.status} elapsedMs=${Date.now() - params.fetchStartedAt} ` +
        `dispatcher=${retried.dispatcherReused ? "reused" : "new"} ` +
        `contentType=${response.headers.get("content-type") ?? ""} ` +
        `transportRetry=${attempt + 1}`,
    );
  }
  return response;
}
