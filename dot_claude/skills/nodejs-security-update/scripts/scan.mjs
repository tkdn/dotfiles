#!/usr/bin/env node
/**
 * Node.js のバージョン指定箇所を、リポジトリの git ref から走査して JSON で出力する。
 * 作業ツリーではなく ref を読むので、ローカルのチェックアウトが古くても既定ブランチの最新を見られる。
 *
 * Usage:
 *   node scan.mjs [--ref <ref>] <path>...
 *
 *   <path>  リポジトリ、またはリポジトリを直下に並べたディレクトリ
 *   --ref   読む ref。省略時は origin/<既定ブランチ>(gh repo view で取得)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let refOverride = null;
const targets = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--ref') refOverride = args[++i];
  else targets.push(args[i]);
}
if (targets.length === 0) targets.push(process.cwd());

function run(cmd, cmdArgs, cwd) {
  return execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

function isRepo(dir) {
  // worktree では .git がファイルになる
  return fs.existsSync(path.join(dir, '.git'));
}

function defaultRef(repoDir) {
  try {
    const name = run('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'], repoDir).trim();
    if (name) return `origin/${name}`;
  } catch { /* fall through */ }
  try {
    return run('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], repoDir).trim();
  } catch {
    return null;
  }
}

function majorOf(v) {
  const m = String(v).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

function isExact(v) {
  return /^v?\d+\.\d+\.\d+$/.test(String(v).trim());
}

const SKIP = /(^|\/)(node_modules|vendor|\.git)\//;

function scanRepo(repoDir) {
  const ref = refOverride ?? defaultRef(repoDir);
  const result = { repo: path.basename(path.resolve(repoDir)), dir: path.resolve(repoDir), ref, findings: [], notes: [] };
  if (!ref) {
    result.notes.push('default branch could not be resolved; pass --ref');
    return result;
  }
  let files;
  try {
    files = run('git', ['ls-tree', '-r', '--name-only', ref], repoDir).split('\n').filter(f => f && !SKIP.test(f));
  } catch {
    result.notes.push(`git ls-tree failed for ${ref}`);
    return result;
  }
  const show = f => {
    try { return run('git', ['show', `${ref}:${f}`], repoDir); } catch { return null; }
  };
  const add = (kind, file, line, value, extra = {}) =>
    result.findings.push({ kind, file, line, value, major: majorOf(value), exact: isExact(value), ...extra });

  for (const file of files) {
    const base = path.posix.basename(file);

    if (base === '.node-version' || base === '.nvmrc') {
      const v = show(file)?.trim();
      if (v) add('version-file', file, 1, v);
      continue;
    }

    if (base === 'package.json') {
      const text = show(file);
      let pkg;
      try { pkg = JSON.parse(text); } catch { continue; }
      const lineOf = needle => {
        const i = text.split('\n').findIndex(l => l.includes(needle));
        return i >= 0 ? i + 1 : null;
      };
      if (pkg?.engines?.node) add('engines.node', file, lineOf('"node"'), pkg.engines.node);
      const runtimes = [pkg?.devEngines?.runtime].flat().filter(Boolean);
      for (const r of runtimes) {
        if (r.name === 'node' && r.version) {
          add('devEngines.runtime', file, lineOf(`"${r.version}"`), r.version, { onFail: r.onFail ?? null });
          if (r.onFail === 'error') result.notes.push(`${file}: devEngines.runtime onFail=error`);
        }
      }
      if (pkg?.volta?.node) add('volta.node', file, lineOf(`"${pkg.volta.node}"`), pkg.volta.node);
      if (pkg?.engineStrict === true) result.notes.push(`${file}: engineStrict is true`);
      continue;
    }

    if (base === '.npmrc') {
      if (/^\s*engine-strict\s*=\s*true/m.test(show(file) ?? '')) result.notes.push(`${file}: engine-strict=true`);
      continue;
    }

    if (/^Dockerfile|\.Dockerfile$|^Containerfile/.test(base)) {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        // node:<tag> を含むイメージ(docker.io・public.ecr.aws/docker/library など)
        const from = l.match(/^\s*FROM\s+(?:--platform=\S+\s+)?((?:\S*\/)?node:([^\s@]+)(@sha256:[a-f0-9]+)?)/i);
        if (from) add('docker-image', file, i + 1, from[2].split('-')[0], { image: from[1], tag: from[2], digest: from[3]?.slice(1) ?? null });
        const lambda = l.match(/^\s*FROM\s+\S*lambda\/nodejs:(\S+)/i);
        if (lambda) add('lambda-image', file, i + 1, lambda[1], { image: l.trim().split(/\s+/)[1] });
        const arg = l.match(/^\s*(?:ARG|ENV)\s+NODE_VERSION[=\s]+["']?([^"'\s]+)/);
        if (arg) add('docker-arg', file, i + 1, arg[1]);
        // OS のパッケージで入る Node.js(apt・apk など)。バージョンはディストリビューション任せ
        if (!/^\s*FROM\b/i.test(l) && /(^|[\s=])nodejs(=\S+)?(\s|$|\\)/.test(l)) {
          add('os-package', file, i + 1, l.match(/nodejs(=\S+)?/)[0], { exact: false });
        }
      });
      continue;
    }

    if (/^\.github\//.test(file) && /\.ya?ml$/.test(base)) {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        const m = l.match(/node-version:\s*['"]?([^'"\s#]+)/);
        if (m && !m[1].startsWith('${{')) add('actions-node-version', file, i + 1, m[1]);
        const lambdaRt = l.match(/runtime:\s*['"]?nodejs(\d+)\.x/);
        if (lambdaRt) add('lambda-runtime', file, i + 1, `${lambdaRt[1]}.x`);
      });
      continue;
    }

    if (/^aqua(-.*)?\.ya?ml$/.test(base)) {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        const m = l.match(/nodejs\/node@v?([^\s"']+)/);
        if (m) add('aqua', file, i + 1, m[1]);
      });
      continue;
    }

    if (base === '.tool-versions') {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        const m = l.match(/^\s*nodejs\s+(\S+)/);
        if (m) add('tool-versions', file, i + 1, m[1]);
      });
      continue;
    }

    if (/^\.?mise(\.[^.]+)?\.toml$/.test(base)) {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        const m = l.match(/^\s*node\s*=\s*["']([^"']+)/);
        if (m) add('mise', file, i + 1, m[1]);
      });
      continue;
    }

    if (/^(serverless\.ya?ml|template\.ya?ml|.*\.tf)$/.test(base)) {
      (show(file) ?? '').split('\n').forEach((l, i) => {
        const m = l.match(/runtime\s*[:=]\s*["']?nodejs(\d+)\.x/);
        if (m) add('lambda-runtime', file, i + 1, `${m[1]}.x`);
      });
    }
  }
  return result;
}

const repoDirs = [];
for (const t of targets) {
  const dir = path.resolve(t);
  if (isRepo(dir)) {
    repoDirs.push(dir);
    continue;
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('.') && isRepo(child)) repoDirs.push(child);
  }
}

const repos = repoDirs.map(scanRepo).filter(r => r.findings.length > 0 || r.notes.length > 0);
process.stdout.write(JSON.stringify({ repos }, null, 2) + '\n');
