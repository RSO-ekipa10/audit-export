import { app } from "@azure/functions";
import { createHandler } from "../handler.js";

// Registers the one function with the host: GET /api/audit-export (the host adds the `api` prefix to the route).
// authLevel is anonymous on purpose. The caller's own bearer token is the authorization, checked by the audit service
// it is forwarded to; a function key would be a second credential, and one a web page cannot keep to itself.
app.http("auditExport", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "audit-export",
  handler: createHandler(),
});
