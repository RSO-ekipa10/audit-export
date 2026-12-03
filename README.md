# audit-export

The audit-log export of Chance as a serverless function (course requirement 16): a tenant admin downloads the audit
log of their tenant as one CSV or JSON Lines file.

> **Status: the proposed function, built locally, not deployed.** Which function to build is still open for the team,
> so nothing here exists on Azure. The platform is the proposal of ADR-038 (Azure Functions, Flex Consumption,
> TypeScript).

## Why this function, and why serverless

The export is **read-only** (it changes nothing in Chance), **off the critical path** (trading and payments never
wait for it), and **easy to put under load** for the "monitor and adjust capacity" part of requirement 16 (many admins
exporting at once; a long file takes seconds). It also runs **outside the cluster**, so it costs the node nothing,
and it scales to zero when nobody exports (Flex Consumption bills execution time, with a monthly free grant). The
language is the one of the services (TypeScript on Node.js 24).

## App settings

| Setting | Default | Meaning |
|---|---|---|
| `AUDIT_API_BASE_URL` | (required) | Public address of the gateway, for example `https://gateway.example` |
| `EXPORT_MAX_ROWS` | `50000` | Row cap (1 to 1 000 000) |
| `EXPORT_PAGE_SIZE` | `100` | Entries per upstream page (the contract allows 1 to 100) |
| `EXPORT_DEADLINE_MS` | `180000` | Overall deadline, at most 220 000 |
| `UPSTREAM_PAGE_TIMEOUT_MS` | `15000` | Timeout of one upstream page |
| `UPSTREAM_RETRIES` | `2` | Retries after the first try of a page (0 to 5) |
| `UPSTREAM_RETRY_BASE_MS`, `UPSTREAM_RETRY_MAX_MS` | `250`, `10000` | First backoff delay; the longest wait, also the longest `Retry-After` honoured |
| `UPSTREAM_BREAKER_THRESHOLD`, `UPSTREAM_BREAKER_RESET_MS` | `5`, `30000` | Circuit breaker |
| `AUTH_TENANT_CLAIM` | `organization` | Dot path of the tenant claim, only for the file name |
| `EXPORT_CSV_BOM` | `true` | UTF-8 byte order mark at the start of a CSV file |

None of them is a secret: the caller's own token is the only credential, and the function never stores it.

## Run it locally

```
npm install
npm run lint
npm run typecheck
npm test            # Vitest, coverage gate 80 %: npm test -- --coverage
npm run build       # tsc to dist/
```
