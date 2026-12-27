// CLI: node --import ./src/instrument.js src/run.js [--profile profile.json] [--strategy frugal|greedy|both] [--out docs/data]
import "./instrument.js";
import * as Sentry from "@sentry/node";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { runAgent, makeClient, DEFAULT_MODEL } from "./agent.js";
import { buildSite } from "./site.js";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const profilePath = arg("profile", "profile.json");
const strategyArg = arg("strategy", "both");
const outDir = arg("out", "docs/data");
const model = arg("model", process.env.JOB_SCOUT_MODEL || DEFAULT_MODEL);
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) { console.error("GEMINI_API_KEY is not set"); process.exit(2); }

const profile = JSON.parse(await readFile(profilePath, "utf8"));
const client = makeClient({ apiKey, baseUrl: process.env.GEMINI_BASE_URL });
const strategies = strategyArg === "both" ? ["frugal", "greedy"] : [strategyArg];
const date = new Date().toISOString().slice(0, 10);
const results = [];

for (const strategy of strategies) {
  const runId = `${date}-${strategy}-${randomUUID().slice(0, 8)}`;
  console.log(`== ${strategy} run ${runId} (${model})`);
  const t0 = Date.now();
  let result;
  try {
    // Each strategy gets its own trace, so the two runs can be compared side by side in Sentry.
    result = await Sentry.startNewTrace(() => Sentry.withScope(async (scope) => {
      scope.setTag("job_scout.strategy", strategy);
      return runAgent({ client, profile, strategy, model, runId, log: (m) => console.log("  " + m) });
    }));
  } catch (e) {
    Sentry.captureException(e);
    console.error(`  run failed: ${e.message}`);
    result = { runId, strategy, model, summary: `Run failed: ${e.message}`, shortlist: [], tokens: { input: 0, output: 0, total: 0 }, turns: 0, toolCalls: 0, toolErrors: 0, stopReason: "error", log: [], traceId: null };
  }
  result.ms = Date.now() - t0;
  result.date = date;
  results.push(result);
  console.log(`  ${result.shortlist.length} shortlisted, ${result.toolCalls} tool calls (${result.toolErrors} failed), ${result.tokens.total} tokens, ${(result.ms / 1000).toFixed(1)} s, stop=${result.stopReason}`);
  if (result.traceId) console.log(`  trace ${result.traceId}`);
}

await mkdir(outDir, { recursive: true });
const file = `${outDir}/${date}.json`;
await writeFile(file, JSON.stringify({ date, model, profile: { title: profile.title, roles: profile.target_roles, locations: profile.locations }, runs: results }, null, 2));
await writeFile(`${outDir}/latest.json`, JSON.stringify({ date, file: `${date}.json` }));
await buildSite(outDir);
console.log(`wrote ${file}`);
await Sentry.flush(10_000);
