#!/usr/bin/env bash
# 跟随 ZCode 上游：fetch → 从 origin/main 建补丁分支 → cherry-pick 补丁分支上的提交 → typecheck/lint → 跑补丁改动过的测试。
# - 补丁来源：本仓 patch/series 的 'branch <远端>/<分支>' 行；要 pick 的提交运行时按
#   git rev-list --reverse --no-merges $(git merge-base origin/main <远端>/<分支>)..<远端>/<分支> 算出
# - Node 版本取上游 origin/main 的 mise.toml [tools] node，读不到即报错退出
# - cherry-pick 冲突即停（退出码 4），只打印冲突文件清单，不做任何 reset/清理；校验失败退出码 5
# - git 一律带 -c safe.directory='*'
set -euo pipefail

SRC=""
DRY_RUN=0
PATCH_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$PATCH_DIR/lib.sh"
SERIES_FILE="$PATCH_DIR/series"
TOOLCHAIN_ROOT="${ZCODE_TOOLCHAIN_ROOT:-${ZCODE_REAL_HOME:-$HOME}/.cache/zcode-sub/toolchains}"
BRANCH_PREFIX="local/patched"

log() { printf '[patch] %s\n' "$*"; }
die() { log "错误：$*"; exit 1; }
g() { git -c safe.directory='*' "$@"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) SRC="$1"; shift ;;
  esac
done
[[ -n "$SRC" ]] || { sed -n '2,7p' "$0"; echo "用法：$0 <ZCode源码目录> [--dry-run]"; exit 1; }
[[ -d "$SRC/.git" || -f "$SRC/.git" ]] || die "$SRC 不是 git 仓库"

# ---- 补丁分支引用（patch/series）----
[[ -f "$SERIES_FILE" ]] || die "缺少 $SERIES_FILE"
PATCH_REF=""
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "${line//[[:space:]]/}" || "$line" =~ ^[[:space:]]*# ]] && continue
  if [[ "$line" =~ ^[[:space:]]*branch[[:space:]]+([^[:space:]]+)[[:space:]]*$ ]]; then
    [[ -z "$PATCH_REF" ]] || die "patch/series 只能有一行 branch，又见到：$line"
    PATCH_REF="${BASH_REMATCH[1]}"
  else
    die "patch/series 无法识别的行：${line}（只支持 'branch <远端>/<分支>'）"
  fi
done < "$SERIES_FILE"
[[ -n "$PATCH_REF" ]] || die "patch/series 缺少 'branch <远端>/<分支>' 行"
[[ "$PATCH_REF" == ?*/?* ]] || die "patch/series 的 branch 须写成 <远端>/<分支>，收到：$PATCH_REF"
PATCH_REMOTE="${PATCH_REF%%/*}"

# ---- 写权限预检（受限环境给 dwc grant 提示，不绕过）----
ensure_writable() { # $1=将写入的目录 $2=用途
  local d="$1"
  if ! mkdir -p "$d" 2>/dev/null || [[ -e "$d" && ! -w "$d" ]]; then
    die "无权限写入：${d}（$2）。若在 dwc 座位内，请在座位外执行：dwc grant $d"
  fi
}
cd "$SRC"
log "源码仓库：$SRC"
log "补丁分支：${PATCH_REF}（来自 ${SERIES_FILE}）"
[[ $DRY_RUN -eq 1 ]] || ensure_writable "$SRC" "git 仓库写入"

g remote get-url origin >/dev/null 2>&1 || die "源码仓库没有远端 origin（应指向上游）：git -C '$SRC' remote add origin https://github.com/zai-org/ZCode"
g remote get-url "$PATCH_REMOTE" >/dev/null 2>&1 \
  || die "源码仓库没有远端 ${PATCH_REMOTE}：git -C '$SRC' remote add $PATCH_REMOTE <补丁 fork 地址>（地址见 patch/series 注释）"

# ---- fetch（上游与补丁远端都取最新：稳定分支每次升级都会 rebase）----
log "> git fetch origin && git fetch $PATCH_REMOTE"
if [[ $DRY_RUN -eq 0 ]]; then
  g fetch origin || die "git fetch origin 失败"
  g fetch "$PATCH_REMOTE" || die "git fetch $PATCH_REMOTE 失败"
fi
g rev-parse --verify --quiet origin/main >/dev/null || die "找不到 origin/main（先 git fetch origin）"
if ! g rev-parse --verify --quiet "refs/remotes/$PATCH_REF" >/dev/null; then
  if [[ $DRY_RUN -eq 1 ]]; then
    die "本地没有 ${PATCH_REF}；dry-run 不执行 fetch，先 git -C '$SRC' fetch $PATCH_REMOTE 再重跑"
  fi
  die "远端 $PATCH_REMOTE 上没有分支 ${PATCH_REF#*/}（核对 patch/series）"
fi

UPSTREAM_SHA="$(g rev-parse --short origin/main)"
UPSTREAM_VER="$(g show origin/main:package.json 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("version","?"))' 2>/dev/null || echo '?')"
BRANCH="$BRANCH_PREFIX-$UPSTREAM_SHA"
log "上游：origin/main ${UPSTREAM_SHA}（版本 ${UPSTREAM_VER}）→ 分支 $BRANCH"
if g show-ref --verify --quiet "refs/heads/$BRANCH"; then
  die "分支已存在：${BRANCH}（如需重建请先手工处理，本脚本不删分支）"
fi

# ---- 工具链（typecheck/lint/vitest 用上游 mise.toml 声明的 Node）----
NODE_VERSION="$(g show origin/main:mise.toml 2>/dev/null | mise_tool_version node)" \
  || die "读不到上游 origin/main 的 mise.toml [tools] node 精确版本（x.y.z）；上游若换了版本声明位置，先改 patch/lib.sh 的 mise_tool_version"
if [[ -x "$TOOLCHAIN_ROOT/node-v$NODE_VERSION/bin/node" ]]; then
  export PATH="$TOOLCHAIN_ROOT/node-v$NODE_VERSION/bin:$PATH"
  log "node: $(node --version)（上游要求 ${NODE_VERSION}）"
else
  log "提示：未找到 Node $NODE_VERSION 工具链（${TOOLCHAIN_ROOT}，build-desktop.sh 会下载）；校验阶段将用当前 PATH 的 node"
fi

# ---- 要 cherry-pick 的提交：补丁分支相对其与上游的合并基 ----
BASE="$(g merge-base origin/main "$PATCH_REF")" || die "origin/main 与 $PATCH_REF 没有共同祖先"
picks=()
while IFS= read -r c; do [[ -n "$c" ]] && picks+=("$c"); done < <(g rev-list --reverse --no-merges "$BASE..$PATCH_REF")
merges="$(g rev-list --merges --count "$BASE..$PATCH_REF")"
if [[ "$merges" -gt 0 ]]; then
  log "警告：$PATCH_REF 在合并基之后有 $merges 个合并提交，已跳过（合并提交里的冲突解决不会带过来）；稳定分支应保持线性"
fi
if [[ ${#picks[@]} -eq 0 ]]; then
  log "警告：$PATCH_REF 相对 origin/main 没有补丁提交；本轮仅建立跟随上游的分支，不 cherry-pick"
fi
log "合并基 $(g rev-parse --short "$BASE")，将 cherry-pick ${#picks[@]} 个提交："
for p in ${picks[@]+"${picks[@]}"}; do
  log "  $(g log -1 --format='%h  %s' "$p")"
done

# 补丁改动过的测试文件（*.test.ts / *.test.tsx，已删除的不算）
select_test_files() { # $1=起点 $2=终点
  g diff --name-only --diff-filter=d "$1" "$2" | grep -E '\.test\.tsx?$' || true
}
announce_tests() { # 打印选中的测试或无测试警告；$@=测试文件
  if [[ $# -eq 0 ]]; then
    log "警告：补丁提交没有改动任何 *.test.ts / *.test.tsx，cherry-pick 后不跑补丁测试"
  else
    log "补丁测试（$# 个）：pnpm vitest run $*"
  fi
}

if [[ $DRY_RUN -eq 1 ]]; then
  tests=()
  while IFS= read -r t; do [[ -n "$t" ]] && tests+=("$t"); done < <(select_test_files "$BASE" "$PATCH_REF")
  log "dry-run 计划："
  log "  git switch -c ${BRANCH} origin/main"
  for p in ${picks[@]+"${picks[@]}"}; do log "  git cherry-pick $(g rev-parse --short "$p")"; done
  log "  pnpm typecheck && pnpm lint"
  announce_tests ${tests[@]+"${tests[@]}"}
  log "dry-run：未执行任何写操作。"
  exit 0
fi

# ---- 建分支 + cherry-pick ----
g switch -c "$BRANCH" origin/main || die "建分支失败：$BRANCH"
for p in ${picks[@]+"${picks[@]}"}; do
  log "> git cherry-pick $(g rev-parse --short "$p")"
  if ! g cherry-pick "$p"; then
    log "cherry-pick 冲突，停止。当前状态："
    g status --short
    g diff --name-only --diff-filter=U | sed 's/^/  冲突: /'
    log "现场已保留（分支 ${BRANCH}）：解决冲突后 git cherry-pick --continue，或 git cherry-pick --abort 放弃本轮。"
    log "更好的做法是在 fork 的 $PATCH_REF 上 rebase 到新上游并解决冲突（patch/README.md 流程二），再重跑本脚本。"
    exit 4
  fi
done

# ---- 校验 ----
log "> pnpm typecheck"
pnpm typecheck || { log "typecheck 失败（分支 $BRANCH 保留现场）"; exit 5; }
log "> pnpm lint"
pnpm lint || { log "lint 失败（分支 $BRANCH 保留现场）"; exit 5; }
tests=()
while IFS= read -r t; do [[ -n "$t" ]] && tests+=("$t"); done < <(select_test_files origin/main HEAD)
announce_tests ${tests[@]+"${tests[@]}"}
if [[ ${#tests[@]} -gt 0 ]]; then
  pnpm vitest run "${tests[@]}" || { log "补丁测试失败（分支 $BRANCH 保留现场）"; exit 5; }
fi

log "同步完成：${BRANCH}（基于 origin/main ${UPSTREAM_SHA}，含 ${#picks[@]} 个补丁提交，校验全过）"
log "下一步：patch/build-desktop.sh '$SRC' 构建，然后 patch/install-desktop.sh 安装。"
