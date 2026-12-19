import { readFileSync, appendFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const pagesName = 'pages build and deployment';
const markerName = 'wiki-deployment';

export function deploymentMarker(html) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  const matches = tags.flatMap(tag => {
    const attributes = Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)].map(match => [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4]]));
    return attributes.name === markerName ? [attributes.content] : [];
  });
  if (matches.length !== 1 || !/^[\w.-]+\/[\w.-]+:[a-f\d]{40}:\d+:\d+$/i.test(matches[0])) return null;
  return matches[0];
}

export async function requestText(url, init = {}) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
  return { status: response.status, text: await response.text(), headers: Object.fromEntries(response.headers) };
}

// Use GitHub's HTTPS hostname/certificate, with the custom domain's HTTP Host
// for Pages routing. This bypasses Cloudflare even when the custom domain only
// has an edge certificate. TLS verification stays enabled; never follow redirects.
export function requestOrigin(url, siteHost) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(target, {
      servername: target.hostname,
      headers: { Host: siteHost, Accept: 'text/html', 'Cache-Control': 'no-cache' },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 8 * 1024 * 1024) request.destroy(new Error('Origin response too large'));
      });
      response.on('end', () => resolve({ status: response.statusCode, text, headers: response.headers }));
      response.on('error', reject);
    });
    const timeout = setTimeout(() => request.destroy(new Error('Origin request timed out')), 15000);
    request.on('close', () => clearTimeout(timeout));
    request.on('error', reject);
    request.end();
  });
}

export async function purgeAfterPages({
  env = process.env,
  event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
  http = requestText,
  origin = requestOrigin,
  sleep = delay,
  log = console.log,
  attempts = 36,
  interval = 5000,
  buffer = 15000,
} = {}) {
  if (env.GITHUB_EVENT_NAME === 'workflow_run' && event.workflow_run?.name === 'Wiki Builder') {
    const { waitForPages } = await import('./wait-for-pages.mjs');
    const id = await waitForPages({ env, event, http, sleep, log });
    if (!id) return { skipped: true };
    return purgeAfterPages({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', PAGES_RUN_ID: String(id) }, event: {}, http, origin, sleep, log, attempts, interval, buffer });
  }
  const repository = env.GITHUB_REPOSITORY;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw Error('Invalid repository');
  const site = new URL(env.SITE_URL);
  if (site.protocol !== 'https:' || site.username || site.password || site.port || site.search || site.hash || !site.pathname.endsWith('/')) throw Error('SITE_URL must be an HTTPS homepage URL');
  const token = env.CF_API_TOKEN?.trim();
  const zone = env.CF_ZONE_ID?.trim();
  if (!token || /[\r\n]/.test(token) || !/^[a-f\d]{32}$/i.test(zone || '')) throw Error('Configure CF_ZONE_ID and CF_API_TOKEN in repository Actions secrets');
  if (!env.GH_TOKEN) throw Error('Missing GitHub token');
  const github = async path => {
    const response = await http(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (response.status !== 200) throw Error(`GitHub API failed: HTTP ${response.status}`);
    return JSON.parse(response.text);
  };
  let runId;
  if (env.GITHUB_EVENT_NAME === 'workflow_run') runId = event.workflow_run?.id;
  else if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    runId = env.PAGES_RUN_ID?.trim();
    if (!runId) {
      const result = await github('actions/runs?branch=gh-pages&status=success&per_page=50');
      runId = result.workflow_runs.find(run => run.name === pagesName)?.id;
    }
  } else throw Error('Only Pages completion or manual retry is supported');
  if (!/^\d+$/.test(String(runId || ''))) throw Error('No successful Pages workflow run found');
  // Re-read the run from GitHub rather than trusting event/input fields alone.
  const run = await github(`actions/runs/${runId}`);
  if (run.name !== pagesName || run.status !== 'completed' || run.conclusion !== 'success'
    || run.head_branch !== 'gh-pages' || run.head_repository?.full_name?.toLowerCase() !== repository.toLowerCase()
    || !/^[a-f\d]{40}$/i.test(run.head_sha || '')) throw Error('Selected run is not a successful Pages deployment for this repository');
  const sha = run.head_sha;
  const latest = async () => (await github('git/ref/heads/gh-pages')).object.sha === sha;
  const skip = () => {
    log('SKIP: a newer gh-pages commit exists; no further purge or validation for this deployment.');
    return { skipped: true, sha };
  };
  if (!await latest()) return skip();
  const raw = await http(`https://raw.githubusercontent.com/${repository}/${sha}/index.html`);
  const expected = raw.status === 200 ? deploymentMarker(raw.text) : null;
  if (!expected || !expected.toLowerCase().startsWith(repository.toLowerCase() + ':')) throw Error('Deployed HTML has no valid wiki-deployment marker; deploy the updated build workflow first');
  log(`Pages deployment completed: ${sha}; expected build: ${expected}`);

  const originURL = new URL(site.pathname, `https://${repository.split('/')[0].toLowerCase()}.github.io`);
  originURL.searchParams.set('wiki_verify', sha);
  await sleep(buffer);
  const waitForBuild = async (label, read) => {
    let matches = 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (!await latest()) return false;
      try {
        const response = await read();
        if (response.status === 200 && deploymentMarker(response.text) === expected) {
          if (label === 'edge') log(`Edge version verified; CF-Cache-Status=${response.headers['cf-cache-status'] || 'absent'}, Age=${response.headers.age || 'absent'}, CF-Ray=${response.headers['cf-ray'] || 'absent'}`);
          if (++matches === 2) return true;
        } else matches = 0;
      } catch { matches = 0; }
      log(`Waiting for ${label} to serve the deployed build (${attempt + 1}/${attempts}).`);
      if (attempt + 1 < attempts) await sleep(interval);
    }
    throw Error(`${label} did not serve the deployed build; refusing to report success`);
  };
  if (!await waitForBuild('origin', () => origin(originURL.href, site.host))) return skip();
  log('GitHub Pages origin returned the new build twice; starting Cloudflare purge.');
  let accepted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await latest()) return skip();
    let response;
    try {
      response = await http(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ purge_everything: true }),
      });
    } catch {
      if (attempt === 2) throw Error('Cloudflare purge network request failed');
    }
    if (response && response.status >= 200 && response.status < 300) {
      let result;
      try { result = JSON.parse(response.text); } catch { throw Error('Invalid Cloudflare purge response'); }
      if (result.success !== true) throw Error('Cloudflare did not accept the purge (success is not true); check token scope and zone');
      accepted = true;
      log('Cloudflare purge accepted: success=true.');
      break;
    }
    if (response && response.status !== 429 && response.status < 500) throw Error(`Cloudflare purge failed: HTTP ${response.status}; check token scope and zone`);
    if (attempt === 2) throw Error(`Cloudflare purge failed: HTTP ${response?.status || 'network error'}`);
    const retryAfter = Number(response?.headers?.['retry-after']);
    const backoff = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 60000) : 2000 * 2 ** attempt;
    await sleep(backoff);
  }
  if (!accepted) throw Error('Cloudflare purge was not accepted');
  // Deliberately use the canonical public URL, with normal cache semantics.
  // Cache-busting/no-cache here would hide an old Cloudflare cache entry.
  if (!await waitForBuild('edge', () => http(site.href))) return { ...skip(), purged: true };
  log('SUCCESS: deployed version verified at origin and public edge after purge.');
  return { skipped: false, purged: true, sha, build: expected };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  purgeAfterPages().then(result => {
    const summary = result.skipped
      ? `### Cloudflare cache\nSuperseded deployment: stopped processing; the newer Pages deployment owns cache invalidation.\n\nPurge already accepted: ${result.purged === true}\n`
      : `### Cloudflare cache\nPurge accepted and public build verified.\n\nPages SHA: \`${result.sha}\`\nBuild: \`${result.build}\`\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }).catch(error => {
    // Never print request headers/Cloudflare response bodies containing secrets.
    const safe = String(error.message).replaceAll(process.env.CF_API_TOKEN || '\0', '[redacted]').replaceAll(process.env.CF_ZONE_ID || '\0', '[redacted]').replaceAll(process.env.GH_TOKEN || '\0', '[redacted]');
    console.error(`::error::${safe}`);
    process.exitCode = 1;
  });
}
