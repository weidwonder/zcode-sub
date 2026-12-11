// patch/sync-upstream.sh：补丁提交计算（merge-base..补丁分支）、测试文件挑选、Node 版本读取。
// 在仓库 .tmp/ 下起临时 git 仓库模拟上游 + fork 补丁分支；pnpm 用桩脚本记录调用。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tmpRoot = join(repoRoot, ".tmp", "test-patch-sync-" + process.pid);
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "safe.directory=*", "-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv, encoding: "utf8" }).trim();
function commit(dir, files, message) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

let seq = 0;
// 上游（main）→ fork 从旧上游拉出补丁分支 → 上游再前进一个提交 → 源码仓库 origin=上游、fork=fork
function scenario({ patchFiles, mise = '[tools]\nnode = "24.14.0"\npnpm = "10.33.2"\n', addForkRemote = true, fetchFork = true, series = "# 测试\nbranch fork/feat/local-task-api\n", mergeSide = false, failGitOn = null }) {
  const root = join(tmpRoot, "s" + ++seq);
  const upstream = join(root, "upstream"), fork = join(root, "fork"), srcDir = join(root, "src"), patchDir = join(root, "patch");
  mkdirSync(upstream, { recursive: true });
  git(upstream, "init", "-q");
  commit(upstream, { "package.json": '{"version":"9.9.0"}\n', "mise.toml": mise, "app.ts": "export const a = 1;\n" }, "upstream base");
  git(root, "clone", "-q", upstream, fork);
  git(fork, "switch", "-q", "-c", "feat/local-task-api");
  const picks = patchFiles.map((files, i) => commit(fork, files, "patch " + (i + 1)));
  if (mergeSide) {
    git(fork, "switch", "-q", "-c", "side");
    picks.push(commit(fork, { "side.ts": "export const s = 1;\n" }, "side work"));
    git(fork, "switch", "-q", "feat/local-task-api");
    git(fork, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  }
  const upstreamTip = commit(upstream, { "other.ts": "export const o = 1;\n" }, "upstream next");
  git(root, "clone", "-q", upstream, srcDir);
  if (addForkRemote) git(srcDir, "remote", "add", "fork", fork);
  if (addForkRemote && fetchFork) git(srcDir, "fetch", "-q", "fork");
  mkdirSync(patchDir);
  for (const f of ["sync-upstream.sh", "lib.sh"]) copyFileSync(join(repoRoot, "patch", f), join(patchDir, f));
  writeFileSync(join(patchDir, "series"), series);
  const binDir = join(root, "bin"), pnpmLog = join(root, "pnpm.log");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "pnpm"), '#!/usr/bin/env bash\necho "$*" >> "' + pnpmLog + '"\n');
  chmodSync(join(binDir, "pnpm"), 0o755);
  if (failGitOn) {
    // git 桩：参数里出现 failGitOn 时失败，其余转给真 git（模拟 rev-list / diff 取数失败）
    const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(binDir, "git"), '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = "' + failGitOn + '" ] && { echo "fatal: simulated" >&2; exit 128; }; done\nexec "' + realGit + '" "$@"\n');
    chmodSync(join(binDir, "git"), 0o755);
  }
  const run = (...extra) =>
    spawnSync("bash", [join(patchDir, "sync-upstream.sh"), srcDir, ...extra], {
      env: { ...gitEnv, PATH: binDir + ":" + process.env.PATH, ZCODE_TOOLCHAIN_ROOT: join(root, "toolchains") },
      encoding: "utf8",
    });
  const pnpmCalls = () => { try { return readFileSync(pnpmLog, "utf8").trim().split("\n"); } catch { return []; } };
  return { srcDir, picks, upstreamTip, run, pnpmCalls };
}

const twoPatches = [
  { "app.ts": "export const a = 2;\n" },
  { "packages/desktop/test/localTaskApi.test.ts": "test\n", "docs/x.md": "doc\n" },
];

test("dry-run 按序列出 merge-base 之后的补丁提交与补丁测试文件，不写仓库", () => {
  const s = scenario({ patchFiles: twoPatches });
  const r = s.run("--dry-run");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const short = s.picks.map((p) => p.slice(0, 7));
  const i1 = r.stdout.indexOf("git cherry-pick " + short[0]);
  const i2 = r.stdout.indexOf("git cherry-pick " + short[1]);
  assert.ok(i1 > 0 && i2 > i1, r.stdout);
  assert.match(r.stdout, /将 cherry-pick 2 个提交/);
  assert.match(r.stdout, /pnpm vitest run packages\/desktop\/test\/localTaskApi\.test\.ts/);
  assert.match(r.stdout, /版本 9\.9\.0/);
  assert.equal(git(s.srcDir, "branch", "--list", "local/patched-*"), "");
  assert.deepEqual(s.pnpmCalls(), []);
});

test("实跑：在 origin/main 上建分支、依次 cherry-pick，并只把补丁改动的测试文件交给 vitest", () => {
  const s = scenario({ patchFiles: twoPatches });
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const branch = "local/patched-" + git(s.srcDir, "rev-parse", "--short", "origin/main");
  assert.equal(git(s.srcDir, "rev-parse", branch + "~2"), s.upstreamTip);
  assert.deepEqual(git(s.srcDir, "log", "--format=%s", "-2", branch).split("\n"), ["patch 2", "patch 1"]);
  assert.deepEqual(s.pnpmCalls(), ["typecheck", "lint", "vitest run packages/desktop/test/localTaskApi.test.ts"]);
});

test("补丁没有改动测试文件时打警告、不调用 vitest", () => {
  const s = scenario({ patchFiles: [{ "app.ts": "export const a = 3;\n" }] });
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /警告：补丁提交没有改动任何 \*\.test\.ts/);
  assert.deepEqual(s.pnpmCalls(), ["typecheck", "lint"]);
});

test("源码仓库缺补丁远端时报错并给出 remote add 命令", () => {
  const s = scenario({ patchFiles: twoPatches, addForkRemote: false });
  const r = s.run("--dry-run");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /没有远端 fork：git -C .* remote add fork/);
});

test("dry-run 不 fetch：本地没有补丁分支引用时提示先 fetch；实跑会自动 fetch", () => {
  const s = scenario({ patchFiles: twoPatches, fetchFork: false });
  const dry = s.run("--dry-run");
  assert.equal(dry.status, 1);
  assert.match(dry.stdout, /本地没有 fork\/feat\/local-task-api；dry-run 不执行 fetch/);
  const real = s.run();
  assert.equal(real.status, 0, real.stdout + real.stderr);
  assert.match(real.stdout, /将 cherry-pick 2 个提交/);
});

for (const [name, series, pattern] of [
  ["多行 branch", "branch fork/feat/local-task-api\nbranch fork/other\n", /只能有一行 branch/],
  ["'!' 自定义校验行", "branch fork/feat/local-task-api\n! pnpm vitest run x.test.ts\n", /无法识别的行：! pnpm vitest run x\.test\.ts/],
  ["提交 SHA 行", "76dc288b\nbranch fork/feat/local-task-api\n", /无法识别的行：76dc288b/],
  ["缺 branch 行", "# 只有注释\n", /缺少 'branch <远端>\/<分支>' 行/],
]) {
  test("patch/series 解析错（" + name + "）退出 1", () => {
    const s = scenario({ patchFiles: twoPatches, series });
    const r = s.run("--dry-run");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, pattern);
  });
}

test("补丁分支含合并提交：告警并跳过合并提交本身，其余提交照常按序 pick", () => {
  const s = scenario({ patchFiles: twoPatches, mergeSide: true });
  const r = s.run("--dry-run");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /有 1 个合并提交，已跳过/);
  assert.match(r.stdout, /将 cherry-pick 3 个提交/);
  for (const p of s.picks) assert.ok(r.stdout.includes("git cherry-pick " + p.slice(0, 7)), p + "\n" + r.stdout);
  assert.ok(!/merge side/.test(r.stdout), r.stdout);
});

for (const [failGitOn, pattern] of [
  ["rev-list", /错误：git rev-list .* 失败/],
  ["--diff-filter=d", /错误：git diff .* 失败/],
]) {
  test("git 取数失败（" + failGitOn + "）时退出 1，不被吞掉", () => {
    const s = scenario({ patchFiles: twoPatches, failGitOn });
    const r = s.run("--dry-run");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, pattern);
    assert.doesNotMatch(r.stdout, /dry-run：未执行任何写操作/);
  });
}

test("上游 mise.toml 没有 [tools] node 精确版本时报错退出", () => {
  const s = scenario({ patchFiles: twoPatches, mise: '[tools]\nnode = "24"\n' });
  const r = s.run("--dry-run");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /读不到上游 origin\/main 的 mise\.toml \[tools\] node 精确版本/);
});

test("mise_tool_version 只读 [tools] 段、忽略注释与其他段同名键", () => {
  const out = execFileSync("bash", ["-c", 'source "$1"; mise_tool_version node; echo "rc=$?"', "_", join(repoRoot, "patch", "lib.sh")], {
    input: '[env]\nnode = "1.0.0"\n[tools]  # pinned\nnode = "24.14.0" # exact\n',
    encoding: "utf8",
  });
  assert.equal(out, "24.14.0\nrc=0\n");
});
