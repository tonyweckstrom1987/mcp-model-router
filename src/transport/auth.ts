import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/** Tokenin vähimmäispituus. Vakio koodissa, ei ympäristömuuttujaa. */
export const MIN_AUTH_TOKEN_LENGTH = 32;

/** Startup error for an unusable MCP_AUTH_TOKEN. The message never contains the token. */
export class AuthTokenConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTokenConfigError";
  }
}

/**
 * Whitespace or control characters. A Bearer token with these can never match,
 * because the Authorization header is parsed as `Bearer <non-space characters>`.
 */
const INVALID_TOKEN_CHARS = /[\s\p{Cc}]/u;

/**
 * Checks that the token is set, long enough and free of whitespace and control
 * characters. The error message contains neither the token nor its length.
 */
export function assertValidAuthToken(token: string | undefined): string {
  if (token === undefined || token.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new AuthTokenConfigError(
      `MCP_AUTH_TOKEN is missing or shorter than ${MIN_AUTH_TOKEN_LENGTH} characters; HTTP mode will not start without it`,
    );
  }
  if (INVALID_TOKEN_CHARS.test(token)) {
    throw new AuthTokenConfigError(
      "MCP_AUTH_TOKEN contains whitespace or control characters (check the env file for a trailing newline or stray spaces); HTTP mode will not start",
    );
  }
  return token;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Vertailu on vakioaikainen ja toimii eri pituisilla syötteillä, koska
 * molemmat hajautetaan ensin samanpituisiksi (SHA-256).
 */
export function tokensMatch(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected));
}

function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Express-middleware: vaatii `Authorization: Bearer <token>`. Puuttuva,
 * väärän skeeman tai väärä token antaa täsmälleen saman 401-vastauksen,
 * joka ei paljasta syytä.
 */
export function bearerAuth(expectedToken: string) {
  assertValidAuthToken(expectedToken);
  return (req: Request, res: Response, next: NextFunction): void => {
    const provided = extractBearer(req.headers.authorization);
    if (provided !== null && tokensMatch(provided, expectedToken)) {
      next();
      return;
    }
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(401).json({ error: "unauthorized" });
  };
}
