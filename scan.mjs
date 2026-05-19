#!/usr/bin/env node

/**
 * scan.mjs — Zero-token portal scanner
 *
 * Fetches Greenhouse, Ashby, Lever, YC Work at a Startup, and Workday
 * APIs directly, applies title and location filters from portals.yml,
 * deduplicates against existing history, and appends new offers to
 * pipeline.md + scan-history.tsv.
 *
 * Zero Claude API tokens — pure HTTP + JSON.
 *
 * Usage:
 *   node scan.mjs                  # scan all enabled companies
 *   node scan.mjs --dry-run        # preview without writing files
 *   node scan.mjs --company Cohere # scan a single company
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import yaml from 'js-yaml';
const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

// Ensure required directories exist (fresh setup)
mkdirSync('data', { recursive: true });

const CONCURRENCY = 10;
const FETCH_TIMEOUT_MS = 10_000;

// ── API detection ───────────────────────────────────────────────────

export function detectApi(company) {
  // Greenhouse: explicit api field
  if (company.api && company.api.includes('greenhouse')) {
    return { type: 'greenhouse', url: company.api };
  }

  const url = company.careers_url || '';

  // Ashby
  const ashbyMatch = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (ashbyMatch) {
    return {
      type: 'ashby',
      url: `https://api.ashbyhq.com/posting-api/job-board/${ashbyMatch[1]}?includeCompensation=true`,
    };
  }

  // Lever
  const leverMatch = url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (leverMatch) {
    return {
      type: 'lever',
      url: `https://api.lever.co/v0/postings/${leverMatch[1]}`,
    };
  }

  // Greenhouse EU boards
  const ghEuMatch = url.match(/job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/);
  if (ghEuMatch && !company.api) {
    return {
      type: 'greenhouse',
      url: `https://boards-api.greenhouse.io/v1/boards/${ghEuMatch[1]}/jobs`,
    };
  }

  // YC Work at a Startup — HTML-embedded Inertia.js payload
  if (/workatastartup\.com\/jobs(?:\/l\/[^?#]+)?/.test(url)) {
    return { type: 'yc', url };
  }

  // Workday — POST /wday/cxs/{tenant}/{site}/jobs, paginated
  // URL pattern: https://{tenant}.wd{N}.myworkdayjobs.com/[en-US/]{site}[/...]
  const wdMatch = url.match(/https?:\/\/([^.]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:en-US\/)?([^/?#]+)/);
  if (wdMatch) {
    const [, tenant, shard, site] = wdMatch;
    return {
      type: 'workday',
      url: `https://${tenant}.${shard}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`,
      tenant,
      shard,
      site,
    };
  }

  return null;
}

// ── API parsers ─────────────────────────────────────────────────────

function parseGreenhouse(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.absolute_url || '',
    company: companyName,
    location: j.location?.name || '',
    datePosted: (j.first_published || j.updated_at || '').slice(0, 10),
  }));
}

function parseAshby(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.jobUrl || '',
    company: companyName,
    location: j.location || '',
    datePosted: (j.publishedAt || '').slice(0, 10),
  }));
}

function parseLever(json, companyName) {
  if (!Array.isArray(json)) return [];
  return json.map(j => ({
    title: j.text || '',
    url: j.hostedUrl || '',
    company: companyName,
    location: j.categories?.location || '',
    datePosted: j.createdAt ? new Date(j.createdAt).toISOString().slice(0, 10) : '',
  }));
}

// YC Work at a Startup parser
//
// Pages under workatastartup.com/jobs/l/{role} are Inertia.js server-rendered HTML.
// The props payload lives in a `data-page="..."` attribute with HTML-entity-encoded JSON.
// We extract, decode, parse, and map the jobs array. Each job carries its own real
// companyName so a single YC pseudo-entry can cover many YC hiring companies.

export function parseYCLastActive(relativeStr, now = new Date()) {
  if (!relativeStr) return '';
  const m = relativeStr.match(/(\d+)\s+(day|week|month|year)s?\s+ago/i);
  if (!m) return '';
  const n = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const days = unit === 'day' ? n
    : unit === 'week' ? n * 7
    : unit === 'month' ? n * 30
    : n * 365;
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

export function parseYC(html, _companyName) {
  const m = html.match(/data-page="([^"]+)"/);
  if (!m) return [];
  const decoded = m[1]
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  let data;
  try { data = JSON.parse(decoded); } catch { return []; }
  const jobs = data?.props?.jobs || [];
  if (!Array.isArray(jobs)) return [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.id ? `https://www.workatastartup.com/jobs/${j.id}` : (j.applyUrl || ''),
    company: j.companyName || '',
    location: j.location || '',
    datePosted: parseYCLastActive(j.companyLastActiveAt),
  }));
}

// Workday parser
//
// Workday's POST /wday/cxs/{tenant}/{site}/jobs returns:
//   { total, jobPostings: [{ title, externalPath, locationsText, postedOn, ... }], ... }
// Pagination is offset-based and lives in fetchWorkdayJobs below; parseWorkday only maps
// already-fetched jobs.
//
// postedOn is a relative string ("Posted Today", "Posted N Days Ago", "Posted 30+ Days Ago")
// that we translate into absolute ISO dates so the existing freshness-sort / age-label path
// still works.
//
// Some Workday tenants (e.g. Capital One) return HTTP 422 regardless of payload — tenant-
// level anti-bot. Those fetches fail and the main loop's error handler skips them without
// aborting the scan.

export function parseWorkdayPostedOn(relative, now = new Date()) {
  if (!relative) return '';
  const r = relative.toLowerCase();
  if (r.includes('today')) return new Date(now).toISOString().slice(0, 10);
  if (r.includes('yesterday')) {
    const d = new Date(now); d.setDate(d.getDate() - 1); return d.toISOString().slice(0, 10);
  }
  const m = r.match(/(\d+)\+?\s*days?\s*ago/);
  if (m) {
    const n = parseInt(m[1], 10);
    const d = new Date(now); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10);
  }
  return '';
}

export function parseWorkday(rawJobs, companyName, apiCtx) {
  if (!Array.isArray(rawJobs)) return [];
  const { tenant, shard, site } = apiCtx || {};
  return rawJobs.map(j => ({
    title: j.title || '',
    url: tenant && shard && site
      ? `https://${tenant}.${shard}.myworkdayjobs.com/en-US/${site}${j.externalPath || ''}`
      : '',
    company: companyName,
    location: j.locationsText || '',
    datePosted: parseWorkdayPostedOn(j.postedOn),
  }));
}

export const PARSERS = {
  greenhouse: parseGreenhouse,
  ashby: parseAshby,
  lever: parseLever,
  yc: parseYC,
  workday: parseWorkday,
};

// ── Age formatter ────────────────────────────────────────────────────

function formatAge(datePosted, referenceDate) {
  if (!datePosted) return '';
  const posted = new Date(datePosted);
  const ref = new Date(referenceDate);
  const days = Math.floor((ref - posted) / (1000 * 60 * 60 * 24));
  if (days < 0) return '';
  if (days <= 1) return '📅 today';
  if (days <= 6) return `📅 ${days}d`;
  const weeks = Math.floor(days / 7);
  if (days <= 59) return `📅 ${weeks}w`;
  return '📅 60d+';
}

// ── Fetch with timeout ──────────────────────────────────────────────

export async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// fetchText for HTML/text sources (e.g. YC Work at a Startup)
export async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        // YC's workatastartup.com edge enforces an Accept-header allowlist and rejects
        // the Node fetch default `Accept: */*` with HTTP 406. Send a browser-shaped
        // Accept + UA so HTML pages render.
        'User-Agent': 'Mozilla/5.0 (compatible; career-ops-scanner/1.0)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// fetchJsonPost for Workday-style POST endpoints
export async function fetchJsonPost(url, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'career-ops-scanner/1.0',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Workday pagination loop. Iterates jobPostings across offset pages.
// Only trusts `total` from the FIRST response that reports total > 0 — some tenants
// (NVIDIA) echo `total: 0` on subsequent pages, which would prematurely break a naive
// loop that re-reads `total` each iteration. Falls back on empty jobPostings as the
// terminal condition. Safety cap of 2000 jobs per tenant.
export async function fetchWorkdayJobs(apiUrl) {
  const all = [];
  let offset = 0;
  const limit = 20;
  const CAP = 2000;
  let knownTotal = null;
  while (offset < CAP) {
    const res = await fetchJsonPost(apiUrl, { appliedFacets: {}, limit, offset, searchText: '' });
    const jp = res?.jobPostings || [];
    if (jp.length === 0) break;
    all.push(...jp);
    if (knownTotal === null) {
      const t = Number(res?.total);
      if (t > 0) knownTotal = t;
    }
    if (knownTotal !== null && offset + limit >= knownTotal) break;
    offset += limit;
  }
  return all;
}

// ── Title filter ────────────────────────────────────────────────────

export function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

// ── Location filter ─────────────────────────────────────────────────

export function buildLocationFilter(locationFilter) {
  const allow = (locationFilter?.allow || []).map(k => k.toLowerCase());
  const deny = (locationFilter?.deny || []).map(k => k.toLowerCase());

  return (location) => {
    // Rule 1: blank/missing location → pass (don't drop on missing data)
    if (typeof location !== 'string' || !location.trim()) return true;
    const lower = location.toLowerCase();
    // Rule 2: deny match → fail (deny wins over allow)
    if (deny.some(k => lower.includes(k))) return false;
    // Rule 3: allow match → pass
    if (allow.some(k => lower.includes(k))) return true;
    // Rule 4: allow non-empty but nothing matched → fail (strict allow-list)
    if (allow.length > 0) return false;
    // Rule 5: allow empty, no deny hit → pass (deny-only mode)
    return true;
  };
}

// ── Dedup ───────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  // scan-history.tsv
  if (existsSync(SCAN_HISTORY_PATH)) {
    const lines = readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n');
    for (const line of lines.slice(1)) { // skip header
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }

  // pipeline.md — extract URLs from checkbox lines
  if (existsSync(PIPELINE_PATH)) {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    for (const match of text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(match[1]);
    }
  }

  // applications.md — extract URLs from report links and any inline URLs
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(match[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    // Parse markdown table rows: | # | Date | Company | Role | ...
    for (const match of text.matchAll(/\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g)) {
      const company = match[1].trim().toLowerCase();
      const role = match[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Pipeline writer ─────────────────────────────────────────────────

function appendToPipeline(offers) {
  if (offers.length === 0) return;

  let text = readFileSync(PIPELINE_PATH, 'utf-8');

  // Find "## Pending" section and append after it.
  // Fork divergence: upstream uses Spanish "## Pendientes" / "## Procesadas".
  const marker = '## Pending';
  const idx = text.indexOf(marker);
  if (idx === -1) {
    // No Pending section — append at end before Processed
    const procIdx = text.indexOf('## Processed');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}${o.ageLabel ? ' | ' + o.ageLabel : ''}`
    ).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    // Find the end of existing Pending content (next ## or end)
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;

    const block = '\n' + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}${o.ageLabel ? ' | ' + o.ageLabel : ''}`
    ).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date) {
  // Ensure file + header exist
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tdate_posted\tstatus\n', 'utf-8');
  }

  const lines = offers.map(o =>
    `${o.url}\t${date}\t${o.source}\t${o.title}\t${o.company}\t${o.datePosted || ''}\tadded`
  ).join('\n') + '\n';

  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

// ── Parallel fetch with concurrency limit ───────────────────────────

async function parallelFetch(tasks, limit) {
  const results = [];
  let i = 0;

  async function next() {
    while (i < tasks.length) {
      const task = tasks[i++];
      results.push(await task());
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => next());
  await Promise.all(workers);
  return results;
}

// ── Main ────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const companyFlag = args.indexOf('--company');
  const filterCompany = companyFlag !== -1 ? args[companyFlag + 1]?.toLowerCase() : null;

  // 1. Read portals.yml
  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first.');
    process.exit(1);
  }

  const config = parseYaml(readFileSync(PORTALS_PATH, 'utf-8'));
  const companies = config.tracked_companies || [];
  const titleFilter = buildTitleFilter(config.title_filter);
  const locationFilter = buildLocationFilter(config.location_filter);

  // 2. Filter to enabled companies with detectable APIs
  const targets = companies
    .filter(c => c.enabled !== false)
    .filter(c => !filterCompany || c.name.toLowerCase().includes(filterCompany))
    .map(c => ({ ...c, _api: detectApi(c) }))
    .filter(c => c._api !== null);

  const skippedCount = companies.filter(c => c.enabled !== false).length - targets.length;

  console.log(`Scanning ${targets.length} companies via API (${skippedCount} skipped — no API detected)`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 3. Load dedup sets
  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  // 4. Fetch all APIs
  const date = new Date().toISOString().slice(0, 10);
  let totalFound = 0;
  let totalFiltered = 0;
  let totalLocationFiltered = 0;
  let totalDupes = 0;
  const newOffers = [];
  const errors = [];

  const tasks = targets.map(company => async () => {
    const { type, url } = company._api;
    try {
      // Dispatch by source type.
      //   yc       → fetchText (HTML-embedded Inertia.js payload)
      //   workday  → fetchWorkdayJobs (POST + pagination) → parseWorkday(apiCtx)
      //   others   → fetchJson
      let jobs;
      if (type === 'yc') {
        const html = await fetchText(url);
        jobs = PARSERS.yc(html, company.name);
      } else if (type === 'workday') {
        const rawJobs = await fetchWorkdayJobs(url);
        jobs = PARSERS.workday(rawJobs, company.name, company._api);
      } else {
        const json = await fetchJson(url);
        jobs = PARSERS[type](json, company.name);
      }
      totalFound += jobs.length;

      for (const job of jobs) {
        if (!titleFilter(job.title)) {
          totalFiltered++;
          continue;
        }
        if (!locationFilter(job.location)) {
          totalLocationFiltered++;
          continue;
        }
        if (seenUrls.has(job.url)) {
          totalDupes++;
          continue;
        }
        const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
        if (seenCompanyRoles.has(key)) {
          totalDupes++;
          continue;
        }
        // Mark as seen to avoid intra-scan dupes
        seenUrls.add(job.url);
        seenCompanyRoles.add(key);
        newOffers.push({ ...job, source: `${type}-api` });
      }
    } catch (err) {
      errors.push({ company: company.name, error: err.message });
    }
  });

  await parallelFetch(tasks, CONCURRENCY);

  // Compute age labels for pipeline annotation
  for (const o of newOffers) {
    o.ageLabel = formatAge(o.datePosted, date);
  }

  // Sort new offers by freshness (freshest first)
  newOffers.sort((a, b) => {
    if (!a.datePosted && !b.datePosted) return 0;
    if (!a.datePosted) return 1;
    if (!b.datePosted) return -1;
    return b.datePosted.localeCompare(a.datePosted);
  });

  // 5. Write results
  if (!dryRun && newOffers.length > 0) {
    appendToPipeline(newOffers);
    appendToScanHistory(newOffers, date);
  }

  // 6. Print summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`Portal Scan — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  console.log(`Companies scanned:     ${targets.length}`);
  console.log(`Total jobs found:      ${totalFound}`);
  console.log(`Filtered by title:     ${totalFiltered} removed`);
  console.log(`Filtered by location:  ${totalLocationFiltered} removed`);
  console.log(`Duplicates:            ${totalDupes} skipped`);
  console.log(`New offers added:      ${newOffers.length}`);

  if (errors.length > 0) {
    console.log(`\nErrors (${errors.length}):`);
    for (const e of errors) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }

  if (newOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of newOffers) {
      const age = o.ageLabel || '';
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}${age ? ' | ' + age : ''}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log(`\n→ Run /career-ops pipeline to evaluate new offers.`);
  console.log('→ Share results and get help: https://discord.gg/8pRpHETxa4');
}

// Guard so other files (tests, retro-filter utilities) can import functions from
// scan.mjs without triggering a full scan as a side-effect.
const isDirectInvocation = process.argv[1] && process.argv[1].endsWith('scan.mjs');

if (isDirectInvocation) {
  main().catch(err => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
