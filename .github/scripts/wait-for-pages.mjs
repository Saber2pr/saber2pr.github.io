import { requestText } from './cloudflare-after-pages.mjs';
import { deploymentMarker } from './cloudflare-after-pages.mjs';
import { setTimeout as delay } from 'node:timers/promises';

// Legacy Pages uses a GitHub-managed dynamic workflow. Do not rely on that
// workflow emitting workflow_run: poll its real deployment result instead.
export async function waitForPages({ env, event, http = requestText, sleep = delay, log = console.log, attempts = 60, interval = 10000 }) {
  const repo = env.GITHUB_REPOSITORY;
  const id = event.workflow_run?.id;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^\d+$/.test(String(id || '')) || !env.GH_TOKEN) throw Error('Invalid build completion event');
  const github = async path => {
    const response = await http(`https://api.github.com/repos/${repo}/${path}`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (response.status !== 200) throw Error(`GitHub Pages gate failed: HTTP ${response.status}`);
    return JSON.parse(response.text);
  };
  const build = await github(`actions/runs/${id}`);
  if (build.name !== 'Wiki Builder' || build.status !== 'completed' || build.conclusion !== 'success'
    || build.head_branch !== 'master' || build.head_repository?.full_name?.toLowerCase() !== repo.toLowerCase()
    || !/^[a-f\d]{40}$/i.test(build.head_sha || '') || !Number.isInteger(build.run_attempt)) throw Error('Not a successful trusted Wiki Builder run');
  const head = async () => (await github('git/ref/heads/gh-pages')).object.sha;
  const sha = await head();
  if (!/^[a-f\d]{40}$/i.test(sha || '')) throw Error('Invalid gh-pages SHA');
  const source = await http(`https://raw.githubusercontent.com/${repo}/${sha}/index.html`);
  if (source.status !== 200) throw Error(`Cannot read deployed build: HTTP ${source.status}`);
  const marker = deploymentMarker(source.text);
  if (!marker) throw Error('Missing deployment marker');
  if (marker !== `${repo}:${build.head_sha}:${id}:${build.run_attempt}`) {
    log('SKIP: gh-pages no longer belongs to this build.');
    return null;
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await head() !== sha) {
      log('SKIP: a newer gh-pages commit replaced this build while awaiting Pages.');
      return null;
    }
    const result = await github(`actions/runs?branch=gh-pages&head_sha=${sha}&per_page=100`);
    const run = result.workflow_runs.find(run => run.name === 'pages build and deployment' && run.head_sha === sha);
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw Error(`Actual Pages deployment failed: ${run.conclusion}`);
      log(`Actual Pages deployment succeeded: run ${run.id}, SHA ${sha}.`);
      return run.id;
    }
    log(`Waiting for actual Pages deployment (${attempt + 1}/${attempts}). No purge requested.`);
    if (attempt + 1 < attempts) await sleep(interval);
  }
  throw Error('Timed out waiting for actual Pages deployment; no purge requested');
}
