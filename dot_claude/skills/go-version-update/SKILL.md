---
name: go-version-update
description: Use when bumping the Go version of one or more Go repositories given by argument or context — Go security/patch releases (e.g. "Go 1.27.5 が出た"), minor upgrades (1.26 → 1.27), or "この repo の Go を上げて". Also use when golangci-lint fails after a Go bump with "Go language version used to build golangci-lint is lower than the targeted Go version" or "export data version N is greater than maximum supported version".
---

# Go Version Update

Bump a repository's Go version to the latest patch of a minor the user picks, update everything that is
causally tied to the Go version, verify what can be verified without external services, and commit.
Push and PR wait for an explicit instruction.

Scope is causal: change only what breaks or goes stale *because the Go version changed*. A CI or deploy
failure that the Go version cannot explain is reported, not fixed in this branch (see "Triage CI failures").

## Step 1: Resolve the target repositories

Repositories come from the arguments or the conversation (paths, names under the current directory, or the
current repository). If none can be resolved, ask. For each repository:

```bash
cd <repo>
git fetch origin --prune
git rev-parse --abbrev-ref origin/HEAD   # default branch
git log --oneline -5 origin/<default> -- go.mod                      # bump already merged?
gh pr list --state open --search 'go in:title' --json number,title,url  # bump already in flight (Renovate, teammate)?
```

If the default branch already has the target, report "no change". If an open PR already does the bump,
report it and ask before doing anything else.

## Step 2: Find the latest patch per minor

```bash
curl -s 'https://go.dev/dl/?mode=json&include=all' \
  | jq -r '[.[] | select(.stable) | .version] | map(capture("go(?<minor>[0-9]+\\.[0-9]+)\\.(?<patch>[0-9]+)")) | group_by(.minor) | map(max_by(.patch|tonumber)) | sort_by(.minor | split(".") | map(tonumber)) | reverse | .[:3][] | "\(.minor).\(.patch)"'
```

Fetch this every run. Never reuse a version number from memory or an earlier session.

## Step 3: Scan the current Go version pins

Run from the default branch (`git show origin/HEAD:<file>` or a fresh worktree), not a stale local checkout.

```bash
grep -nE '^(go|toolchain) ' go.mod $(git ls-files '*/go.mod' 'go.work')
git grep -nE 'golang:[0-9]|FROM .*golang|go-version:|GO_VERSION|GOTOOLCHAIN|golang/go@' -- ':!vendor'
git grep -nE 'golangci-lint' -- '.github' 'aqua*.yaml' 'Makefile' '*.mk' 'go.mod' '.tool-versions' '.mise.toml'
ls .go-version .tool-versions .mise.toml mise.toml 2>/dev/null
```

## Step 4: Ask the target minor per repository

Minors differ between repositories, so ask one question per repository (AskUserQuestion, batched up to 4).
Show the current `go` directive. Options: the current minor (patch-only bump), and each newer minor. The
target is always the **latest patch of the chosen minor** — 1.26.5 → "1.27" means `go 1.27.5`, never
`1.27.0`. If the repo is already on the latest patch of the chosen minor, report "no change" and skip it.

## Step 5: Create a worktree from the latest default branch

```bash
git worktree add .worktrees/<branch> -b <branch> origin/<default>
cd .worktrees/<branch>
git branch --unset-upstream   # it would otherwise track origin/<default>
```

Branch name: follow the repo's convention; otherwise `go-<target>` (e.g. `go-1.27.5`).

## Step 6: Apply

**go.mod** — `go mod edit -go=<target>`, then `go mod tidy`.
- `toolchain` line present: set it to `go<target>` or drop it if it equals the `go` line. Do not add one.
- Go 1.27+ `go mod tidy` may merge `require` blocks. That is cosmetic; keep it.
- Every `go.mod` in the repo (multi-module, `go.work`) gets the same target.

**Go builder images** (`FROM golang:...`). Official images set `GOTOOLCHAIN=local`, so a builder older than
go.mod fails to build. Match the repo's existing tag granularity:
- `golang:1.26` / `golang:1.26-alpine` → change the minor only (the tag already tracks the latest patch).
- `golang:1.27.0` → `golang:<target>`.
- Digest-pinned (`golang:1.27-alpine@sha256:...`) → replace the digest with the tag's current one and
  confirm the image's Go matches the target:
  ```bash
  docker buildx imagetools inspect golang:1.27-alpine --format '{{json .Manifest.Digest}}'
  docker buildx imagetools inspect golang:1.27-alpine --format '{{json (index .Image "linux/amd64").Config.Env}}'   # GOLANG_VERSION
  ```

**Literal Go versions elsewhere** — `setup-go` `go-version:` literals, `.go-version`, `.tool-versions`,
mise, aqua `golang/go`. `go-version-file: go.mod` needs no change. Builds without setup-go, such as ko on
the runner's preinstalled Go, switch to go.mod's version through `GOTOOLCHAIN=auto` and need no change.

**golangci-lint** — see the next section. It is the most common thing a Go bump breaks, including patch-only bumps.

**Minor bumps only** — check the GODEBUG defaults that change across **every minor crossed** (1.25 → 1.27
means both 1.26 and 1.27). Include settings backported into the patch range. Use https://go.dev/doc/godebug
and each minor's release notes, then check the code paths they touch. Do not add `godebug` lines to keep old
defaults unless the user asks.

## golangci-lint

It breaks in two different ways depending on how it is installed:

| Install method | Failure | Cause |
|---|---|---|
| Prebuilt binary (aqua, golangci-lint-action `version:`, brew) | `the Go language version (go1.26) used to build golangci-lint is lower than the targeted Go version (1.27.5)` | binary built with an older Go minor |
| `go install ...golangci-lint@vX` / go.mod `tool` | `export data version 5 is greater than maximum supported version 4` (typecheck) | bundled x/tools too old for the new toolchain — can happen on a **patch-only** bump |

Choose the version like this:
1. **Baseline.** Run the current version on the old code with the toolchain CI resolves for the old go.mod
   (`GOTOOLCHAIN=go<old> golangci-lint run ...`). With a newer local Go, the old binary fails even on the old code.
2. **Candidates.** Download prebuilt release binaries from GitHub releases into `$TMPDIR` and check how each
   was built with `go version <binary>`. Keep only those built with Go ≥ the target minor. Do not use
   `go install`, because it rebuilds with your local Go. For aqua repos, set
   `AQUA_POLICY_CONFIG=$PWD/aqua-policy.yaml` (or the repo's policy file) before `aqua i`.
3. **Run, don't infer.** Run each candidate on the bumped code. The build-Go filter is not sufficient: a
   release built with the right minor can still fail with the export data error because of its x/tools.
   Pick the newest candidate that reports **no new issues** against the baseline. A newer release may add
   findings from linter changes (e.g. a new errchkjson check). Those are not part of a Go update.
4. Put the same version in every place it is defined: aqua.yaml, golangci-lint-action `version:`,
   `go install ...@` in workflows/Makefile, go.mod `tool`.
5. If a workaround exists because an earlier release could not handle the Go version, remove it and go back
   to the repository's normal installation. One example is a `go install` step whose NOTE says "return to aqua
   once supported". Do not just bump the workaround. After removing it, make sure the installer step
   (aqua-installer etc.) runs before the lint step.

Other `go install`-ed analyzers that depend on x/tools (staticcheck, etc.) can fail in the same way. Check them the same way.

## Step 7: Verify locally

Run only what needs no external services or extra setup:

```bash
go build ./...
go vet ./...
golangci-lint run          # with the chosen version
```

- **Do not run `go test` locally.** This skill overrides any general "run go test after Go changes" rule.
  Repos need DB/Redis/DynamoDB env and containers, and PR CI runs the tests. Do not start containers to make them pass.
- **`go generate`:** run it only if every `//go:generate` line runs a Go program (`go tool`, `go run`, or a
  binary from go.mod `tool`). If any line needs npm/pnpm, node_modules, or files outside the repo, do not run
  it. CI's code-generation check covers it.
- If anything you ran wrote files outside your intended change, restore them before committing.

## Step 8: Commit and stop

```bash
git add <changed files> && git commit -m "<message>"
```

For the message, copy the style of the repo's recent Go or dependency update commits (`git log --oneline -20`).

Report per repository: worktree path, branch, the changed files, the golangci-lint version you chose and
why, and what was not verified locally. Also report any failure you can already predict that the Go
version does not explain, such as a base image problem. Give the evidence and propose a separate branch;
do not fix it here. **Do not push or open a PR** until the user asks. The user may push
it themselves. If you rebase later, give them `git push --force-with-lease`.

## Triage CI failures (after the user pushes)

- Draft PRs may skip build and deploy jobs. A green draft does not prove that the image builds.
- For each failure, ask: *can a change in the Go version or toolchain explain it?*
  - Yes. For example, a lint version error, a builder image older than go.mod, an x/tools export data error,
    or a GODEBUG behavior change. Fix it in this branch.
  - No. For example, a base image that changed upstream, an expired credential, or a flaky external
    service. Stop. Report the evidence and propose a separate branch. Do not fold it into the Go update.

## Red flags

| Thought | Reality |
|---|---|
| "It's just a patch bump, go.mod is enough" | `go install`-ed golangci-lint breaks on patch bumps (export data version). |
| "It's built with go1.27, so it will work" | Run it. x/tools can still fail with the export data error. |
| "Use the newest golangci-lint" | It may add findings unrelated to Go. Pick the newest one with no new issues. |
| "Bump the version in the workaround step" | Remove the workaround and go back to the normal installation, and keep every definition the same. |
| "`golang:1.27` should become `golang:1.27.5` to be safe" | Keep the repo's tag granularity. |
| "Start a DB container so tests pass locally" | Tests are CI's job here. |
| "Run `go generate` to be thorough" | It can corrupt the tree without the generators' prerequisites. |
| "CI deploy failed, fix it here" | First check whether the Go version can explain it. |
| "Commit done, push and open the PR" | Wait for the instruction. |
