// Stands in for the Azure Functions host on a machine without Azure Functions Core Tools.
//
// A plain Node HTTP server hands GET /api/audit-export to the handler that src/functions/auditExport.ts registers with
// the real host (createHandler of dist/handler.js), through the request and context classes of @azure/functions. Only
// the host around the handler is replaced, so this shows nothing about the host itself: its route table, its query
// map, platform CORS, its timeouts, scale. `func start` is for that.
//
//   npm run local        (builds, then runs this file)
//
// The app settings of the function come from the environment (AUDIT_API_BASE_URL and the others, see the README).
// Three more belong to this server:
//   LOCAL_HOST_PORT     default 7071
//   LOCAL_HOST_ADDRESS  default 127.0.0.1
//   LOCAL_HOST_CORS     one origin a browser may call from, like Host.CORS in local.settings.json; empty: no CORS
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";
import { HttpRequest, InvocationContext } from "@azure/functions";
import { createHandler } from "../dist/handler.js";

const ROUTE = "/api/audit-export";
const port = Number(process.env.LOCAL_HOST_PORT ?? "7071");
const address = process.env.LOCAL_HOST_ADDRESS ?? "127.0.0.1";
const allowedOrigin = (process.env.LOCAL_HOST_CORS ?? "").trim();

if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  process.stderr.write("local-host: LOCAL_HOST_PORT must be a port number\n");
  process.exit(2);
}

const handler = createHandler();

function log(level, ...parts) {
  const message = parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, message })}\n`);
}

/** The CORS headers for a request from the allowed origin; none for any other. */
function corsFor(origin) {
  return allowedOrigin !== "" && origin === allowedOrigin ? { "access-control-allow-origin": allowedOrigin, vary: "Origin" } : {};
}

function plain(res, status, text, headers = {}) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...headers }).end(text);
}

async function serve(req, res) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${address}:${port}`}`);
  if (url.pathname !== ROUTE) return plain(res, 404, "Not found");

  const cors = corsFor(req.headers.origin);
  if (req.method === "OPTIONS" && "access-control-allow-origin" in cors) {
    res.writeHead(204, { ...cors, "access-control-allow-methods": "GET", "access-control-allow-headers": "Authorization, X-Correlation-Id" }).end();
    return;
  }
  if (req.method !== "GET") return plain(res, 405, "Method not allowed", { allow: "GET" });

  // Node gives a header that came several times as a list; the function reads none of those.
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === "string"));
  const request = new HttpRequest({ method: "GET", url: url.href, headers, query: Object.fromEntries(url.searchParams) });
  const context = new InvocationContext({ functionName: "auditExport", invocationId: randomUUID(), logHandler: log });

  const answer = await handler(request, context);
  // The function's own headers and the CORS headers go out together; the platform CORS layer may not do the same.
  res.writeHead(answer.status ?? 200, { ...answer.headers, ...cors }).end(typeof answer.body === "string" ? answer.body : "");
}

const server = createServer((req, res) => {
  serve(req, res).catch((error) => {
    log("error", "the handler threw", error instanceof Error ? error.message : String(error));
    if (res.headersSent) res.end();
    else plain(res, 500, "Internal server error");
  });
});

server.listen(port, address, () => log("information", `listening on http://${address}:${port}${ROUTE}`));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
