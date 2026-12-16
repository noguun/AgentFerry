import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ciRange, maintainer, publicIdentity, publicTrailers } from '../scripts/public-identity.mjs';

const email = '170904266+noguun@users.noreply.github.com';
const other = 'test-handle <123+test-handle@users.noreply.github.com>';
const privateLabel = 'Fixture Display';
const script = fileURLToPath(new URL('../scripts/check-public.mjs', import.meta.url));

test('only the canonical maintainer pair identifies owner commits and other contributors retain credit', () => {
  assert.equal(publicIdentity('noguun <' + email + '>', true), true);
  for (const bad of [privateLabel + ' <' + email + '>', 'noguun <noguun@users.noreply.github.com>',
    'noguun <123+noguun@users.noreply.github.com>', 'alias <170904266+alias@users.noreply.github.com>']) {
    assert.equal(publicIdentity(bad, false), false);
    assert.equal(publicTrailers('Task\n\nCo-authored-by: ' + bad), false);
  }
  assert.equal(publicIdentity(other, true), false);
  assert.equal(publicIdentity(other, false), true);
  assert.equal(publicTrailers('Signed-off-by: ' + other), true);
  const pr = { head: { repo: { id: 1 } }, base: { repo: { id: 2 } }, user: { login: 'test-handle' } };
  assert.equal(ciRange({ pull_request: pr }).ownerOnly, false);
  pr.user.login = 'noguun';
  assert.equal(ciRange({ pull_request: pr }).ownerOnly, true);
});

test('real Git checks cover both raw fields, earlier commits, local overrides and silent rejection', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'public-identity-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const event = join(cwd, '.git', 'event.json');
  const message = join(cwd, '.git', 'COMMIT_EDITMSG');
  const env = {
    PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1',
    GITHUB_EVENT_PATH: event, GIT_AUTHOR_NAME: 'noguun', GIT_COMMITTER_NAME: 'noguun',
    GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email
  };
  function git(...args) {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    return result.stdout.trim();
  }
  function check(ok, args, overrides = {}, input = '') {
    const stdin = join(cwd, '.git', 'refs-to-push');
    writeFileSync(stdin, input);
    const fd = openSync(stdin, 'r');
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd, env: { ...env, ...overrides }, stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 10000
    });
    closeSync(fd);
    const logs = result.stdout + result.stderr;
    assert.equal(logs.includes(privateLabel) || logs.includes(email), false);
    assert.equal(result.status, ok ? 0 : 1, args[0]);
    if (!ok) assert.doesNotMatch(logs, /could not finish/);
  }
  git('init', '-q');
  git('config', 'user.name', 'noguun');
  git('config', 'user.email', email);
  writeFileSync(join(cwd, 'sample'), 'fixture');
  git('add', 'sample');
  git('commit', '-qm', 'Root');
  check(true, ['--release']);
  const base = git('rev-parse', 'HEAD');
  const commit = (overrides, text = 'Change') => {
    const result = spawnSync('git', ['commit-tree', 'HEAD^{tree}', '-p', base, '-m', text],
      { cwd, env: { ...env, ...overrides }, encoding: 'utf8' });
    assert.equal(result.status, 0);
    return result.stdout.trim();
  };
  const good = commit({});
  const bad = commit({ GIT_AUTHOR_NAME: privateLabel });
  const tip = git('commit-tree', 'HEAD^{tree}', '-p', bad, '-m', 'Clean tip');
  const pull = head => ({ pull_request: {
    user: { login: 'noguun' }, base: { sha: base, repo: { id: 1 } }, head: { sha: head, repo: { id: 1 } }
  } });
  // HEAD is still clean. The check must follow the actual event range.
  writeFileSync(join(cwd, '.mailmap'), maintainer + ' ' + privateLabel + ' <' + email + '>\n');
  for (const [ok, payload] of [
    [true, pull(good)], [false, pull(tip)], [false, pull(commit({ GIT_COMMITTER_NAME: privateLabel }))],
    [false, pull(commit({}, 'Task\n\nCo-authored-by: ' + privateLabel + ' <' + email + '>'))],
    [true, { before: base, after: good }], [false, { before: base, after: bad }]
  ]) {
    writeFileSync(event, JSON.stringify(payload));
    check(ok, ['--ci']);
  }
  check(false, ['--pre-push'], {}, 'refs/heads/test ' + tip + ' refs/heads/test ' + base + '\n');
  check(true, ['--pre-push'], {}, 'refs/heads/test ' + good + ' refs/heads/test ' + '0'.repeat(40) + '\n');
  writeFileSync(message, 'Change');
  check(true, ['--commit-msg', message]);
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) {
    check(false, ['--commit-msg', message], { [key]: privateLabel });
  }
  writeFileSync(join(cwd, '.public-deny'), privateLabel);
  writeFileSync(message, privateLabel);
  check(false, ['--commit-msg', message]);
});
