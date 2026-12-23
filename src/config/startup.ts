import { Db } from "../lib/db.js";

/**
 * Startup configuration error that the CLI prints as a single line
 * (no stack trace) before exiting with code 1. The message must never contain
 * a secret such as MCP_AUTH_TOKEN.
 */
export class StartupConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupConfigError";
  }
}

export const DEFAULT_HTTP_PORT = 3100;

/**
 * Parses MCP_HTTP_PORT. Unset means the default port; otherwise only a plain
 * decimal integer from 0 to 65535 is accepted (0 = let the OS pick a port).
 * `Number.parseInt` alone would turn "abc" into NaN and "3100abc" into 3100.
 */
export function parseHttpPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_HTTP_PORT;
  const value = raw.trim();
  if (/^\d{1,5}$/.test(value)) {
    const port = Number(value);
    if (port <= 65535) return port;
  }
  throw new StartupConfigError("MCP_HTTP_PORT must be an integer from 0 to 65535");
}

/**
 * Opens the SQLite database. A path that cannot be created or opened (for
 * example a parent that is a file, or a directory without write permission)
 * becomes a one-line StartupConfigError with only the error code.
 */
export function openDatabase(path: string): Db {
  try {
    return new Db(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "unknown error";
    throw new StartupConfigError(`cannot open the database at DB_PATH (${path}): ${code}`);
  }
}
