// Builds docs/index.html from the run files in docs/data. The page is static: it embeds the latest run
// and lists the earlier dates, so GitHub Pages can serve it with no JavaScript fetches.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function runCard(r, sentryOrg) {
  const traceLink = r.traceId && sentryOrg ? `https://${sentryOrg}.sentry.io/explore/traces/trace/${r.traceId}/` : null;
  const rows = r.shortlist.map((j) => `
      <tr>
        <td class="score"><b>${j.score}</b></td>
        <td>${j.url ? `<a href="${esc(j.url)}" rel="noopener">${esc(j.title)}</a>` : esc(j.title)}<div class="muted">${esc(j.board)}</div></td>
        <td>${esc(j.reasons)}${j.gaps ? `<div class="gaps">Gaps: ${esc(j.gaps)}</div>` : ""}${j.note ? `<div class="note">${esc(j.note)}</div>` : ""}</td>
      </tr>`).join("");
  const steps = r.log.map((l, i) => `<li class="${l.ok ? "" : "err"}"><code>${esc(l.tool)}</code> ${esc(JSON.stringify(l.args)).slice(0, 110)} <span class="muted">→ ${esc(l.summary)} · ${l.ms} ms</span></li>`).join("");
  return `
  <section class="run">
    <h2>${esc(r.strategy)} strategy <span class="muted">· ${r.turns} model turns · ${r.toolCalls} tool calls (${r.toolErrors} failed) · ${r.postingsRead ?? "?"} postings read${r.nudges ? " · nudged once" : ""} · ${r.tokens.total.toLocaleString()} tokens · ${(r.ms / 1000).toFixed(0)} s · stopped: ${esc(r.stopReason)}</span></h2>
    <p class="summary">${esc(r.summary)}</p>
    ${traceLink ? `<p class="muted">Sentry trace: <a href="${traceLink}" rel="noopener">${r.traceId}</a> (the org's members can open it; the write-up shows screenshots)</p>` : ""}
    <table><thead><tr><th>Fit</th><th>Role</th><th>Why</th></tr></thead><tbody>${rows || `<tr><td colspan="3" class="muted">nothing shortlisted</td></tr>`}</tbody></table>
    <details><summary>How it got there: ${r.log.length} tool calls in order</summary><ol>${steps}</ol></details>
  </section>`;
}

export async function buildSite(dataDir) {
  const files = (await readdir(dataDir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  if (!files.length) return;
  const latest = JSON.parse(await readFile(join(dataDir, files[0]), "utf8"));
  const sentryOrg = process.env.SENTRY_ORG || "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Job Scout — ${esc(latest.date)}</title>
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:980px;margin:2rem auto;padding:0 1rem;color:#1b1b1f;background:#fafafa}
  h1{margin-bottom:.2rem} .muted{color:#6b6b76;font-weight:400;font-size:.9em} .run{background:#fff;border:1px solid #e3e3e8;border-radius:10px;padding:1rem 1.2rem;margin:1.2rem 0}
  table{width:100%;border-collapse:collapse;margin-top:.6rem} th,td{text-align:left;vertical-align:top;padding:.5rem .4rem;border-top:1px solid #eee} th{font-size:.85em;color:#6b6b76}
  td.score{font-size:1.3em;width:3em} .gaps{color:#9a4b00;font-size:.9em;margin-top:.3rem} .note{color:#2b4a7a;font-size:.9em;margin-top:.3rem;font-style:italic}
  details{margin-top:.8rem} ol{font-size:.85em} li.err{color:#b3261e} code{background:#f1f1f4;padding:0 .25em;border-radius:3px} .summary{white-space:pre-wrap}
  .profile{background:#eef3ff;border-radius:10px;padding:.8rem 1.2rem}
</style></head><body>
<h1>Job Scout</h1>
<p class="muted">An agent that searches public company job boards for one candidate, with every model call, tool call and token recorded in Sentry. Last run: ${esc(latest.date)} · model ${esc(latest.model)}.</p>
<div class="profile"><b>${esc(latest.profile.title)}</b> · wants ${esc((latest.profile.roles || []).join(", "))} · in ${esc((latest.profile.locations || []).join(", "))}</div>
${latest.runs.map((r) => runCard(r, sentryOrg)).join("\n")}
<p class="muted">Earlier runs: ${files.map((f) => `<a href="data/${f}">${f.slice(0, 10)}</a>`).join(" · ")} · <a href="https://github.com/abhibm360-sys/job-scout">source</a></p>
</body></html>`;
  await writeFile(join(dirname(dataDir), "index.html"), html);
}
