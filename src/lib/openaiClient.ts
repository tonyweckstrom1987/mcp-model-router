/**
 * Kevyt asiakas OpenAI-yhteensopivalle /chat/completions-rajapinnalle.
 * Toimii sellaisenaan LiteLLM-proxyn tai suoraan OpenRouterin kanssa -
 * ei suoria Anthropic-kutsuja, vain HTTP(S) määriteltyyn base URL:iin.
 */

import { estimateInputTokens, type TokenBudget } from "./budget.js";
import {
  CancelledError,
  cleanProviderMessage,
  EmptyResponseError,
  LimitExceededError,
  MAX_TIMEOUT_MS,
  MAX_TOKENS_PER_CALL,
  ProviderErrorResponseError,
} from "./limits.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatCompletionResult {
  text: string;
  model: string;
  usage?: ChatUsage;
  /** The provider's `finish_reason`, e.g. `stop` or `length` (cut at max_tokens). Missing if not sent. */
  finishReason?: string;
  raw: unknown;
}

export interface CallChatCompletionOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  /** Pakollinen: jokainen kutsu varaa budjetista ennen lähettämistä. */
  budget: TokenBudget;
  /** Abort signal of the MCP request (the SDK's extra.signal). Cancelling it aborts the HTTP call. */
  signal?: AbortSignal;
}

export function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

export function authHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

interface UsageCounts {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

function isTokenCount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Toteutunut tokenimäärä vain, kun se tiedetään: total_tokens tai sekä prompt_tokens että
 * completion_tokens. Muuten undefined, jolloin päivärajan varaus jää voimaan (fail closed).
 *
 * Nolla ei ole tunnettu käyttö: jokaisessa kutsussa on vähintään yksi viesti, joten oikea
 * kulutus on aina yli 0. Tarjoaja, joka raportoi nollia (usage-laskenta pois päältä), vapauttaisi
 * muuten jokaisen varauksen kokonaan. Jos total ja osien summa ovat ristiriidassa, käytetään suurempaa.
 */
export function knownTotalTokens(usage: UsageCounts | undefined): number | undefined {
  if (!usage) return undefined;
  const total = isTokenCount(usage.totalTokens) ? usage.totalTokens : undefined;
  const sum =
    isTokenCount(usage.promptTokens) && isTokenCount(usage.completionTokens)
      ? usage.promptTokens + usage.completionTokens
      : undefined;
  const known = total !== undefined && sum !== undefined ? Math.max(total, sum) : (total ?? sum);
  return known !== undefined && known > 0 ? known : undefined;
}

/**
 * HTTP-tilat, joilla OpenAI-yhteensopiva rajapinta hylkää pyynnön ennen kuin malli tuottaa
 * mitään (virheellinen pyyntö, tunnistus, saldo, tuntematon malli, liian suuri pyyntö, nopeusraja).
 * Näistä ei synny tokenikulua, joten varaus vapautetaan. 408, 409 ja kaikki 5xx jäävät pois:
 * niissä ei tiedetä, ehtikö malli jo työskennellä.
 */
const NOT_PROCESSED_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 404, 413, 422, 429]);

/** Yhteysvirheet, joissa pyyntö ei päässyt perille: portti kiinni tai nimi ei ratkea. */
const NOT_SENT_ERROR_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

function wasNotSent(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && NOT_SENT_ERROR_CODES.has(code);
}

/** Message text from an OpenAI-style `error` field: a string, or an object with `message`. */
function providerErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

export async function callChatCompletion(opts: CallChatCompletionOptions): Promise<ChatCompletionResult> {
  // 1) Kattotarkistus ennen mitään muuta: liian suurta max_tokensia ei pienennetä hiljaa, vaan kutsu hylätään.
  if (opts.maxTokens !== undefined) {
    if (!Number.isInteger(opts.maxTokens) || opts.maxTokens < 1 || opts.maxTokens > MAX_TOKENS_PER_CALL) {
      throw new LimitExceededError(`maxTokens must be an integer between 1 and ${MAX_TOKENS_PER_CALL}; no call made`);
    }
  }
  const maxTokens = opts.maxTokens ?? MAX_TOKENS_PER_CALL;
  // Ennen varausta: virheellinen aikakatkaisu ei saa kuluttaa budjettia.
  // Liian suuri arvo ylivuotaisi setTimeoutissa 1 ms:iin ja katkaisisi jokaisen kutsun heti.
  const timeoutMs = opts.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}; no call made`);
  }

  // Already cancelled: no call and no reservation.
  if (opts.signal?.aborted) {
    throw new CancelledError(`Request to model '${opts.model}' was cancelled by the client before it was sent; no call made`);
  }

  // 2) Varaus ENNEN kutsua: syötteen arvio + max_tokens. Epäonnistunut kutsu ei vapauta varausta,
  // paitsi kun on varmaa, ettei pyyntöä käsitelty (ks. NOT_PROCESSED_STATUSES ja wasNotSent).
  const reservation = opts.budget.reserve(estimateInputTokens(opts.messages) + maxTokens);

  const url = joinUrl(opts.baseUrl, "/chat/completions");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authHeaders(opts.apiKey),
      },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        max_tokens: maxTokens,
      }),
      // Both the timeout and client cancellation abort the same call (AbortSignal.any: Node 20.3+).
      signal: opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (NOT_PROCESSED_STATUSES.has(res.status)) reservation.settle(0);
      throw new Error(
        `Request to model '${opts.model}' failed (${res.status} ${cleanProviderMessage(res.statusText)}): ${cleanProviderMessage(body)}`,
      );
    }

    // A body that is not JSON: the SyntaxError message would quote the start of the untrusted
    // body raw (control and bidi characters included), so only a fixed message is passed on.
    // The reservation stays: the request was processed and the model may have worked.
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new Error(`Request to model '${opts.model}' returned HTTP 200 but the response is not JSON`);
      }
      throw err;
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new Error(`Request to model '${opts.model}' returned HTTP 200 but the response is not a JSON object`);
    }
    const json = parsed as {
      model?: string;
      choices?: Array<{ message?: { content?: string }; finish_reason?: unknown }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      error?: unknown;
    };

    // HTTP 200 with an error body: report the provider's message, not "empty response".
    // The reservation stays (no settle): it is unclear whether the model already worked,
    // and usage in an error body is not trusted.
    if (json.error !== undefined && json.error !== null) {
      throw new ProviderErrorResponseError(opts.model, providerErrorText(json.error));
    }

    const content: unknown = json.choices?.[0]?.message?.content;
    const text = typeof content === "string" ? content : "";
    const usage = json.usage
      ? {
          promptTokens: json.usage.prompt_tokens,
          completionTokens: json.usage.completion_tokens,
          totalTokens: json.usage.total_tokens,
        }
      : undefined;

    // 3) Korjaa varaus toteutuneeseen käyttöön; ilman usagea varaus jää voimaan.
    // Vajaa usage (esim. {} tai pelkkä completion_tokens) ei ole tunnettu käyttö: muuten varaus vapautuisi (fail open).
    reservation.settle(knownTotalTokens(usage));

    // Tyhjä, pelkkää whitespacea oleva tai puuttuva (myös katkaistu tyhjäksi) vastaus ei ole onnistuminen.
    if (text.trim() === "") {
      throw new EmptyResponseError(opts.model);
    }

    const finishReason = json.choices?.[0]?.finish_reason;
    return {
      text,
      model: json.model ?? opts.model,
      usage,
      ...(typeof finishReason === "string" ? { finishReason } : {}),
      raw: json,
    };
  } catch (err) {
    if (opts.signal?.aborted && !(err instanceof EmptyResponseError)) {
      // The reservation stays: the request was already sent, so the model may have worked.
      throw new CancelledError(`Request to model '${opts.model}' was cancelled by the client`);
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Request to model '${opts.model}' timed out (${timeoutMs} ms)`);
    }
    if (wasNotSent(err)) reservation.settle(0);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
