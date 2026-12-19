import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deploymentMarker, purgeAfterPages } from './cloudflare-after-pages.mjs';

const sha = 'a'.repeat(40), newer = 'b'.repeat(40);
const repository = 'Saber2pr/zh';
const build = `${repository}:${'c'.repeat(40)}:123:1`;
const html = value => `<html><head><meta name="wiki-deployment" content="${value}"></head><body>page</body></html>`;
const response = (text, status = 200, headers = {}) => ({ text, status, headers });

function fixture(options = {}) {
  const events = [], logs = [];
  let originReads = 0, edgeReads = 0, posts = 0, headReads = 0;
  const env = {
    GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: 'workflow_run',
    SITE_URL: 'https://saber2pr.top/zh/', GH_TOKEN: 'test-github-secret',
    CF_ZONE_ID: 'd'.repeat(32), CF_API_TOKEN: 'test-cloudflare-secret',
    ...options.env,
  };
  const http = async (url, init = {}) => {
    if (url.includes('/actions/runs?')) return response(JSON.stringify({ workflow_runs: [{ id: 789, name: 'pages build and deployment' }] }));
    if (url.endsWith('/actions/runs/789')) return response(JSON.stringify({
      name: 'pages build and deployment', status: 'completed', conclusion: 'success',
      head_branch: 'gh-pages', head_sha: sha, head_repository: { full_name: repository }, ...options.run,
    }));
    if (url.endsWith('/git/ref/heads/gh-pages')) {
      headReads++;
      return response(JSON.stringify({ object: { sha: options.head?.({ headReads, originReads, posts }) || sha } }));
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      assert.ok(url.includes(`/${sha}/index.html`));
      return response(options.sourceHTML ?? html(build));
    }
    if (url.startsWith('https://api.cloudflare.com/')) {
      posts++; events.push('purge');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, `Bearer ${env.CF_API_TOKEN}`);
      assert.deepEqual(JSON.parse(init.body), { purge_everything: true });
      return options.purge?.(posts) || response('{"success":true}');
    }
    if (url === env.SITE_URL) {
      edgeReads++; events.push('edge');
      assert.equal(init.headers, undefined, 'public validation must not bypass cache');
      return response(html(options.edge?.(edgeReads) ?? build), 200, { 'cf-cache-status': 'DYNAMIC' });
    }
    throw Error('Unexpected URL in test');
  };
  const origin = async (url, host) => {
    assert.equal(new URL(url).hostname, 'saber2pr.github.io');
    assert.equal(new URL(url).pathname, new URL(env.SITE_URL).pathname);
    assert.equal(host, 'saber2pr.top');
    originReads++; events.push('origin');
    return response(html(options.origin?.(originReads) ?? build));
  };
  return {
    events, logs, counts: () => ({ originReads, edgeReads, posts }),
    run: () => purgeAfterPages({ env, event: { workflow_run: { id: 789 } },
      http, origin, log: text => logs.push(text), sleep: async () => {}, attempts: 5, interval: 0, buffer: 0 }),
  };
}

test('only purge after two consecutive matching origin pages, then verify canonical edge content', async () => {
  const f = fixture({ origin: n => n === 1 ? 'old' : build, edge: n => n === 1 ? 'old' : build });
  assert.equal((await f.run()).purged, true);
  assert.deepEqual(f.events, ['origin', 'origin', 'origin', 'purge', 'edge', 'edge', 'edge']);
  assert.ok(f.logs.some(text => text.includes('DYNAMIC')));
  assert.ok(!f.logs.join('').includes('test-cloudflare-secret'));
});
test('origin never updated: fail without calling Cloudflare', async () => {
  const f = fixture({ origin: () => 'old' });
  await assert.rejects(f.run, /origin did not serve/);
  assert.equal(f.counts().posts, 0);
});
test('reject unsuccessful, wrong-workflow, wrong-branch and foreign-repository runs', async () => {
  for (const run of [{ conclusion: 'failure' }, { name: 'Wiki Builder' }, { head_branch: 'master' }, { head_repository: { full_name: 'attacker/repo' } }]) {
    const f = fixture({ run });
    await assert.rejects(f.run, /not a successful Pages/);
    assert.deepEqual(f.counts(), { originReads: 0, edgeReads: 0, posts: 0 });
  }
});
test('superseded deployment skips without any purge', async () => {
  const f = fixture({ head: () => newer });
  assert.equal((await f.run()).skipped, true);
  assert.equal(f.counts().posts, 0);
});
test('newer commit arriving after origin verification still prevents purge', async () => {
  const f = fixture({ head: ({ originReads }) => originReads >= 2 ? newer : sha });
  assert.equal((await f.run()).skipped, true);
  assert.equal(f.counts().posts, 0);
});
test('HTTP 200 with success=false or invalid JSON must fail', async () => {
  for (const body of ['{"success":false}', '{"success":"true"}', 'bad JSON']) {
    const f = fixture({ purge: () => response(body) });
    await assert.rejects(f.run, /Cloudflare/);
    assert.equal(f.counts().edgeReads, 0);
  }
});
test('authentication failure is not retried', async () => {
  const f = fixture({ purge: () => response('denied', 403) });
  await assert.rejects(f.run, /HTTP 403/);
  assert.equal(f.counts().posts, 1);
});
test('rate limits and server errors have bounded retries', async () => {
  const f = fixture({ purge: n => n < 3 ? response('retry', n === 1 ? 429 : 503) : response('{"success":true}') });
  assert.equal((await f.run()).purged, true);
  assert.equal(f.counts().posts, 3);
});
test('old public content after accepted purge fails instead of reporting success', async () => {
  const f = fixture({ edge: () => 'old' });
  await assert.rejects(f.run, /edge did not serve/);
  assert.equal(f.counts().posts, 1);
});
test('manual retry resolves and validates an actual successful Pages workflow', async () => {
  const f = fixture({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch' } });
  assert.equal((await f.run()).purged, true);
});
test('missing marker and missing secrets fail before purge', async () => {
  for (const options of [{ sourceHTML: '<html>legacy</html>' }, { env: { CF_API_TOKEN: '' } }]) {
    const f = fixture(options);
    await assert.rejects(f.run);
    assert.equal(f.counts().posts, 0);
  }
});
test('deployment marker handles minified/quoted attributes but rejects duplicate or malformed markers', () => {
  assert.equal(deploymentMarker(`<meta content='${build}' name='wiki-deployment'>`), build);
  assert.equal(deploymentMarker(`<meta name=wiki-deployment content=${build}>`), build);
  assert.equal(deploymentMarker(html(build) + html(build)), null);
  assert.equal(deploymentMarker(html('untrusted')), null);
});

test('superseded while warming edge stops validation without a second purge', async () => {
  const f = fixture({ head: ({ posts }) => posts ? newer : sha });
  const result = await f.run();
  assert.equal(result.skipped, true);
  assert.equal(result.purged, true);
  assert.equal(f.counts().posts, 1);
});
test('network errors and persistent server failures exhaust bounded retries', async () => {
  for (const purge of [() => { throw Error('network offline'); }, () => response('unavailable', 503)]) {
    const f = fixture({ purge });
    await assert.rejects(f.run, /Cloudflare purge/);
    assert.equal(f.counts().posts, 3);
    assert.equal(f.counts().edgeReads, 0);
  }
});

test('root homepage uses the owner Pages origin without the project path', async () => {
  const f = fixture({ env: { SITE_URL: 'https://saber2pr.top/' } });
  assert.equal((await f.run()).purged, true);
});
test('other event types cannot invoke a purge', async () => {
  const f = fixture({ env: { GITHUB_EVENT_NAME: 'pull_request' } });
  await assert.rejects(f.run, /Only Pages completion/);
  assert.equal(f.counts().posts, 0);
});
