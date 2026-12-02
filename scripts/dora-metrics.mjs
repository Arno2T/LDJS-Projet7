#!/usr/bin/env node
// Computes the four DORA metrics and pipeline KPIs for this repository.
//
// Read-only: it only calls `gh` (GitHub CLI, authenticated) and `git log`.
// Usage (from the repository root, after `git fetch --tags`):
//   node scripts/dora-metrics.mjs > dora-report.md
//
// Definitions (see the README "DORA metrics" section):
// - Deployment = a published SemVer GitHub release (tag vX.Y.Z, versioned GHCR images).
// - Lead time = release publication - first commit of each PR shipped in that release.
// - Failed deployment = a release declared in INCIDENTS: it shipped a problem that
//   required a corrective release. A patch release alone is not a failure (it can be
//   a planned dependency update), so incidents are declared by hand.
// - Time to restore = first CI run detecting the problem (a failed incident step, any branch)
//   -> publication of the corrective release.

import { execFileSync } from 'node:child_process';

const WORKFLOW = 'ci.yml';
// Steps whose failure reveals a problem in what is deployed (security gate on the images).
// A build or smoke test failure in the same job is caused by the PR itself, not by a release.
const INCIDENT_STEP = /^Trivy scan/;
// Releases that shipped a problem, with the release that fixed it. Keep the reason.
const INCIDENTS = new Map([
  ['v0.2.0', { fixedBy: 'v0.2.1', reason: 'libxml2 CVE in the client image (Trivy)' }],
  ['v0.3.0', { fixedBy: 'v0.3.1', reason: 'six HIGH libxml2 CVEs in the client image (Trivy)' }],
]);
// Failed runs that are known false positives, excluded from incidents and from the
// "real" success rate. Keep the reason next to each id.
const FALSE_POSITIVE_RUNS = new Map([
  [46480121947, 'Gitleaks full-history scan flagged the public sonar.projectKey (fixed in #47)'],
]);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function gh(args) {
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

const ms = (iso) => new Date(iso).getTime();

function median(values) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

function duration(value) {
  if (Number.isNaN(value)) return 'n/a';
  if (value >= DAY) return `${(value / DAY).toFixed(1)} d`;
  if (value >= HOUR) return `${(value / HOUR).toFixed(1)} h`;
  return `${(value / 60_000).toFixed(1)} min`;
}

const percent = (part, total) => (total ? `${((100 * part) / total).toFixed(0)} %` : 'n/a');
const day = (iso) => iso.slice(0, 10);

function parseVersion(tag) {
  const [major, minor, patch] = tag.replace(/^v/, '').split('.').map(Number);
  return { major, minor, patch };
}

// ---------- Data ----------

const releases = gh(['release', 'list', '--limit', '200', '--exclude-drafts', '--exclude-pre-releases',
  '--json', 'tagName,publishedAt'])
  .filter((r) => /^v\d+\.\d+\.\d+$/.test(r.tagName))
  .sort((a, b) => ms(a.publishedAt) - ms(b.publishedAt));

if (releases.length === 0) {
  console.error('No SemVer release found.');
  process.exit(1);
}

// GraphQL rather than `gh pr list --json commits`, which exceeds the API node limit.
// commits(first: 1) is the oldest commit of the PR.
const PR_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number createdAt mergedAt commits(first: 1) { nodes { commit { authoredDate } } } }
    }
  }
}`;
const repo = gh(['repo', 'view', '--json', 'owner,name']);
const prs = new Map(
  execFileSync('gh', ['api', 'graphql', '--paginate', '-f', `query=${PR_QUERY}`,
    '-f', `owner=${repo.owner.login}`, '-f', `name=${repo.name}`,
    '--jq', '.data.repository.pullRequests.nodes[] | {number, createdAt, mergedAt, firstCommit: .commits.nodes[0].commit.authoredDate}'],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter(Boolean)
    .map((json) => JSON.parse(json))
    .map((pr) => [pr.number, pr]),
);

const runs = gh(['run', 'list', '--workflow', WORKFLOW, '--limit', '1000',
  '--json', 'databaseId,event,status,conclusion,headBranch,createdAt,updatedAt'])
  .filter((r) => r.status === 'completed')
  .sort((a, b) => ms(a.createdAt) - ms(b.createdAt));

const stepsCache = new Map();
function failedSteps(runId) {
  if (!stepsCache.has(runId)) {
    const { jobs } = gh(['run', 'view', String(runId), '--json', 'jobs']);
    stepsCache.set(runId, jobs.flatMap((j) => j.steps ?? [])
      .filter((step) => step.conclusion === 'failure')
      .map((step) => step.name));
  }
  return stepsCache.get(runId);
}

// PRs shipped by a release = squash commits between the previous tag and this one.
function prsInRelease(index) {
  const tag = releases[index].tagName;
  const range = index === 0 ? tag : `${releases[index - 1].tagName}..${tag}`;
  return git(['log', '--format=%s', range])
    .split('\n')
    .filter((subject) => subject && !subject.startsWith('chore(main): release'))
    .map((subject) => Number(subject.match(/\(#(\d+)\)$/)?.[1]))
    .filter((n) => prs.has(n));
}

// ---------- Deployment frequency ----------

const first = releases[0];
const last = releases.at(-1);
const spanDays = Math.max((ms(last.publishedAt) - ms(first.publishedAt)) / DAY, 1);
const mainPushes = runs.filter((r) => r.headBranch === 'main' && r.event === 'push');

// ---------- Lead time ----------

const leadTimes = [];
const mergeToDeploy = [];
const perRelease = releases.map((release, index) => {
  const numbers = prsInRelease(index);
  const times = numbers.map((n) => {
    const pr = prs.get(n);
    const firstCommit = Math.min(ms(pr.firstCommit ?? pr.createdAt), ms(pr.createdAt));
    mergeToDeploy.push(ms(release.publishedAt) - ms(pr.mergedAt));
    return ms(release.publishedAt) - firstCommit;
  });
  leadTimes.push(...times);
  return { ...release, prs: numbers, leadTime: median(times) };
});

// ---------- Change failure rate and time to restore ----------

const byTag = new Map(releases.map((r) => [r.tagName, r]));
const incidents = [];
for (const [failedTag, { fixedBy, reason }] of INCIDENTS) {
  const release = byTag.get(failedTag);
  const fix = byTag.get(fixedBy);
  if (!release || !fix) {
    console.error(`INCIDENTS: unknown release ${release ? fixedBy : failedTag}, entry ignored.`);
    continue;
  }

  const detection = runs.find((r) =>
    r.conclusion === 'failure'
    && !FALSE_POSITIVE_RUNS.has(r.databaseId)
    && ms(r.createdAt) > ms(release.publishedAt)
    && ms(r.createdAt) < ms(fix.publishedAt)
    && failedSteps(r.databaseId).some((name) => INCIDENT_STEP.test(name)));

  incidents.push({
    failed: failedTag,
    fix: fixedBy,
    reason,
    detection,
    restore: detection ? ms(fix.publishedAt) - ms(detection.createdAt) : Number.NaN,
  });
}

// Reminder: a patch release not declared in INCIDENTS is counted as a planned release.
releases.forEach((release, index) => {
  const next = releases[index + 1];
  if (!next || INCIDENTS.has(release.tagName)) return;
  const a = parseVersion(release.tagName);
  const b = parseVersion(next.tagName);
  if (a.major === b.major && a.minor === b.minor && b.patch === a.patch + 1) {
    console.error(`Note: ${next.tagName} patches ${release.tagName} but is not declared in INCIDENTS.`);
  }
});
const restoreTimes = incidents.map((i) => i.restore).filter((v) => !Number.isNaN(v));

// ---------- Pipeline KPIs ----------

function pipelineStats(list) {
  const counted = list.filter((r) => r.conclusion !== 'cancelled' && r.conclusion !== 'skipped');
  const failures = counted.filter((r) => r.conclusion === 'failure');
  const real = failures.filter((r) => !FALSE_POSITIVE_RUNS.has(r.databaseId));
  const successes = counted.filter((r) => r.conclusion === 'success');
  return {
    total: counted.length,
    failures: failures.length,
    realFailures: real.length,
    success: percent(successes.length, counted.length),
    // A false positive is a run that should have been green.
    realSuccess: percent(successes.length + failures.length - real.length, counted.length),
    medianDuration: duration(median(successes.map((r) => ms(r.updatedAt) - ms(r.createdAt)))),
  };
}

const onMain = runs.filter((r) => r.headBranch === 'main');
const onPr = runs.filter((r) => r.event === 'pull_request');

// Main pipeline restore: failed run on main -> next successful run on main.
const mainRestore = [];
onMain.forEach((run, index) => {
  if (run.conclusion !== 'failure' || FALSE_POSITIVE_RUNS.has(run.databaseId)) return;
  if (onMain[index - 1]?.conclusion === 'failure') return; // count each red streak once
  const green = onMain.slice(index + 1).find((r) => r.conclusion === 'success');
  if (green) mainRestore.push(ms(green.createdAt) - ms(run.createdAt));
});

// ---------- Report ----------

const out = [];
const line = (text = '') => out.push(text);

line(`# DORA metrics: ${day(new Date().toISOString())}`);
line();
line(`Period: ${day(first.publishedAt)} -> ${day(last.publishedAt)} (${spanDays.toFixed(1)} days), workflow \`${WORKFLOW}\`.`);
line();
line('## DORA metrics');
line();
line('| Metric | Value | Detail |');
line('|---|---|---|');
line(`| Deployment frequency | ${releases.length} releases, ${(releases.length / (spanDays / 7)).toFixed(1)} / week | secondary: ${mainPushes.length} pushes on main |`);
line(`| Lead time for changes | median ${duration(median(leadTimes))}, mean ${duration(mean(leadTimes))} | ${leadTimes.length} PRs; merge -> release median ${duration(median(mergeToDeploy))} |`);
line(`| Change failure rate | ${percent(incidents.length, releases.length)} (${incidents.length}/${releases.length}) | ${incidents.map((i) => `${i.failed} fixed by ${i.fix}`).join(', ') || 'none'} (declared in INCIDENTS) |`);
line(`| Time to restore | median ${duration(median(restoreTimes))} | ${incidents.length} incident(s), detection -> corrective release |`);
line();
line('## Releases');
line();
line('| Release | Published | PRs | Median lead time |');
line('|---|---|---|---|');
for (const r of perRelease) {
  line(`| ${r.tagName} | ${r.publishedAt.replace('T', ' ').replace('Z', ' UTC')} | ${r.prs.map((n) => `#${n}`).join(' ') || '-'} | ${duration(r.leadTime)} |`);
}
line();
line('## Incidents');
line();
line('| Failed release | Corrective release | Reason | Detected by run | Detected at | Time to restore |');
line('|---|---|---|---|---|---|');
for (const i of incidents) {
  const run = i.detection;
  line(`| ${i.failed} | ${i.fix} | ${i.reason} | ${run ? `${run.databaseId} (${run.event}, ${run.headBranch})` : 'not found'} | ${run ? run.createdAt : '-'} | ${duration(i.restore)} |`);
}
line();
line('## Pipeline KPIs');
line();
line('| Scope | Runs | Failures (real) | Success rate (real) | Median duration (green runs) |');
line('|---|---|---|---|---|');
for (const [label, list] of [['main (push, schedule, dispatch)', onMain], ['pull requests', onPr], ['all', runs]]) {
  const s = pipelineStats(list);
  line(`| ${label} | ${s.total} | ${s.failures} (${s.realFailures}) | ${s.success} (${s.realSuccess}) | ${s.medianDuration} |`);
}
line();
line(`Main pipeline restore (red run on main -> next green run): median ${duration(median(mainRestore))} over ${mainRestore.length} streak(s).`);
line();
line('Excluded false positives:');
for (const [id, reason] of FALSE_POSITIVE_RUNS) line(`- run ${id}: ${reason}`);

console.log(out.join('\n'));
