import type { AppConfig } from "../config/schema.js";
import { callChatCompletion, type ChatMessage } from "../lib/openaiClient.js";
import { resolveModelId } from "../lib/modelId.js";
import type { Db } from "../lib/db.js";
import { budgetFor } from "../lib/budget.js";
import { CancelledError, LimitExceededError } from "../lib/limits.js";
import { logCallSafely } from "../lib/safeLog.js";

export interface RouteAndCompleteInput {
  taskType: string;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface RouteAndCompleteResult {
  taskType: string;
  modelRequested: string;
  modelUsed: string;
  usedFallback: boolean;
  text: string;
  latencyMs: number;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  /** The provider's `finish_reason`; `length` means the answer was cut at max_tokens. */
  finishReason?: string;
  primaryError?: string;
}

/**
 * Valitsee mallin tehtävätyypin mukaan config.yaml:sta ja kutsuu sitä
 * OpenAI-yhteensopivan rajapinnan kautta. Jos päämalli epäonnistuu ja
 * varamalli on määritelty, yritetään sitä ennen virheen heittämistä.
 */
export async function routeAndComplete(
  config: AppConfig,
  input: RouteAndCompleteInput,
  db?: Db,
  options: { signal?: AbortSignal } = {},
): Promise<RouteAndCompleteResult> {
  // Vain config.yaml:n omat avaimet kelpaavat (ei periytyviä: constructor, toString, __proto__).
  const route = Object.hasOwn(config.tasks, input.taskType) ? config.tasks[input.taskType] : undefined;
  if (!route) {
    throw new Error(
      `Unknown task type '${input.taskType}'. Available in config.yaml: ${Object.keys(config.tasks).join(", ")}`,
    );
  }

  const messages: ChatMessage[] = [];
  const systemPrompt = input.systemPrompt ?? route.systemPrompt;
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: input.prompt });

  const start = Date.now();
  let usedFallback = false;
  let primaryError: string | undefined;

  const callOpts = {
    baseUrl: config.provider.baseUrl,
    apiKey: config.provider.apiKey,
    messages,
    // Tehtävätyypin oma timeoutMs (config.yaml: tasks.<taskType>.timeoutMs)
    // ohittaa provider.timeoutMs:n, jos se on määritelty.
    timeoutMs: route.timeoutMs ?? config.provider.timeoutMs,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    budget: budgetFor(db),
    signal: options.signal,
  };

  try {
    const result = await callChatCompletion({ ...callOpts, model: resolveModelId(config.provider, route.model) });
    const latencyMs = Date.now() - start;
    logCallSafely(db, {
      taskType: input.taskType,
      modelRequested: route.model,
      modelUsed: route.model,
      usedFallback: false,
      latencyMs,
      status: "ok",
      promptTokens: result.usage?.promptTokens ?? null,
      completionTokens: result.usage?.completionTokens ?? null,
    });
    return {
      taskType: input.taskType,
      modelRequested: route.model,
      modelUsed: result.model,
      usedFallback: false,
      text: result.text,
      latencyMs,
      usage: result.usage,
      ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
    };
  } catch (err) {
    // Kustannuskaton ylitys ei saa johtaa varamalliin: kutsua ei tehty eikä sitä saa kiertää.
    if (err instanceof LimitExceededError) throw err;
    primaryError = err instanceof Error ? err.message : String(err);
    // Client cancellation is not a model failure: no fallback, because nobody is waiting for the answer.
    const cancelled = err instanceof CancelledError || options.signal?.aborted === true;
    if (!route.fallbackModel || cancelled) {
      const latencyMs = Date.now() - start;
      logCallSafely(db, {
        taskType: input.taskType,
        modelRequested: route.model,
        modelUsed: route.model,
        usedFallback: false,
        latencyMs,
        status: "error",
        errorMessage: primaryError,
      });
      if (cancelled && !(err instanceof CancelledError)) {
        throw new CancelledError(`Request to model '${route.model}' was cancelled by the client`);
      }
      throw err;
    }
    usedFallback = true;
  }

  let result;
  try {
    result = await callChatCompletion({ ...callOpts, model: resolveModelId(config.provider, route.fallbackModel!) });
  } catch (err) {
    // Budjettiraja ei ole mallivirhe: sitä ei kirjata error-riviksi eikä sen viestiä sotketa.
    if (err instanceof LimitExceededError) throw err;
    const cancelled = err instanceof CancelledError;
    const fallbackError = err instanceof Error ? err.message : String(err);
    const combined = `Primary model '${route.model}' failed: ${primaryError}. Fallback model '${route.fallbackModel}' failed: ${fallbackError}`;
    logCallSafely(db, {
      taskType: input.taskType,
      modelRequested: route.model,
      modelUsed: route.fallbackModel!,
      usedFallback: true,
      latencyMs: Date.now() - start,
      status: "error",
      errorMessage: combined,
    });
    throw cancelled ? new CancelledError(combined) : new Error(combined);
  }
  const latencyMs = Date.now() - start;
  logCallSafely(db, {
    taskType: input.taskType,
    modelRequested: route.model,
    modelUsed: route.fallbackModel!,
    usedFallback: true,
    latencyMs,
    status: "ok",
    errorMessage: primaryError,
    promptTokens: result.usage?.promptTokens ?? null,
    completionTokens: result.usage?.completionTokens ?? null,
  });

  return {
    taskType: input.taskType,
    modelRequested: route.model,
    modelUsed: result.model,
    usedFallback,
    text: result.text,
    latencyMs,
    usage: result.usage,
    ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
    primaryError,
  };
}
