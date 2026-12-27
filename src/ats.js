// Fetch open jobs from public job-board endpoints and map them to one schema.
// Ported from careers-mcp (careers_mcp/ats.py). Public postings only: no login, no HTML scraping.
// Built for the Workers free plan: few upstream calls per request, short timeouts, no retries.

const UA = "jobs-api/1.0 (public job postings lookup)";
const TIMEOUT_MS = 8000;
export const MAX_UPSTREAM = 6; // upstream calls allowed for one API request

export class UpstreamError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function budget(timeout) { return { used: 0, timeout }; }

async function call(b, url, init = {}) {
  if (b.used >= MAX_UPSTREAM) throw new UpstreamError(502, "upstream call budget used up");
  b.used++;
  let r;
  try {
    r = await fetch(url, { ...init, headers: { "User-Agent": UA, Accept: "application/json", ...(init.headers || {}) },
                           signal: AbortSignal.timeout(b.timeout || TIMEOUT_MS), redirect: "follow" });
  } catch (e) {
    throw new UpstreamError(504, "the job board did not answer in time");
  }
  if (r.status === 404) return { status: 404, data: null };
  if (r.status === 429) throw new UpstreamError(503, "the job board is rate-limiting requests; try again later");
  if (r.status !== 200) throw new UpstreamError(502, `the job board answered HTTP ${r.status}`);
  try { return { status: 200, data: await r.json() }; }
  catch { throw new UpstreamError(502, "the job board sent a reply that is not JSON"); }
}

export function iso(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return new Date(v > 1e11 ? v : v * 1000).toISOString();
  const d = new Date(String(v).trim().replace(" UTC", "Z"));
  return isNaN(d) ? String(v) : d.toISOString();
}

export function guessRemote(...texts) {
  const s = texts.filter(Boolean).join(" ").toLowerCase();
  if (!s) return null;
  return /\bremote\b|\banywhere\b|work from home|\bwfh\b/.test(s) ? true : null;
}

function job(kw) {
  return { company: null, ats: null, boardUrl: null, jobId: null, title: null, department: null, team: null,
           location: null, locations: [], country: null, remote: null, workplaceType: null, employmentType: null,
           postedAt: null, updatedAt: null, url: null, applyUrl: null, salaryMin: null, salaryMax: null,
           salaryCurrency: null, salaryPeriod: null, salaryText: null, ...kw };
}

// ---- HTML to plain text, for /v1/job descriptions ----
export const MAX_DESCRIPTION = 20000; // characters returned
const MAX_HTML = 300000;              // characters of upstream HTML looked at (keeps processor time bounded)
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘",
              ldquo: "“", rdquo: "”", hellip: "…", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£" };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] !== "#") return ENT[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}
// Tags out, entities decoded, one line break between blocks, list items as "- item".
export function plain(html) {
  if (!html) return "";
  const s = String(html)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>|<\/(p|div|h[1-6]|ul|ol|tr|table|section|article|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decode(s).replace(/[ \t\r\f\v\u00a0]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();
}
// parts: [{ html }, { text }, { title, html }]. Returns { description, truncated }.
function describe(parts, escaped = false) {
  let left = MAX_HTML, cut = false;
  const out = [];
  for (const p of parts) {
    let body;
    if (p.text) body = String(p.text).replace(/\r/g, "").replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();
    else {
      let h = String(p.html || "");
      if (h.length > left) { h = h.slice(0, left); cut = true; }
      left -= h.length;
      body = plain(escaped ? decode(h) : h);
    }
    if (body) out.push(p.title ? `${p.title}\n${body}` : body);
  }
  let description = out.join("\n\n");
  if (description.length > MAX_DESCRIPTION) { description = description.slice(0, MAX_DESCRIPTION); cut = true; }
  return { description: description || null, truncated: cut };
}

const WP = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site" };
const enc = encodeURIComponent;

async function greenhouse(b, slug) {
  const { status, data } = await call(b, `https://boards-api.greenhouse.io/v1/boards/${enc(slug)}/jobs?content=false&pay_transparency=true`);
  if (status !== 200 || !data || !Array.isArray(data.jobs)) return null;
  const jobs = data.jobs.map((j) => ghMap(j, slug));
  return { jobs, total: jobs.length, complete: true };
}
function ghMap(j, slug) {
    const loc = j.location?.name ?? null;
    const offices = (j.offices || []).map((o) => o.name).filter(Boolean);
    const pay = (j.pay_input_ranges || [])[0] || null;
    return job({ company: j.company_name || slug, ats: "greenhouse", boardUrl: `https://job-boards.greenhouse.io/${slug}`,
      jobId: String(j.id), title: j.title ?? null,
      department: (j.departments || []).map((d) => d.name).filter(Boolean).join(", ") || null,
      location: loc, locations: offices.length ? offices : loc ? [loc] : [], remote: guessRemote(loc, j.title),
      postedAt: iso(j.first_published), updatedAt: iso(j.updated_at), url: j.absolute_url ?? null, applyUrl: j.absolute_url ?? null,
      salaryMin: pay && pay.min_cents ? pay.min_cents / 100 : null, salaryMax: pay && pay.max_cents ? pay.max_cents / 100 : null,
      salaryCurrency: pay?.currency_type ?? null, salaryText: pay?.title ?? null });
}

async function lever(b, slug) {
  let data = null;
  for (const host of ["api.lever.co", "api.eu.lever.co"]) {
    const r = await call(b, `https://${host}/v0/postings/${enc(slug)}?mode=json`);
    if (r.status === 200 && Array.isArray(r.data)) { data = r.data; break; }
  }
  if (!data) return null;
  const jobs = data.map((j) => leverMap(j, slug));
  return { jobs, total: jobs.length, complete: true };
}
function leverMap(j, slug) {
    const cat = j.categories || {}, sal = j.salaryRange || {}, w = String(j.workplaceType || "").toLowerCase();
    return job({ company: slug, ats: "lever", boardUrl: `https://jobs.lever.co/${slug}`, jobId: j.id ?? null, title: j.text ?? null,
      department: cat.department ?? null, team: cat.team ?? null, location: cat.location ?? null,
      locations: cat.allLocations || (cat.location ? [cat.location] : []), country: j.country ?? null,
      workplaceType: WP[w] ?? null, remote: w === "remote" ? true : w === "onsite" || w === "hybrid" ? false : guessRemote(cat.location),
      employmentType: cat.commitment ?? null, postedAt: iso(j.createdAt), url: j.hostedUrl ?? null, applyUrl: j.applyUrl ?? null,
      salaryMin: sal.min ?? null, salaryMax: sal.max ?? null, salaryCurrency: sal.currency ?? null, salaryPeriod: sal.interval ?? null });
}

async function ashby(b, slug) {
  const { status, data } = await call(b, `https://api.ashbyhq.com/posting-api/job-board/${enc(slug)}?includeCompensation=true`);
  if (status !== 200 || !data || !Array.isArray(data.jobs)) return null;
  const jobs = data.jobs.filter((j) => j.isListed !== false).map((j) => ashbyMap(j, slug));
  return { jobs, total: jobs.length, complete: true };
}
function ashbyMap(j, slug) {
    const comp = j.compensation || {};
    const salary = (comp.summaryComponents || []).find((c) => c.compensationType === "Salary") || {};
    const addr = j.address?.postalAddress || {};
    const locs = [j.location, ...(j.secondaryLocations || []).map((s) => s.location)].filter(Boolean);
    const w = String(j.workplaceType || "").toLowerCase();
    return job({ company: slug, ats: "ashby", boardUrl: `https://jobs.ashbyhq.com/${slug}`, jobId: j.id ?? null, title: j.title ?? null,
      department: j.department ?? null, team: j.team ?? null, location: j.location ?? null, locations: locs,
      country: addr.addressCountry ?? null, remote: j.isRemote === null || j.isRemote === undefined ? null : Boolean(j.isRemote),
      workplaceType: WP[w] ?? null, employmentType: j.employmentType ?? null, postedAt: iso(j.publishedAt),
      url: j.jobUrl ?? null, applyUrl: j.applyUrl ?? null, salaryMin: salary.minValue ?? null, salaryMax: salary.maxValue ?? null,
      salaryCurrency: salary.currencyCode ?? null, salaryPeriod: salary.interval ?? null, salaryText: comp.compensationTierSummary ?? null });
}

// SmartRecruiters pages 100 at a time; with a search or location filter up to 3 pages (300 postings) are read.
async function smartrecruiters(b, slug, { limit, filtered }) {
  const jobs = []; let total = 0, offset = 0;
  const pages = filtered ? 3 : Math.max(1, Math.ceil(limit / 100));
  for (let p = 0; p < pages; p++) {
    const { status, data } = await call(b, `https://api.smartrecruiters.com/v1/companies/${enc(slug)}/postings?limit=100&offset=${offset}`);
    if (status !== 200 || !data) { if (p === 0) return null; break; }
    const items = data.content || [];
    total = data.totalFound || total;
    if (p === 0 && !total) return null;
    for (const j of items) jobs.push(srMap(j, slug));
    offset += items.length;
    if (!items.length || offset >= total) break;
  }
  return { jobs, total, complete: offset >= total };
}
function srMap(j, slug) {
      const loc = j.location || {};
      const where = loc.fullLocation || [loc.city, loc.region, loc.country].filter(Boolean).join(", ") || null;
      return job({ company: j.company?.name || slug, ats: "smartrecruiters", boardUrl: `https://jobs.smartrecruiters.com/${slug}`,
        jobId: String(j.id), title: j.name ?? null, department: j.department?.label ?? null, location: where, locations: where ? [where] : [],
        country: loc.country ? String(loc.country).toUpperCase() : null, remote: Boolean(loc.remote),
        workplaceType: loc.remote ? "Remote" : loc.hybrid ? "Hybrid" : "remote" in loc ? "On-site" : null,
        employmentType: j.typeOfEmployment?.label ?? null, postedAt: iso(j.releasedDate),
        url: `https://jobs.smartrecruiters.com/${slug}/${j.id}`, applyUrl: null });
}

// Workday: 20 postings per call (its own maximum). Search text and nothing else is passed through, so
// at most 3 calls (60 postings) are made per request, one after another.
function wdAge(posted) {
  const s = String(posted || "").toLowerCase();
  if (s.includes("today")) return 0;
  if (s.includes("yesterday")) return 1;
  const m = s.match(/(\d+)(\+?)\s*day/);
  return m ? Number(m[1]) + (m[2] ? 1 : 0) : null;
}

function wdParts(slug) {
  const [host, tenant, site] = slug.split("/");
  const api = `https://${host}/wday/cxs/${tenant}/${site}`;
  const board = host.endsWith("myworkdaysite.com") ? `https://${host}/recruiting/${tenant}/${site}` : `https://${host}/${site}`;
  const headers = { "Content-Type": "application/json", "Accept-Language": "en-US", Origin: `https://${host}`, Referer: board };
  return { tenant, api, board, headers };
}
function wdMap(x, tenant, board) {
  const loc = x.locationsText ?? null, multi = /^\d+\s+Locations?$/i.test(loc || "");
  const tail = x.externalPath.replace(/\/+$/, "").split("/").pop();
  const age = wdAge(x.postedOn);
  return job({ company: tenant, ats: "workday", boardUrl: board,
    jobId: tail.includes("_") ? tail.split("_").pop() : (x.bulletFields || [tail])[0], title: x.title ?? null,
    location: multi ? null : loc, locations: multi || !loc ? [] : [loc], remote: multi ? null : guessRemote(loc),
    postedAt: age !== null && age < 30 ? new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - age)).toISOString() : null,
    url: board + x.externalPath, applyUrl: board + x.externalPath });
}

// deep: read all 3 pages whatever the limit (used when a remote or date filter is applied after fetching).
async function workday(b, slug, { limit, q, deep }) {
  const { tenant, api, board, headers } = wdParts(slug);
  const jobs = []; let total = 0, offset = 0;
  const pages = deep ? 3 : Math.min(3, Math.max(1, Math.ceil(limit / 20)));
  for (let p = 0; p < pages; p++) {
    const { status, data } = await call(b, `${api}/jobs`, { method: "POST", headers,
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: q || "" }) });
    if (status !== 200 || !data || !Array.isArray(data.jobPostings)) { if (p === 0) return null; break; }
    if (p === 0) total = Number(data.total || 0);
    for (const x of data.jobPostings) {
      if (!x.externalPath) continue;
      jobs.push(wdMap(x, tenant, board));
    }
    offset += data.jobPostings.length;
    if (!data.jobPostings.length || offset >= total) break;
  }
  return { jobs, total, complete: offset >= total };
}

const FETCHERS = { greenhouse, lever, ashby, smartrecruiters, workday };

// Returns { jobs, total, complete, upstreamCalls } or null when the board does not exist.
export async function fetchJobs(system, board, opts) {
  const b = budget();
  const res = await FETCHERS[system](b, board, opts);
  return res ? { ...res, upstreamCalls: b.used } : null;
}

// remote: keep only jobs the board marks as remote. days: keep jobs posted on or after the start (UTC) of the day
// that many days ago; jobs with no usable posting date are left out and counted in excludedNoDate.
export function filterJobs(jobs, { q, location, remote, days }) {
  const ql = (q || "").toLowerCase(), ll = (location || "").toLowerCase();
  const now = new Date();
  const cutoff = days ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days) : null;
  let excludedNoDate = 0;
  const kept = jobs.filter((j) => {
    if (remote && !(j.remote === true || j.workplaceType === "Remote")) return false;
    if (ql && ![j.title, j.department, j.team].filter(Boolean).join(" ").toLowerCase().includes(ql)) return false;
    if (ll && ![j.location, ...(j.locations || []), j.country, j.workplaceType].filter(Boolean).join(" ").toLowerCase().includes(ll)) return false;
    if (cutoff !== null) {
      const t = j.postedAt ? Date.parse(j.postedAt) : NaN;
      if (isNaN(t)) { excludedNoDate++; return false; }
      if (t < cutoff) return false;
    }
    return true;
  });
  return { jobs: kept, excludedNoDate };
}

// ---- One job with its description (/v1/job). Each returns a job object or null when not found. ----
const withText = (j, d) => ({ ...j, description: d.description, truncated: d.truncated });

async function greenhouseJob(b, slug, id) {
  const { status, data } = await call(b, `https://boards-api.greenhouse.io/v1/boards/${enc(slug)}/jobs/${enc(id)}?pay_transparency=true`);
  if (status !== 200 || !data || data.id === undefined) return null;
  return withText(ghMap(data, slug), describe([{ html: data.content }], true)); // Greenhouse entity-escapes its HTML
}

async function leverJob(b, slug, id) {
  for (const host of ["api.lever.co", "api.eu.lever.co"]) {
    const { status, data } = await call(b, `https://${host}/v0/postings/${enc(slug)}/${enc(id)}`);
    if (status !== 200 || !data || Array.isArray(data) || !data.id) continue;
    const parts = [data.descriptionPlain ? { text: data.descriptionPlain } : { html: data.description },
      ...(data.lists || []).map((l) => ({ title: plain(l.text) || null, html: l.content })),
      data.additionalPlain ? { text: data.additionalPlain } : { html: data.additional }];
    return withText(leverMap(data, slug), describe(parts));
  }
  return null;
}

// Ashby has no single-posting endpoint; the board feed already carries each description.
async function ashbyJob(b, slug, id) {
  const { status, data } = await call(b, `https://api.ashbyhq.com/posting-api/job-board/${enc(slug)}?includeCompensation=true`);
  if (status !== 200 || !data || !Array.isArray(data.jobs)) return null;
  const j = data.jobs.find((x) => x.id === id && x.isListed !== false);
  if (!j) return null;
  return withText(ashbyMap(j, slug), describe([j.descriptionPlain ? { text: j.descriptionPlain } : { html: j.descriptionHtml }]));
}

async function smartrecruitersJob(b, slug, id) {
  const { status, data } = await call(b, `https://api.smartrecruiters.com/v1/companies/${enc(slug)}/postings/${enc(id)}`);
  if (status !== 200 || !data || !data.id) return null;
  const secs = data.jobAd?.sections || {};
  const parts = ["companyDescription", "jobDescription", "qualifications", "additionalInformation"]
    .map((k) => secs[k]).filter((x) => x && x.text).map((x) => ({ title: x.title || null, html: x.text }));
  const j = srMap(data, slug);
  return withText({ ...j, url: data.postingUrl || j.url, applyUrl: data.applyUrl ?? null }, describe(parts));
}

// Workday: search the board for the id (1 call), then read that posting's page (1 call).
async function workdayJob(b, slug, id) {
  const { tenant, api, board, headers } = wdParts(slug);
  const s = await call(b, `${api}/jobs`, { method: "POST", headers, body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: id }) });
  if (s.status !== 200 || !s.data || !Array.isArray(s.data.jobPostings)) return null;
  const hit = s.data.jobPostings.filter((x) => typeof x.externalPath === "string" && /^\/job\/[^?#]+$/.test(x.externalPath) && !x.externalPath.includes(".."))
    .map((x) => ({ x, j: wdMap(x, tenant, board) })).find((r) => r.j.jobId === id);
  if (!hit) return null;
  const d = await call(b, api + hit.x.externalPath, { headers: { "Accept-Language": "en-US" } });
  const info = d.status === 200 && d.data ? d.data.jobPostingInfo : null;
  if (!info) return null;
  const locs = [info.location, ...(info.additionalLocations || [])].filter(Boolean);
  const rt = String(info.remoteType || "").toLowerCase();
  const place = rt.includes("hybrid") ? "Hybrid" : /remote|virtual|home/.test(rt) ? "Remote" : /office|site/.test(rt) ? "On-site" : null;
  const j = hit.j;
  return withText({ ...j, title: info.title ?? j.title, location: info.location || j.location, locations: locs.length ? locs : j.locations,
    country: info.jobRequisitionLocation?.country?.alpha2Code || info.country?.descriptor || null, workplaceType: place,
    remote: place === "Remote" ? true : place ? false : guessRemote(...locs, j.title), employmentType: info.timeType ?? null,
    postedAt: iso(info.startDate) || j.postedAt, url: info.externalUrl || j.url, applyUrl: info.externalUrl || j.url },
    describe([{ html: info.jobDescription }]));
}

const JOB_FETCHERS = { greenhouse: greenhouseJob, lever: leverJob, ashby: ashbyJob, smartrecruiters: smartrecruitersJob, workday: workdayJob };
export const fetchJob = (system, board, id) => JOB_FETCHERS[system](budget(), board, id);

// ---- Look for a board by company name (/v1/detect?company=). One small call per system, in parallel. ----
// Workday is not tried: its address needs a tenant, a data-centre number and a site name, none of which follow from a company name.
const PROBE_TIMEOUT_MS = 4000;
export async function probeCompany(name) {
  const lower = name.toLowerCase().replace(/[^a-z0-9]+/g, ""), cased = name.replace(/[^A-Za-z0-9]+/g, "");
  const checks = [
    ["greenhouse", lower, `https://boards-api.greenhouse.io/v1/boards/${lower}`, `https://job-boards.greenhouse.io/${lower}`,
      (d) => (d && typeof d.name === "string" ? { name: d.name } : null)],
    ["lever", lower, `https://api.lever.co/v0/postings/${lower}?mode=json&limit=1`, `https://jobs.lever.co/${lower}`,
      (d) => (Array.isArray(d) && d.length ? { name: null } : null)],
    ["ashby", lower, `https://api.ashbyhq.com/posting-api/job-board/${lower}`, `https://jobs.ashbyhq.com/${lower}`,
      (d) => (d && Array.isArray(d.jobs) && d.jobs.length ? { name: null } : null)],
    ["smartrecruiters", cased, `https://api.smartrecruiters.com/v1/companies/${cased}/postings?limit=1`, `https://jobs.smartrecruiters.com/${cased}`,
      (d) => (d && d.totalFound > 0 ? { name: d.content?.[0]?.company?.name ?? null } : null)],
  ];
  const b = budget(PROBE_TIMEOUT_MS);
  const results = await Promise.all(checks.map(async ([system, board, url, boardUrl, ok]) => {
    try {
      const { status, data } = await call(b, url);
      const hit = status === 200 ? ok(data) : null;
      return { system, board, boardUrl, result: hit ? "found" : "not_found", name: hit ? hit.name : null };
    } catch { return { system, board, boardUrl, result: "error", name: null }; }
  }));
  return {
    matches: results.filter((r) => r.result === "found").map(({ system, board, boardUrl, name }) => ({ system, board, boardUrl, name })),
    tried: results.map(({ system, board, result }) => ({ system, board, result })),
  };
}
