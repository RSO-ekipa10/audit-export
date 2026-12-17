// Load for the "monitor and adjust capacity" part of course requirement 16: many exports at once, sent with
// autocannon. All of them carry one tenant admin's token; the script prints what the function answered.
//
//   LOAD_URL='http://127.0.0.1:7071/api/audit-export?format=csv' LOAD_TOKEN='<bearer token>' npm run load
//
// The settings are environment variables, so the token is never an argument in the process list:
//   LOAD_URL           the address of the export with its query (required)
//   LOAD_TOKEN         the bearer token of a tenant admin (required; never printed)
//   LOAD_CONNECTIONS   connections at once, default 4
//   LOAD_DURATION      seconds, default 10
//   LOAD_ALLOW_REMOTE  yes = the target may be another machine
//
// A target that is not this machine is refused unless LOAD_ALLOW_REMOTE=yes: every export of a deployed function app
// is billed execution time and a read of the audit service, so loading one is for the team to decide. Watch
// Application Insights while it runs (README, "Monitoring and scaling").
import process from "node:process";
import autocannon from "autocannon";

const THIS_MACHINE = ["localhost", "127.0.0.1", "[::1]"];

function stop(message) {
  process.stderr.write(`load: ${message}\n`);
  process.exit(2);
}

/** A whole number from the environment, or the default when the variable is not set. */
function wholeNumber(name, fallback, min, max, what) {
  const raw = process.env[name] ?? "";
  const value = raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) stop(`${name} must be a whole number ${what}from ${min} to ${max}`);
  return value;
}

const address = process.env.LOAD_URL ?? "";
const token = process.env.LOAD_TOKEN ?? "";
if (address === "") stop("LOAD_URL is required");
if (token === "") stop("LOAD_TOKEN is required");
const connections = wholeNumber("LOAD_CONNECTIONS", 4, 1, 1000, "");
const duration = wholeNumber("LOAD_DURATION", 10, 1, 600, "of seconds ");

const target = URL.canParse(address) ? new URL(address) : stop("LOAD_URL is not an address");
if (target.protocol !== "http:" && target.protocol !== "https:") stop("LOAD_URL must be an http(s) address");
if (!THIS_MACHINE.includes(target.hostname) && process.env.LOAD_ALLOW_REMOTE !== "yes") {
  stop(`${target.host} is not this machine; set LOAD_ALLOW_REMOTE=yes only once the team decided to load a deployed app`);
}

// Only the names of the query are printed: a filter value can name a user.
const queryNames = [...new Set(target.searchParams.keys())].join(", ") || "none";
process.stdout.write(`load: ${connections} connections for ${duration} s against ${target.origin}${target.pathname} (query: ${queryNames})\n`);

const result = await autocannon({
  url: target.href,
  method: "GET",
  connections,
  duration,
  headers: { authorization: `Bearer ${token}`, accept: "text/csv, application/x-ndjson, application/problem+json" },
});

const byStatus = Object.entries(result.statusCodeStats ?? {})
  .map(([status, { count }]) => `${status}: ${count}`)
  .join(", ");
const megabytes = (result.throughput.total / 1_000_000).toFixed(1);
process.stdout.write(
  [
    `load: ${result.requests.total} requests, ${result.requests.average} a second on average; answers by status: ${byStatus || "none"}`,
    `load: latency in ms: p50 ${result.latency.p50}, p97.5 ${result.latency.p97_5}, p99 ${result.latency.p99}, max ${result.latency.max}`,
    `load: ${megabytes} MB received; errors ${result.errors}, timeouts ${result.timeouts}, answers outside 2xx ${result.non2xx}`,
    "",
  ].join("\n"),
);
process.exit(result.errors > 0 || result.timeouts > 0 || result.non2xx > 0 ? 1 : 0);
