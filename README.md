# release-kit

Shared CI and release parts for futin's Node apps: a reusable PR gate (`ci-node.yml`), an opt-in coverage gate (`tests-sync.yml`), a Conventional Commits
PR-title checker, a reusable release workflow (`release.yml`) with the reader for the releases it cuts, and the ruleset plus merge settings that make `main`
PR-only. Design: `claude-agents-dashboard` `docs/superpowers/specs/2026-10-15-release-pipeline-design.md`.

| Path | What it is |
|---|---|
| `.github/workflows/ci-node.yml` | reusable workflow: jobs `checks`, `pr-title`, `skills` |
| `.github/workflows/tests-sync.yml` | reusable workflow: job `check` runs audit-manager's tests-sync gate on a PR (§Adopting the tests-sync gate) |
| `.github/workflows/release.yml` | reusable workflow: job `release` tags and publishes every unreleased `feat\|fix\|perf` PR on `main` |
| `.github/workflows/bump-consumers.yml` | reusable workflow: jobs `version` and `bump` open one bump PR per consumer that is behind the newest tag (§Bump PRs) |
| `.github/workflows/self.yml` | this repo's own CI, releases, `v1` move and bump PRs, through `ci-node.yml`, `release.yml` and `bump-consumers.yml` |
| `scripts/pr-title.mjs` | the CLI wrapper for the title rule (which lives in `src/conventional.ts`); reads `PR_TITLE` from the environment, exit 1 with the reason on a bad title |
| `scripts/bump-consumer.mjs` | the per-consumer bump `bump-consumers.yml` runs: reads `PKG`, `REPOSITORY`, `CONSUMER`, `VERSION`, `VERSIONS`, `GH_TOKEN` from the environment |
| `rulesets/main.json` | the `main-pr-only` ruleset |
| `scripts/move-major.sh` | points the floating major tag (`v1`) at the newest `v1.x.y` and force-pushes it; the `move-v1` job runs it after every release |
| `scripts/apply-repo-settings.sh` | squash-only merge settings, auto-merge allowed + create-or-update the ruleset; `--dry-run` prints the `gh` calls |
| `src/release-cli.ts` | the `gh` adapter `release.yml` runs (`dist/esm/release-cli.js`): reads `TARGET_SHA`, `GITHUB_REPOSITORY`, `GH_TOKEN` from the environment |
| `src/release.ts`, `src/conventional.ts`, `src/git.ts` | the release engine, the title/bump/tag-message rules and the one git launcher |
| `src/read-releases.ts`, `src/releases-json.ts` | the reader for a Node backend (`readReleases`) and its build-time fallback that writes the same JSON to a file |
| `dist/` | committed build output (esm + `.d.ts` + cjs); `npm run build` regenerates it and `test/dist-drift.test.ts` fails when it is stale |

`npm test` runs the tests (Node ≥ 22; the workflow tests need `python3` with PyYAML and skip without it). `npm run build` rebuilds `dist/`.

## Adopting it in an app

1. Add `.github/workflows/ci.yml`:

   ```yaml
   name: ci
   on:
     pull_request:
       types: [opened, synchronize, reopened, edited]
       branches: [main]
     push:
       branches: [main]
   permissions:
     contents: read
   concurrency:
     group: ci-${{ github.event.pull_request.number || github.ref }}
     cancel-in-progress: true
   jobs:
     ci:
       uses: futin/release-kit/.github/workflows/ci-node.yml@v1
       with:
         check-commands: |
           pnpm typecheck
           pnpm test
   ```

   The job id **must** be `ci` and no job may set `name:`. Optional inputs: `node-version` (default `22`), `install-command` (overrides lockfile
   detection: `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `package-lock.json` → `npm ci`, neither → skipped), `skills-command` +
   `skills-paths` (an extra suite run only when a PR touches those paths), `kit-ref` (keep it equal to the `@` ref in `uses:`), `require-notes` (see
   [Adopting the notes check](#adopting-the-notes-check)).
2. Open a PR with it and get it green.
3. Read the context names off that PR: `gh pr checks <n>`. They must be exactly `ci / checks`, `ci / pr-title`, `ci / skills`.
4. Only then apply the settings, dry run first:

   ```bash
   scripts/apply-repo-settings.sh <owner>/<repo> --dry-run
   ```

   then the same without `--dry-run`. It is idempotent: a second run updates the ruleset in place.

Applying the ruleset before step 3 risks requiring a context that never reports, which leaves every PR pending — and the ruleset has no bypass.

## Adopting the tests-sync gate

`tests-sync.yml` fails a PR when a source file it changes is below the coverage thresholds of the app's `.tests-sync/plan.json` (default lines 80,
branches 70; set `threshold` in the plan to change them), or when the committed coverage stamp no longer matches the code. Files the PR does not touch are
reported as `info:` lines and never fail it. The tool is audit-manager's zero-dependency `skills/tests-sync`, checked out at `tool-ref`; nothing is
installed in the app unless `measure` is on.

1. In the app, run `/tests-sync` once: it writes the plan from the app's test runners. Commit the plan, then stamp:
   `node <audit-manager>/skills/tests-sync/tools/tests-sync.mjs measure --stamp`.
2. Add a job beside `ci` in the app's `ci.yml`:

   ```yaml
     tests-sync:
       uses: futin/release-kit/.github/workflows/tests-sync.yml@v1
   ```

   The job id **must** be `tests-sync` (the context is then `tests-sync / check`) and must not set `name:` or `if:`: the job ends green on a push by itself.
   Optional inputs: `tool-ref` (the audit-manager ref the tool comes from, default `main`; pin a tag or sha to stop the gate changing under you),
   `measure`, `node-version` (default `22`), `install-command` (measure mode only; same lockfile detection as `ci-node.yml`).
3. Pick a mode:
   - **stamp** (default): CI reads the committed `.tests-sync/snapshot.json` and runs no tests, so it takes seconds. Every PR that touches sources, tests,
     the plan or its `config` files ends with `measure --stamp` as its own last commit, run after taking the base; a `snapshot.json` conflict is resolved by
     re-stamping, never by hand.
   - **`measure: true`**: CI installs the app and runs the plan's suites, gating on fresh numbers. No stamp commit and no stamp conflicts, at the cost of a
     full test run per PR.
4. Open a PR with it, read the context off it (`gh pr checks <n>` shows `tests-sync / check`), then decide whether to require it. `rulesets/main.json` is
   shared by every app and names only the three `ci / …` contexts, so requiring `tests-sync / check` is a per-repo ruleset change, not this kit's.

## Adopting releases

Once an app is gated (above), releases need four things: a caller workflow, a `## What's new` section in the PR template, one baseline tag, and — only if
the app shows them — the reader.

1. Add `.github/workflows/release.yml`:

   ```yaml
   name: release
   on:
     push:
       branches: [main]
     workflow_dispatch:
       inputs:
         sha:
           description: The commit to release up to (a re-run of a missed or failed release)
           required: false
           default: ''
   permissions:
     contents: write
     pull-requests: read
   concurrency:
     group: release
     cancel-in-progress: false
   jobs:
     release:
       uses: futin/release-kit/.github/workflows/release.yml@v1
       with:
         sha: ${{ inputs.sha }}
         kit-ref: v1
   ```

   Both permissions are required: setting `contents` alone drops `pull-requests` to none, and the PR lookup then fails on a private repo. Keep `kit-ref`
   equal to the `@` ref in `uses:`. `cancel-in-progress` stays `false` in an app: GitHub still drops an older *pending* run when a newer one queues, which
   is why a run releases the whole range since the last tag and not just its own commit.
2. Put a `## What's new` section directly above `## Why this shape` in `.github/pull_request_template.md`, with its hint inside an HTML comment:

   ```markdown
   ## What's new

   <!-- 1–3 lines in user terms: what someone using the app can now do. Delete this section for PRs with nothing user-visible. -->
   ```

   The release notes are that section only, up to the next `## ` heading; a missing or empty one means the title alone is the entry.
3. Tag the baseline once, on the `main` commit that contains the release workflow. Until a version tag exists the workflow releases nothing and ends green
   with the warning `no baseline tag — see Baseline`:

   ```bash
   git tag -a v0.1.0 <sha> -m "Baseline — versioning starts here" --cleanup=verbatim
   ```

   ```bash
   git push origin v0.1.0
   ```

   The tag is the source of truth for the version; `package.json` `version` is not read. The baseline's GitHub Release is created by re-running the
   workflow (below).

### What cuts a release

The PR title decides; the version is bumped from the newest `vX.Y.Z` tag reachable from the commit.

| Title | While major = 0 | From 1.0.0 |
|---|---|---|
| `feat` | minor | minor |
| `fix`, `perf` | patch | patch |
| `!` after type or scope, or a `BREAKING CHANGE: ` line in the PR body | minor | major |

Any other type (`docs`, `chore`, `test`, `refactor`, `ci`, `build`) cuts nothing, and a `BREAKING CHANGE:` line on one of them is ignored. A commit on `main`
with no PR is skipped with the warning `no PR for <sha>` and does not block the commits after it.

### Adopting the notes check

`require-notes: true` on the `ci-node.yml` call makes the existing `ci / pr-title` check also fail a PR that cuts a release (`feat`, `fix`, `perf`) when its
`## What's new` section is empty, holds only the template comment, or the PR has no body. Silent types (`docs`, `chore`, …) are never asked for notes. It is
off by default, so a caller that sets nothing sees no change, and it adds no job, so the ruleset's required contexts stay as they are.

The caller's `ci.yml` must trigger on `edited` (the snippet above already does), or a body fix will not re-run the check. To release a PR without notes,
write `None` (any case, optionally followed by a dash and a reason, e.g. `None — internal only`) as the section's content: the check passes and the
release carries no notes paragraph — the `None` is dropped from the tag message and the GitHub Release, never shown to readers.

### Adopting rollup releases

`mode: rollup` on the `release.yml` call swaps one tag per PR for one tag per run: every releasable PR since the last version tag goes into a single release,
bumped by the largest type among them, with one section per scope in the notes. A range holding only `docs`/`chore` PRs (or none) cuts nothing and ends green.
The default, `per-pr`, is unchanged, so a caller that sets nothing sees no difference.

Change the caller's triggers to a `schedule` (for example `cron: '0 2 * * *'`, nightly) plus `workflow_dispatch` for an on-demand release, drop the `push`
trigger, and pass `mode: rollup` in `with:`; the rest of the caller from *Adopting releases* stays as it is, including the `concurrency` block, which keeps a
slow scheduled run and a manual dispatch from tagging at once. `workflow_dispatch` with a `sha` still releases up to that commit.

A scheduled run behaves like a push run, not a dispatch: when a newer release already exists it ends green with `a newer release exists: <tag>` instead of
failing (`onNewer` is `skip`), since the likeliest cause is a dispatch that got there first. Only a `workflow_dispatch` hears the failure.

GitHub switches off scheduled workflows in a public repo after 60 days without repository activity, and the release then silently stops; a dispatch or any
push re-enables it. The run reads the default branch from the repo (falling back to the ref the schedule ran on), so no input is needed for it.

### Re-running

`workflow_dispatch` with a `sha` re-runs the release for that commit and every unreleased commit before it; with no `sha` it uses the branch head. It is
idempotent: a commit that already has its tag and its Release is left alone, and a tag whose Release is missing only gets the Release. This is also how the
baseline gets its GitHub Release. A dispatch whose commit has a later version tag fails with `a newer release exists: <tag>`, because versions are never
assigned out of order; on a push run the same condition ends green, since it can only be a re-run of a superseded run. The `sha` must be a commit on the
default branch: any other commit fails with `target <sha> is not on origin/<default branch>`, with nothing tagged.

### Reading releases from a server

The package's `exports` is the whole surface (esm, cjs and `.d.ts`), so a Node backend depends on a tag and builds one reader for its own checkout:

```bash
pnpm add github:futin/release-kit#v1.2.0
```

```ts
import { createReleasesReader, findRepoRoot } from 'release-kit';

const releases = createReleasesReader({ root: findRepoRoot(process.cwd()) ?? process.cwd() });
const { current, releases: list } = await releases.read(); // { version, ahead } | null, newest first; never rejects
```

`read()` is memoised. Its key is the root, `HEAD`, and the mtimes of `packed-refs` and `refs/tags` under the common git dir, so a commit, a new tag or a
`git pack-refs` re-reads, and a linked worktree sees the main checkout's tags. Only a complete answer is kept (a checkout with no version tags is complete);
concurrent calls under one key share one read. `root` may be a function, read on every call and answering a path or `null` (the empty shape, no git run),
so an env seam such as `() => process.env.MY_RELEASES_ROOT ?? findRepoRoot(process.cwd())` keeps working. `findRepoRoot(from)` is the first ancestor holding
a `.git` entry, directory or file.

Every git read is killed after `timeoutMs` (default `10_000`). An app with its own git runner passes it as `git`, a `GitPort` that answers stdout or `null`
for any failure; that port carries its own bound and also runs the key's `rev-parse`:

```ts
const releases = createReleasesReader({ root, git: myPort }); // or { root, timeoutMs: 5_000 }, or a wrapper around defaultGitPort()
```

There is no HTTP code in the kit; each app mounts `read()` in its own framework:

```ts
@Get('releases') releases() { return reader.read(); } // Nest
if (req.url === '/api/releases') return void reader.read().then((r) => res.end(JSON.stringify(r))); // raw node:http
```

The reader reads the local annotated version tags, so the checkout needs its tags. `dist/esm/releases-json.js <outFile> [repoRoot]` writes the same JSON to
a file for a build step, for an install that has no `.git`. Underneath, `readReleases(root, opts?)` answers once without a memo, and
`readReleasesResult(root, opts?)` answers `{ value, complete }`: `complete` is false when the tag read failed, or when releases exist but no tag is reachable
from `HEAD`.

## Bump PRs

After every push to `main`, the `bump` job in `self.yml` runs `bump-consumers.yml` once the `release` job is done. It reads the newest annotated `vX.Y.Z` tag
of this repo and, for each consumer, opens a PR titled `chore(deps): bump release-kit to vX.Y.Z` from branch `bump/release-kit-vX.Y.Z` that pins
`github:futin/release-kit#vX.Y.Z` in `dependencies` or `devDependencies` and refreshes the consumer's own lockfile. The PR body links each release the bump
covers. The workflow never merges a bump PR itself: with the `auto-merge` input on (the default) it enables GitHub auto-merge, as a squash, on each PR it
opens, so the PR lands once the consumer's CI is green. The consumer's CI stays the gate. Pass `auto-merge: false` to leave every bump PR for a human.

A consumer gets no new PR when it is already on that version, when a PR from that branch is open, or when one was closed, merged or not. A consumer that does
not depend on the package yet ends green with the warning `<consumer> does not depend on release-kit yet`. On every path, an open bump PR for an older version
is closed with a comment naming the newer one. No tag at all ends green with a warning and bumps nothing.

- **Auto-merge:** enabled only on a PR this run opens, never on one a later run finds open. Disabling it on a PR therefore sticks, and is the step
  before retitling or declining. It needs "Allow auto-merge" on in the consumer (`scripts/apply-repo-settings.sh` sets it); where it is off the PR is
  still opened, the job ends green with a warning naming the setting, and that PR waits for a human.
- **Declining a version:** disable auto-merge, then close its PR unmerged. That version is never offered again; the next release opens its own PR as usual.
- **Retitling:** `chore` cuts no release of the app. When the bump changes something the app's users see, disable auto-merge and retitle it `fix(deps): …` or `feat(deps): …` and
  add a `## What's new` section before merging.
- **After merge:** the lockfile changed, so refresh the app's dev-stack `node_modules` the way its README says.
- **Consumers:** `futin/claude-agents-dashboard`, `futin/backlog-manager`, `futin/guide-manager`, `futin/ui-kit` and `futin/audit-manager`, listed in the
  `bump` job of `self.yml`. Adding one also means adding its repo to `BUMP_TOKEN`'s repository access (below), or its bump job fails.
- **`BUMP_TOKEN`:** a fine-grained PAT stored as a secret of this repo, scoped to the consumer repos only, with Contents, Pull requests and Issues read/write
  (the superseded-PR comment goes through the issue-comments API). It needs no Workflows permission, because a bump touches only `package.json` and the
  lockfile. It is a PAT and not `GITHUB_TOKEN` because a PR opened with `GITHUB_TOKEN` starts no CI. When it is missing, expired or not scoped to a consumer,
  that consumer's job fails with a message naming `BUMP_TOKEN`; renew it and re-run.
- **Recovery:** the workflow is idempotent: a re-run only opens what is missing and force-pushes a bump branch left behind by a cancelled run. A missed or
  failed bump is recovered by "Re-run jobs" on that push's run, or by the next push to `main`. There is no `workflow_dispatch` path.

Another shared package calls the same workflow from its own CI, after its `release` job, with its own `package`, `repository` and `consumers`, `kit-ref: v1`
equal to its `uses:` ref, and `secrets: token: ${{ secrets.BUMP_TOKEN }}`.

## Moving `v1`

Apps pin `@v1`, a lightweight tag that floats: GitHub resolves it each time a caller's run starts, so moving it changes what every `@v1` app runs from its
next run on, with no change in the app. The `vX.Y.Z` tags are cut by the `release` job (`self.yml`) when a `feat|fix|perf` PR merges and never move; do
not tag them by hand.

`v1` moves by itself. After `release` on every push to `main`, the `move-v1` job (`self.yml`) runs `scripts/move-major.sh 1`: it fetches the tags, finds
the newest `v1.x.y` (pre-releases and other majors never count) and, when `v1` names a different commit, re-points it there and force-pushes it. A push
that cut no release finds `v1` already in place and pushes nothing, and a cancelled run is repaired by the next push.

So a merged release reaches every `@v1` app at once. To roll one back, revert the change in a `fix:` PR: its release moves `v1` past the bad one. Moving
`v1` back by hand does not stick, since the next push to `main` moves it forward to the newest tag again.

A breaking change to the inputs or the job names gets `v2.0.0`, which never moves `v1`; apps opt in by changing `@v1` to `@v2`. The first `v2.0.0` also
needs a `move-v2` job (`scripts/move-major.sh 2`) beside `move-v1`.

## Why

- **Contexts are `ci / <job>`.** A reusable workflow's jobs report as `<caller job id> / <called job id>`. Any `name:` on a job replaces the id in that
  string, and the ruleset would wait for a context that never comes.
- **`checks` and `skills` are never conditioned at job level on the event or its action.** A skipped job reports success for the head sha. If
  `checks` were skipped on `edited`, a PR whose checks failed could be turned green by editing its title. `pr-title` is the one exception (skipped on
  `push`, where there is no title). `skills` is skipped in an app that passes no `skills-command`: that is the same on every run of a sha, so it cannot hide a
  red run, and it saves a private repo the whole minute GitHub bills for an empty job.
- **The title never enters a `run:` through `${{ }}`.** It reaches the checker only through the `PR_TITLE` environment variable, so a title like
  `` ci: `id` $(id) `` stays text.
