#!/usr/bin/env node
import { ConfigNotFoundError, loadConfig } from "./config/load.js";
import { createServer } from "./server/createServer.js";
import { startStdioTransport } from "./transport/stdio.js";
import { DnsRebindingConfigError, startHttpTransport } from "./transport/http.js";
import { StartupConfigError, openDatabase, parseHttpPort } from "./config/startup.js";
import { AuthTokenConfigError } from "./transport/auth.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.database.path);
  const transportKind = (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase();

  if (transportKind === "http") {
    const host = process.env.MCP_HTTP_HOST ?? "127.0.0.1";
    const port = parseHttpPort(process.env.MCP_HTTP_PORT);
    const allowedHosts = process.env.MCP_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean);
    startHttpTransport(() => createServer(config, db), { host, port, allowedHosts, authToken: process.env.MCP_AUTH_TOKEN });
  } else if (transportKind === "stdio") {
    const server = createServer(config, db);
    await startStdioTransport(server);
  } else {
    throw new Error(`Unknown MCP_TRANSPORT value '${transportKind}'. Use 'stdio' or 'http'.`);
  }
}

main().catch((err) => {
  if (err instanceof ConfigNotFoundError ||
    err instanceof DnsRebindingConfigError ||
    err instanceof StartupConfigError ||
    err instanceof AuthTokenConfigError) {
    console.error(`mcp-model-router: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  console.error("mcp-model-router failed to start:", err);
  process.exitCode = 1;
});
