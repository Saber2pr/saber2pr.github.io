import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForPages } from './wait-for-pages.mjs';

const sha = 'a'.repeat(40), source = 'b'.repeat(40), repo = 'Saber2pr/zh';
function fixture(options = {}) {
  let reads = 0, heads = 0;
  const logs = [];
  const http = async (url, init) => {
    assert.ok(!init?.method || init.method === 'GET', 'Pages gate must never purge');
    let data;
    if (url.endsWith('/actions/runs/123')) data = {
      name: 'Wiki Builder', status: 'completed', conclusion: 'success', head_branch: 'master',
      head_repository: { full_name: repo }, head_sha: source, run_attempt: 1, ...options.build,
    };
    else if (url.endsWith('/git/ref/heads/gh-pages')) data = { object: { sha: ++heads >= (options.supersededAt || Infinity) ? 'c'.repeat(40) : sha } };
    else if (url.startsWith('https://raw.githubusercontent.com/')) return {
      status: 200, text: `<meta name="wiki-deployment" content="${options.marker || `${repo}:${source}:123:1`}">`,
    };
    else if (url.includes('/actions/runs?')) {
      assert.ok(url.includes(`head_sha=${sha}`));
      const run = { id: 789, name: 'pages build and deployment', head_sha: sha, status: 'completed', conclusion: 'success' };
      data = { workflow_runs: options.runs?.(++reads, run) ?? [run] };
    } else throw Error('Unexpected request');
    return { status: 200, text: JSON.stringify(data) };
  };
  return { logs, run: () => waitForPages({ env: { GITHUB_REPOSITORY: repo, GH_TOKEN: 'test' }, event: { workflow_run: { id: 123 } }, http, sleep: async () => {}, log: v => logs.push(v), attempts: 4 }) };
}

test('build completion waits for actual matching Pages deployment, ignoring unrelated successes', async () => {
  const f = fixture({ runs: (n, run) => n === 1 ? [{ ...run, head_sha: 'd'.repeat(40) }] : n === 2 ? [{ ...run, status: 'in_progress' }] : [run] });
  assert.equal(await f.run(), 789);
  assert.equal(f.logs.filter(v => v.includes('Waiting')).length, 2);
});
test('failed actual Pages deployment never passes the purge gate', async () => {
  await assert.rejects(fixture({ runs: (n, run) => [{ ...run, conclusion: 'failure' }] }).run, /Actual Pages deployment failed/);
});
test('Pages deployment never appears: bounded failure', async () => {
  await assert.rejects(fixture({ runs: () => [] }).run, /Timed out/);
});
test('superseded build marker and newer gh-pages SHA skip the purge gate', async () => {
  assert.equal(await fixture({ marker: `${repo}:${source}:456:1` }).run(), null);
  assert.equal(await fixture({ supersededAt: 2 }).run(), null);
});
test('untrusted or failed build completion is rejected', async () => {
  for (const build of [{ conclusion: 'failure' }, { name: 'other' }, { head_branch: 'feature' }, { head_repository: { full_name: 'other/repo' } }]) {
    await assert.rejects(fixture({ build }).run, /Not a successful trusted/);
  }
});
test('a previous build attempt cannot pass the gate for a retry', async () => {
  assert.equal(await fixture({ build: { run_attempt: 2 } }).run(), null);
});
