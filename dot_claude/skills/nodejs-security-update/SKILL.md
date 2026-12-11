---
name: nodejs-security-update
description: Use when a Node.js security or patch release is out and one or more repositories should move to the latest patch of the Node.js major they already use — e.g. "Node.js のセキュリティリリースが出た", "この repo の Node を最新パッチに", a nodejs.org vulnerability blog URL, or a directory of repositories to sweep.
---

# Node.js Security Update

Move each repository to the **latest patch of the Node.js major it already uses**. Update every place that
pins that version so they move together, and commit. Never change the major. Push and PR wait for an
explicit instruction.

Scope is causal: change only what pins the Node.js version. A CI or deploy failure that the Node.js version
cannot explain is reported, not fixed in this branch (see "Triage CI failures").

## Step 1: Resolve the target repositories

Targets come from the arguments or the conversation. They can be repository paths, a directory that holds
repositories side by side, or the current repository. A nodejs.org release URL is context only. The target
versions come from Step 2, not from the blog text. If no repository can be resolved, ask.

```bash
cd <repo>
git fetch origin --prune
gh repo view --json defaultBranchRef --jq .defaultBranchRef.name           # <default>, no origin/ prefix
gh pr list --state open --search 'node in:title' --json number,title,url   # update already in flight?
```

If an open PR already does the update, report it and ask before doing anything else in that repository.

## Step 2: Scan the version pins

```bash
node <this skill's directory>/scripts/scan.mjs <repo-or-parent-dir>...
```

The script reads `origin/<default>` through git, not the working tree. Pass `--ref <ref>` to read another ref.
It reports each pin with `kind`, `file`, `line`, `value`, `major`, and `exact`:

- `version-file`: .node-version and .nvmrc at any depth
- `engines.node`, `devEngines.runtime` (with `onFail`), `volta.node`: every package.json
- `docker-image`: `FROM ...node:<tag>`, with `tag` and `digest`
- `docker-arg`: `ARG`/`ENV NODE_VERSION`
- `actions-node-version`: `node-version:` literals in .github. `node-version-file:` follows the files above.
- `aqua`, `tool-versions`, `mise`
- `lambda-image`, `lambda-runtime`: Lambda images and runtimes, which carry the major only
- `os-package`: `nodejs` installed by apt, apk, and similar. The distribution decides the version.

`notes` lists strictness settings (`engine-strict=true`, `engineStrict`, `devEngines.runtime onFail=error`).
When strictness is on, the exact pins must move together, or installs fail in CI or in images.

The scan decides which pins move. If the request names only some files (e.g. "just package.json"), still
move every outdated exact pin, and say in the report that you did.

When a workflow uses `node-version-file: <file>`, check that its setup-node version reads the field that
holds the pin. For example, a package.json that pins only `devEngines.runtime` needs a setup-node release
that reads devEngines.

## Step 3: Find the latest patch per major

For each major found in Step 2:

```bash
curl -fsSL https://nodejs.org/dist/index.json \
  | jq -r --arg m <major> 'map(select(.version | test("^v" + $m + "\\.[0-9]+\\.[0-9]+$")))[0] | "\(.version|ltrimstr("v")) \(.date) security=\(.security)"'
```

Fetch this every run. Never reuse a version number from memory or an earlier session.

If a major is past its end of life, report it and still apply the latest patch. Do not propose a major bump
inside this task. Check end of life with
`curl -fsSL https://raw.githubusercontent.com/nodejs/Release/main/schedule.json | jq -r '."v<major>".end'`.

## Step 4: Confirm the targets

Show one checklist grouped by repository. Each line shows the pin, its current value, and the target.

- Pre-check the exact pins (`exact: true`) that are older than the latest patch of their major.
- These need no change. List them under "変更なし" with the reason:
  - ranges (`22.x`, `^22.14.0`, `>=20`)
  - major-only tags (`node:24`, `node:24-bullseye`)
  - `lambda-image`, `lambda-runtime`, and `os-package`
  - pins already on the latest patch
- If a repository has no pre-checked pins, report "no change" for it and skip it.

Wait for the user's confirmation.

## Step 5: Create a worktree from the latest default branch

```bash
git check-ignore -q .worktrees/ || echo '.worktrees/' >> "$(git rev-parse --git-common-dir)/info/exclude"
git worktree add .worktrees/<branch> -b <branch> origin/<default>
cd .worktrees/<branch>
git branch --unset-upstream   # it would otherwise track origin/<default>
```

Branch name: follow the repo's convention; otherwise `node-<target>` (e.g. `node-24.24.0`).

## Step 6: Apply

Every checked pin in the repository moves to the same target in one commit.

- `version-file`: replace the content. Keep the existing `v` prefix if it has one.
- package.json fields: edit only the version string so the formatting stays as it is.
- `docker-image`: keep the tag's granularity and suffix. `node:24.22.3` becomes `node:24.24.0`, and
  `node:24.22.3-alpine` becomes `node:24.24.0-alpine`. For a digest-pinned image, replace the digest with the
  new tag's digest and confirm the image's Node.js version:
  ```bash
  docker buildx imagetools inspect node:<new-tag> --format '{{json .Manifest.Digest}}'
  docker buildx imagetools inspect node:<new-tag> --format '{{json (index .Image "linux/amd64").Config.Env}}'   # NODE_VERSION
  ```
  For an exact tag without a digest, confirm the tag exists with `docker buildx imagetools inspect node:<new-tag>`.
- `actions-node-version`, `docker-arg`, `aqua`, `tool-versions`, `mise`: replace the literal.

Lockfiles do not record the Node.js version. Do not run install or regenerate lockfiles for this change.

## Step 7: Verify locally

Re-run the scan on the worktree. Every checked pin must now show the target, and nothing else may have
changed:

```bash
node <this skill's directory>/scripts/scan.mjs --ref HEAD .   # after committing, or use git diff before
git diff --stat origin/<default>
```

Do not run tests, builds, or installs locally. PR CI runs them, and a local install would use whatever
Node.js is on the machine.

## Step 8: Commit and stop

```bash
git add <changed files> && git commit -m "<message>"
```

For the message, copy the style of the repo's recent Node.js or dependency update commits
(`git log --oneline -20`). Put the release URL in the body if the user gave one.

Report per repository: the worktree path, the branch, each pin's old → new value, the pins left unchanged
and why, and any end-of-life major. **Do not push or open a PR** until the user asks. The user may push it
themselves. Even when the request says "get CI to pass", CI can only be checked after the push. Say in the
report that CI is not verified yet.

## Triage CI failures (after the user pushes)

- Draft PRs may skip build and deploy jobs. A green draft does not prove that the image builds.
- For each failure, ask: *can the Node.js version change explain it?*
  - Yes. For example, an engines or devEngines mismatch, a missing image tag, or a behavior change listed
    in the release notes. Fix it in this branch.
  - No. For example, a base image that changed upstream, an expired credential, or a flaky service. Stop.
    Report the evidence and propose a separate branch. Do not fold it into this update.

## Red flags

| Thought | Reality |
|---|---|
| "The blog post says 24.x.y, use that" | Take the latest patch from dist/index.json. A later patch may exist. |
| "The request said package.json, so only package.json" | The scan decides. Move every outdated exact pin and report it. |
| "package.json engines is the only pin" | Dockerfiles, devEngines, volta, aqua, and mise pin it too. Use the scan. |
| "`node:24` should become `node:24.24.0` to be safe" | Keep the tag's granularity. |
| "This major is EOL, bump it to the next one" | Report it. Major bumps are out of scope. |
| "Run pnpm install to make sure" | The local Node.js is not the target. CI runs the install. |
| "Scan the working tree" | It may be stale or on another branch. The script reads `origin/<default>`. |
| "Commit done, push and open the PR" | Wait for the instruction. |
