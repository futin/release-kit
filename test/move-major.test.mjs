import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts/move-major.sh');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A bare origin plus a clone. `commits` is a list of version-tag lists, one commit each, tagged annotated in the origin's history. `v1At` (a version
// tag) or `v1Commit` (an index into the commits) sets origin's floating v1 before the run. The clone sees only what it fetched at clone time.
function fixture({ commits, v1At = null, v1Commit = null }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'move-major-'));
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', 'main', seed);
  const shas = [];
  for (const [i, tags] of commits.entries()) {
    git(seed, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    shas.push(git(seed, 'rev-parse', 'HEAD'));
    for (const tag of tags) git(seed, 'tag', '-a', tag, '-m', tag);
  }
  if (v1At) git(seed, 'tag', 'v1', v1At);
  if (v1Commit !== null) git(seed, 'tag', 'v1', shas[v1Commit]);
  git(seed, 'push', '-q', origin, 'main', '--tags');
  const clone = path.join(dir, 'clone');
  git(dir, 'clone', '-q', origin, clone);
  return { origin, clone, shas };
}

function run(cwd, args = ['1']) {
  return spawnSync('bash', [SCRIPT, ...args], { cwd, env: ENV, encoding: 'utf8' });
}

const originV1 = origin => spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/v1^{commit}'], { cwd: origin, encoding: 'utf8' }).stdout.trim();

test('no v1 yet: creates it at the newest v1.x.y and pushes it', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0']] });
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originV1(f.origin), f.shas[1]);
  assert.match(r.stdout, /v1: none -> v1\.5\.0/);
});

test('v1 behind: moves it forward to the newest release', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0']], v1At: 'v1.4.0' });
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originV1(f.origin), f.shas[1]);
});

test('v1 already at the newest release (even as the annotated tag object): pushes nothing', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0']], v1At: 'v1.5.0' });
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /v1 already at v1\.5\.0/);
});

test('the push names the commit, not the version tag object', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0']] });
  run(f.clone);
  assert.equal(spawnSync('git', ['cat-file', '-t', 'refs/tags/v1'], { cwd: f.origin, encoding: 'utf8' }).stdout.trim(), 'commit');
});

test('another major and pre-releases never count', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0'], ['v1.6.0-rc.1'], ['v2.0.0']], v1At: 'v1.4.0' });
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originV1(f.origin), f.shas[1]);
});

test('versions sort numerically: v1.10.0 beats v1.9.0', () => {
  const f = fixture({ commits: [['v1.10.0'], ['v1.9.0']] });
  run(f.clone);
  assert.equal(originV1(f.origin), f.shas[0]);
});

test('the clone fetches origin first: a stale local v1 and a release cut after the clone are both seen', () => {
  const f = fixture({ commits: [['v1.4.0']], v1At: 'v1.4.0' });
  const seed = path.join(path.dirname(f.origin), 'seed');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'later');
  git(seed, 'tag', '-a', 'v1.5.0', '-m', 'v1.5.0');
  git(seed, 'push', '-q', f.origin, 'main', '--tags');
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originV1(f.origin), git(seed, 'rev-parse', 'HEAD'));
});

test('a hand-moved v1 is moved forward again (roll back by releasing a fix, not by moving v1)', () => {
  const f = fixture({ commits: [['v1.4.0'], ['v1.5.0']], v1Commit: 0 });
  run(f.clone);
  assert.equal(originV1(f.origin), f.shas[1]);
});

test('no v1.x.y tag at all: leaves v1 alone and exits 0', () => {
  const f = fixture({ commits: [['v2.0.0']] });
  const r = run(f.clone);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no v1\.x\.y tag/);
  assert.equal(originV1(f.origin), '');
});

test('usage: anything but one number exits 2', () => {
  const f = fixture({ commits: [['v1.0.0']] });
  for (const args of [[], ['v1'], ['1', '2'], ['-1']]) assert.equal(run(f.clone, args).status, 2, `args ${JSON.stringify(args)}`);
});
