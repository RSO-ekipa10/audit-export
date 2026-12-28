# audit-export

The audit-log export of Chance as a serverless function (course requirement 16): a tenant admin downloads the audit
log of their tenant as one CSV or JSON Lines file.

Its place is outside the cluster, in the app `chance-audit-export` on the plan Flex Consumption of Azure Functions. Terraform in
the repository [`infrastructure`](https://github.com/RSO-ekipa10/infrastructure) makes the app and what it needs
(`envs/prod/functions.tf`), the repository [`deployments`](https://github.com/RSO-ekipa10/deployments) brings a commit of
`main` there. See [Deployment](#deployment).

## Why this function, and why serverless

The export is **read-only** (it changes nothing in Chance), **off the critical path** (trading and payments never
wait for it), and **easy to put under load** for the "monitor and adjust capacity" part of requirement 16 (many admins
exporting at once; a long file takes seconds). It also runs **outside the cluster**, so it costs the node nothing,
and it scales to zero when nobody exports (Flex Consumption bills the time an export takes, and nothing in between). The
language is the one of the services (TypeScript on Node.js 24).

## How it works

```
web UI (browser)  --GET /api/audit-export?...   Authorization: Bearer <the admin's token>-->   function
function          --GET /v1/audit?...&limit=500&cursor=...   same token, X-Correlation-Id-->   gateway --> audit
```

- The function **never sees a database**. It reads the audit service page by page through the gateway's public address
  (app setting `AUDIT_API_BASE_URL`), with the caller's own token. Tenant isolation and the `tenant-admin` check
  therefore stay where they are, in the audit service and the gateway; the function decides nothing about access.
- `authLevel` is `anonymous`: the bearer token **is** the authorization. A function key would be a second credential,
  and one that a web page cannot keep secret. A request without a bearer token is answered `401` before anything else
  happens; the token is forwarded and never logged.
- What it may send and what comes back is fixed by `contracts/audit.openapi.yaml`, a copy of the audit service's
  `contracts/openapi.yaml` (that file is the truth; the copy has to follow it). In the unit tests a fake audit service
  holds every request of the function and every answer of its own against the copy.

## The request

`GET /api/audit-export` (the route is `audit-export`; the Functions host puts `api` in front). The contract of the
endpoint is `contracts/openapi.yaml`: the query, the file answer with its headers and every problem answer. A test
keeps the function equal to it.

| Parameter | Meaning |
|---|---|
| `format` | `csv` (the default) or `jsonl` |
| `type` | Event type; repeat it (`type=a&type=b`) or list several with commas (`type=a,b`), 20 types at most |
| `from`, `to` | Earliest and latest `occurredAt`, each an ISO 8601 date and time with a zone |
| `correlationId`, `actor`, `subject` | Exact match, 1 to 255 characters |

Apart from `format`, these are the filters of `GET /v1/audit` of the audit service, held to the same limits. **Any
other parameter is refused with `400`**, `limit` and `cursor` included: the function pages through the log on its own,
and a typo must never become an export of the wrong rows. The answer names every field at fault and is an RFC 9457
problem (`application/problem+json`, type `urn:chance:problem:<code>`).

`X-Correlation-Id` is taken from the request when it is 1 to 128 safe characters (letters, digits, `.`, `_`, `:`, `-`);
otherwise the function makes one. It goes to the audit service with every page and comes back on every answer.

| Answer | When |
|---|---|
| `200` | The file. Headers: `Content-Type` (`text/csv` or `application/x-ndjson`, UTF-8), `Content-Disposition: attachment; filename="audit-<tenant alias>-<UTC date>.csv"`, `X-Export-Rows`, `X-Export-Truncated`, `Cache-Control: no-store` |
| `400` | A parameter is wrong (`errors` lists all of them), or the audit service refused the filters |
| `401` | No bearer token, or the audit service did not accept it (wrong or expired); `WWW-Authenticate` is set |
| `403`, `404` | The audit service's own answer, passed on with its code: no `tenant-admin` role or no tenant; nothing at the address |
| `500` | Something unexpected broke (`internal_error`); the answer says no more than that |
| `502` | The audit service cannot be reached, does not answer in time, failed (`502`, `504`), answered something unexpected or a page that does not match its contract |
| `503` | The audit service is not available or not yet ready for the tenant (`upstream_unavailable`), busy (`upstream_busy`), or the circuit breaker is open (`upstream_circuit_open`); or the instance already runs `EXPORT_CONCURRENCY` exports (`overloaded`). `Retry-After` says when to come back, where that is known |
| `504` | The export did not finish within its deadline (`export_deadline_exceeded`); narrow it with `from`, `to` or `type` |

### A file never looks complete when it is not

The function **buffers**: it reads the whole log, up to the cap, before it sends the first byte, so the status of the
answer is known when it starts. A streamed answer would already have said `200` when page 40 fails, and a file that
stops at a row boundary looks complete; a closing line that says "cut here" would be one more row that no CSV reader
expects. Therefore:

- A failure on any page, and the deadline, give a **problem**, never part of a file.
- So does a page that breaks the audit service's contract. Every entry is checked for the fields `AuditEntry` requires
  and their types (`seq` a whole number from 1, the times date-times, the hashes 64 hex digits, `actor`,
  `correlationId` and `causationId` text or null, `payload` present); one broken entry ends the export with
  `502 upstream_bad_response` instead of becoming a row of empty cells.
- Only the **row cap** (`EXPORT_MAX_ROWS`, default 50 000) ends a file early. It then holds the newest rows, and the
  caller is told three times: `X-Export-Truncated: true`, `X-Export-Rows`, and a file name that ends in `-truncated`
  (`audit-acme-2026-03-11-truncated.csv`), so the warning stays with the file when it is saved and passed on. A log
  that ends exactly at the cap is not truncated.
- The price is memory: the file is held whole (50 000 rows are a few tens of MB, well inside the 512 MB and larger
  instance sizes). That is what the cap is for.

### Output

- **CSV** (RFC 4180): a header row, then one record per entry; the columns are `seq, eventId, eventType, source,
  subject, actor, occurredAt, recordedAt, correlationId, causationId, prevHash, hash, payload`; CRLF line ends; UTF-8,
  by default with a byte order mark (`EXPORT_CSV_BOM`), so that spreadsheets read non-ASCII text correctly. `payload`
  is JSON text in one column. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets an apostrophe
  in front (formula injection). Excel with Slovenian settings splits a file at semicolons and then heeds no quotes in the
  middle of a line, so what follows a semicolon or a line break inside a cell is treated the same way, and `payload` has
  its semicolons as `\u003b`, which is the same JSON.
- **JSON Lines**: one entry per line with every field the audit service sent.
- The order is the audit service's: newest first (`seq` descending). With the hash columns a reader can check the chain
  of the exported rows (see `contracts/README.md` of the audit service).
- The file is named `audit-<tenant alias>-<UTC date>.<format>`. The alias is the one organization in the token's
  `organization` claim (`AUTH_TENANT_CLAIM`), read **after** the audit service accepted the token and only to name the
  file; it is reduced to letters, digits, `.`, `_` and `-`. A token that does not name exactly one organization gives
  `audit-tenant-...`.

## Resilience on the call to the audit service

The same pattern as in the services, built with cockatiel:

- A **limit on exports at once** per instance (`EXPORT_CONCURRENCY`, 10). An export has one page request open at a time
  and holds its rows in memory, so the limit bounds the calls to the audit service and the memory. One more is refused
  at once with `503 overloaded` and `Retry-After`, after its token and query were looked at and before the audit service
  is asked. A refusal says nothing about the audit service, so it does not count for the circuit breaker.
- A **timeout per page** (`UPSTREAM_PAGE_TIMEOUT_MS`).
- A **retry with exponential backoff** (`UPSTREAM_RETRIES`, from `UPSTREAM_RETRY_BASE_MS` up to
  `UPSTREAM_RETRY_MAX_MS`, plus up to 25 % jitter), only where a repeat can help: a network error, a page timeout and
  `502`, `503`, `504` (a GET is safe to repeat). A wrong token (`401`), a missing role (`403`), a missing resource
  (`404`) and a bad filter (`400`) are asked once.
- **A `503` about the caller's tenant alone** is asked once as well: `tenant_not_ready`, while the tenant's log does
  not exist yet (its creation event has not reached the audit service). The export answers it at once with
  `503 upstream_unavailable` and the audit service's `Retry-After`, instead of holding the instance through the wait.
- **A `429` is a wait, not a failure.** The gateway takes 50 requests a second from one address in each of its two replicas, and
  the exports of an instance share an address. A refused page waits a quarter of a second at first and two at most, or by
  chance down to half of that, so that the exports do not come back together, and it goes on as long as the deadline
  leaves room. It counts neither as a retry nor for the circuit breaker. Many exports at once therefore take longer, but
  they end with a whole file.
- **`Retry-After` is respected**: the next try waits at least that long. A wait longer than `UPSTREAM_RETRY_MAX_MS` is
  not waited for; the failure is reported, together with the `Retry-After`.
- A **circuit breaker** shared by all exports of an instance: `UPSTREAM_BREAKER_THRESHOLD` outages in a row open it for
  `UPSTREAM_BREAKER_RESET_MS`. Every try of a retried page counts. What the caller got wrong does not, nor does a `503`
  about one tenant, nor an export that ran into its own deadline: the audit service is not to blame for them, and the
  breaker is shared with the exports of other tenants. A `503` of the service itself (`identity_provider_unavailable`,
  or the gateway's own without a problem body) is an outage and counts.
- **Redirects are never followed**: they would carry the token to another address.
- An **overall deadline** (`EXPORT_DEADLINE_MS`, default 180 s) ends an export that takes too long with `504`. It
  stays below the function timeout in `host.json` (225 s), which stays below the 230 seconds after which the platform
  cuts any HTTP request. A retry is not started when its longest possible wait could end after that deadline.

## App settings

| Setting | Default | Meaning |
|---|---|---|
| `AUDIT_API_BASE_URL` | (required) | Public address of the gateway, for example `https://gateway.example` |
| `EXPORT_MAX_ROWS` | `50000` | Row cap (1 to 1 000 000) |
| `EXPORT_PAGE_SIZE` | `500` | Entries per upstream page (the contract allows 1 to 500). The way there and back takes longer than reading the entries, so the largest page is the fastest |
| `EXPORT_CONCURRENCY` | `10` | Exports at once on one instance (1 to 100); keep the platform's HTTP concurrency at or below it (see "Monitoring and scaling") |
| `EXPORT_DEADLINE_MS` | `180000` | Overall deadline, at most 220 000 |
| `UPSTREAM_PAGE_TIMEOUT_MS` | `15000` | Timeout of one upstream page |
| `UPSTREAM_RETRIES` | `2` | Retries after the first try of a page (0 to 5) |
| `UPSTREAM_RETRY_BASE_MS`, `UPSTREAM_RETRY_MAX_MS` | `250`, `10000` | First backoff delay; the longest wait, also the longest `Retry-After` honoured |
| `UPSTREAM_BREAKER_THRESHOLD`, `UPSTREAM_BREAKER_RESET_MS` | `5`, `30000` | Circuit breaker |
| `AUTH_TENANT_CLAIM` | `organization` | Dot path of the tenant claim, only for the file name |
| `EXPORT_CSV_BOM` | `true` | UTF-8 byte order mark at the start of a CSV file |

None of them is a secret: the caller's own token is the only credential, and the function never stores it.
`local.settings.example.json` holds placeholders; the real `local.settings.json` is ignored by git. With a wrong or
missing setting every request is answered `500 misconfigured`; the log names the setting, never a value.

## CORS

The web UI calls the function from the browser, so the function app has to allow the origin of the web UI: platform
CORS, not code, with the exact origin and no wildcard. Locally that is `Host.CORS` in `local.settings.json`. The
function itself sends `Access-Control-Expose-Headers`, so that a page can read `Content-Disposition`,
`X-Correlation-Id`, `X-Export-Rows`, `X-Export-Truncated` and `Retry-After`; none of them is a header a browser
shows to a page of another origin by default.

**Both at once.** Microsoft's App Service documentation warns that platform CORS and CORS code of one's own do not work
together. The one header the function adds, `Access-Control-Expose-Headers`, does get through on Flex Consumption (looked at on
the deployed app, from the page of the application). The workflow `function` of `deployments` warns in its summary should that
end one day. A page still must never take an unreadable `X-Export-Truncated` for "not cut": it can save the file, but has to
say that it could not confirm whether the file is complete.

## Monitoring and scaling for requirement 16

- **Application Insights.** `host.json` sends the function's logs and the host's request telemetry there; sampling is
  on, but requests and exceptions are never sampled out. Every export writes one log line (rows, pages, truncated,
  duration, the names of the filters, the correlation id; never a token, a filter value or an entry), so the
  correlation id a user sees in the web UI finds the same export in the logs of the audit service.
- **What to watch under load**: the duration and the failures of the requests, the number of instances, the share of
  `502` and `503`, the pauses of the circuit breaker (`upstream_circuit_open`) and the exports refused because too many
  were under way (`overloaded`).
- **What to adjust** on Flex Consumption: the **maximum instance count** (the ceiling for instances added on demand;
  the plan allows up to 1 000), the **instance memory** (512, 2 048 or 4 096 MB; 2 048 by default), and the **HTTP
  concurrency** per instance (the default follows the instance size: 4 at 512 MB, 16 at 2 048 MB, 32 at 4 096 MB; a
  lower concurrency means more instances for the same load). An export holds its file in memory, so the concurrency
  times the largest file has to fit the instance memory. Keep the HTTP concurrency at or below `EXPORT_CONCURRENCY`:
  then the platform adds an instance before the function has to refuse an export. The default of 16 at 2 048 MB is above
  it, so Terraform sets 8 (`envs/prod/functions.tf` in `infrastructure`).
- **The load**: `scripts/load.mjs` (autocannon 8.0.0, pinned) sends concurrent exports with one tenant admin's token
  and prints the answers by status, the latency (p50, p97.5, p99, max), the data volume and the errors. It ends with
  exit code 1 on an error, a timeout or an answer outside `2xx`. Its settings are environment variables, so the token
  is not on a command line: `LOAD_URL` (for example `http://127.0.0.1:7071/api/audit-export?format=csv`), `LOAD_TOKEN`,
  `LOAD_CONNECTIONS` (default 4) and `LOAD_DURATION` in seconds (default 10), then `npm run load`. It **refuses a
  target that is not this machine** unless `LOAD_ALLOW_REMOTE=yes`, which only the team sets: every export of a
  deployed app is billed execution time and a read of the audit service.
- **One export on Azure** (26 December 2026, 2 048 MB, at most five instances, the audit service with one Pod): the whole log
  of a tenant, 18 781 entries in 188 pages, took 6.5 s, 2 001 entries in 20 pages 0.9 s, 26 entries 0.3 s.
- **Eight at once for 30 s on Azure**, before a page waited for its turn:

  | Export | Whole files | `503 upstream_busy` | p50 | p99 |
  |---|---|---|---|---|
  | one page | 2 245 | 1 140 | 67 ms | 113 ms |
  | 20 pages | 0 | 2 914 | 64 ms | 234 ms |

  The function was not the bottleneck: the gateway's limit for one address was, and the first page it refused ended the
  whole export. So more instances or more memory would not have helped. The wait for a turn (see "Resilience" above) came
  from this. In a simulation of the same limit on one machine, eight exports of 20 pages at once went from 19 whole files and
  2 107 failures in 25 s to 138 and none.
- **To adjust the capacity**, run the same load again after one change of the ceiling, the memory or the concurrency
  ([Deployment](#deployment), "The capacity"), and watch the duration, the failures and the instance count in Application
  Insights.

## Run it locally

- **Unit tests, no host** (`npm test`): the audit service is a fake whose requests and answers are held against the
  contract.
- **The local host, no Azure Functions Core Tools**: `npm run local` builds and starts `scripts/local-host.mjs`, a small
  Node HTTP server that gives `GET /api/audit-export` to the handler that `src/functions/auditExport.ts` registers
  (`createHandler`), through the real `HttpRequest` and `InvocationContext` of `@azure/functions`. The settings are
  environment variables: `AUDIT_API_BASE_URL` (for example `http://127.0.0.1:8080`), `LOCAL_HOST_PORT` (default 7071),
  and `LOCAL_HOST_CORS=http://localhost:5173` to let the dev server of the web UI call it. It does **not** show what
  only the real host does: the route table, the query map (a repeated parameter), platform CORS, the 230 s cut, scale.
- **With Azure Functions Core Tools** (not installed on the machine this was built on, so not run): copy
  `local.settings.example.json` to `local.settings.json`, set `AUDIT_API_BASE_URL`, then `npm start` (builds, then
  `func start`); it listens on `http://localhost:7071/api/audit-export`.
- **What was run through the local host**, with no audit service behind the configured address: `401` without a
  token (nothing is sent upstream), `400` for `limit=5`, `502 upstream_unreachable` with a token after the retries, the
  preflight of the allowed origin, `404` for another path and `405` for another method. Exports end to end are made
  against the deployed app ("Monitoring and scaling").

```
npm install
npm run lint
npm run typecheck
npm test            # Vitest, coverage gate 80 %: npm test -- --coverage
npm run build       # tsc to dist/, where "main" of package.json points the host
npm run local       # the local host on http://127.0.0.1:7071/api/audit-export
```

## The web UI

The function is made for the audit page of the web UI (tenant admin): an Export control that asks for CSV or JSON
Lines, sends the user's own token and the filters applied on the page, and saves the file. What the web UI needs for
it:

- the address of the function in its runtime configuration (`https://<app>.azurewebsites.net/api/audit-export`, no
  query); without it there is nothing to call;
- its origin allowed by the function app (CORS above), and the origin of the function in `connect-src` of its own
  Content-Security-Policy;
- on a failed export, the `code` of the problem and the `X-Correlation-Id` to show as a reference;
- on `X-Export-Truncated: true`, a plain word to the user that the file was cut at the row cap.

## Layout

```
src/functions/auditExport.ts   registration with the host (app.http, anonymous, route audit-export)
src/handler.ts                 adapter: the host's request and context to the export; settings, one client per process
src/export.ts                  the flow: token, query, paging, file, failures as problems
src/query.ts                   validation of the caller's query (the filters of GET /v1/audit)
src/upstream.ts                client of the audit service: timeout, retry, Retry-After, circuit breaker, page checks
src/pager.ts                   follows the cursor, applies the row cap, refuses a cursor that comes back
src/csv.ts, src/jsonl.ts       the two writers
src/naming.ts                  file name, tenant alias from the token
src/problems.ts, correlation.ts, config.ts
scripts/local-host.mjs         local stand-in for the Functions host (no Core Tools needed)
scripts/load.mjs               autocannon load for the capacity test (this machine only, unless allowed)
scripts/package.sh             the zip that is deployed; try-package.sh loads the function from it
.github/workflows/check.yml    tests and package, for every pull request
contracts/openapi.yaml         the contract of the endpoint
contracts/audit.openapi.yaml   copy of the audit service's contract
tests/                         Vitest, with a fake audit service held against the contract
host.json, local.settings.example.json, .funcignore
```

## Deployment

| Part | Where |
|---|---|
| The function app, its storage account, its identity, the logs, the settings, CORS and the capacity | Terraform, `envs/prod/functions.tf` in [`infrastructure`](https://github.com/RSO-ekipa10/infrastructure) |
| Which commit runs | `functions/audit-export.yaml` in [`deployments`](https://github.com/RSO-ekipa10/deployments) |
| Bringing it there, the test afterwards and the way back | the workflow `function` of `deployments`, the only repository that logs in to Azure |

1. A pull request here has to pass `check`: lint, type check, tests with coverage, build, and the package. `scripts/package.sh`
   packs `dist/`, `host.json`, `package.json` and the production dependencies, and `scripts/try-package.sh` loads the
   function from it and asks it once.
2. After the merge a pull request in `deployments` moves `revision` to the new commit of `main`.
3. The workflow `function` builds and packs that commit with the same script and deploys it. Then it asks the function
   from outside: a request without a token has to be refused by the function itself, and the page of the application has to
   be allowed to call it. When that fails, the commit that ran before comes back.

There is no secret in any of this. The app reads its package and writes its logs with its own identity, and the audit log
with the token of the admin who asks.

**What the app on Azure showed** (26 December 2026): a repeated query parameter arrives whole (`type=a&type=b` gave the rows of
both), the platform passes `Access-Control-Expose-Headers` on, and after three minutes without a request the first answer
took 1.5 s, the next ones about 50 ms.

**While the cluster is off** the function answers, but an export ends with `502 upstream_unreachable`: there is no audit
service to read from.

**The capacity** is in `functions.tf`: the most instances at a time, the memory of each, and how many exports one takes at
once. A change is a pull request there. To try one under load for an hour, `az functionapp scale config set` does the same by
hand, and the next apply of Terraform puts it back.
