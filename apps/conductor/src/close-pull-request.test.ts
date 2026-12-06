import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('closes the session branch’s PR before posting its reason and reports partial success', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'crew-close-pr-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.CREW_HOME = home;
  process.env.CREW_GITHUB_APP_ID = '1';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.CREW_GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const branch = 'crew/session-1';
  const sessionId = 'session-1';
  const workdir = join(home, 'work');
  const gitDir = join(home, 'run', sessionId, 'code.git');
  mkdirSync(join(workdir, 'repo'), { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', branch, gitDir]);

  const { closePullRequest, codeSettings } = await import('./code.ts');
  const settings = codeSettings({ repo: 'example/team' });
  const pr = { number: 2, html_url: 'https://github.com/example/team/pull/2' };
  const requests: string[] = [];
  let open = [pr];
  let closeStatus = 403;
  let commentStatus = 403;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const route = `${init.method} ${url.pathname}`;
    requests.push(route);
    switch (route) {
      case 'GET /repos/example/team/installation':
        return Response.json({ id: 1 });
      case 'POST /app/installations/1/access_tokens':
        return Response.json({ token: 'test-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      case 'GET /repos/example/team/pulls':
        assert.equal(url.searchParams.get('head'), `example:${branch}`);
        assert.equal(url.searchParams.get('state'), 'open');
        return Response.json(open);
      case 'PATCH /repos/example/team/pulls/2':
        assert.deepEqual(JSON.parse(String(init.body)), { state: 'closed' });
        return Response.json({ state: 'closed', merged: false }, { status: closeStatus });
      case 'POST /repos/example/team/issues/2/comments':
        assert.deepEqual(JSON.parse(String(init.body)), { body: 'Closed by the developer in Crew: Superseded' });
        return Response.json({}, { status: commentStatus });
      default:
        throw new Error(`Unexpected request: ${route}`);
    }
  });

  const close = () => closePullRequest(settings, workdir, sessionId, 'Superseded');
  const lookup = 'GET /repos/example/team/pulls';
  const update = 'PATCH /repos/example/team/pulls/2';
  const comment = 'POST /repos/example/team/issues/2/comments';

  await assert.rejects(close(), /GitHub PATCH.*403/);
  assert.deepEqual(requests.splice(0), ['GET /repos/example/team/installation', 'POST /app/installations/1/access_tokens', lookup, update]);

  open = [pr, { number: 3, html_url: 'https://github.com/example/team/pull/3' }];
  await assert.rejects(close(), /multiple open pull requests/);
  assert.deepEqual(requests.splice(0), [lookup]);

  open = [pr];
  closeStatus = 200;
  const partial = await close();
  assert.equal(partial.url, pr.html_url);
  assert.match(partial.commentError ?? '', /GitHub POST.*403/);
  assert.deepEqual(requests.splice(0), [lookup, update, comment]);

  commentStatus = 201;
  assert.deepEqual(await close(), { url: pr.html_url, number: pr.number, branch });
  assert.deepEqual(requests, [lookup, update, comment]);
});
