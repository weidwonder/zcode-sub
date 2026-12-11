# shellcheck shell=bash
# patch/*.sh 共用函数：五个脚本（backup-zcode-data / build-desktop / install-desktop / rollback-desktop / sync-upstream）
# 在开头 source，不单独执行。

log() { printf '[patch] %s\n' "$*"; }
die() { log "错误：$*"; exit 1; }

# 写权限预检（受限环境给 dwc grant 提示，不绕过）；$1=将写入的目录 $2=用途
ensure_writable() {
  local d="$1"
  if ! mkdir -p "$d" 2>/dev/null || [[ -e "$d" && ! -w "$d" ]]; then
    die "无权限写入：${d}（$2）。若在 dwc 座位内，请在座位外执行：dwc grant $d"
  fi
}

# 从 mise.toml 文本（stdin）读 [tools] 段里某个工具的版本，如 `mise_tool_version node < mise.toml`。
# 只接受 x.y.z 精确版本；读不到或格式不符时输出为空、返回 1，由调用方报错退出。
# 版本的权威来源是上游仓库根 mise.toml 的 [tools]：.nvmrc 只写主版本、package.json engines 是范围，
# 都不足以确定要下载哪个 Node。
mise_tool_version() {
  local tool="$1" version
  version="$(awk -v want="$tool" '
    /^[[:space:]]*\[/ { in_tools = ($0 ~ /^[[:space:]]*\[tools\][[:space:]]*(#.*)?$/); next }
    in_tools {
      line = $0
      sub(/#.*/, "", line)
      if (line !~ /=/) next
      key = line; sub(/=.*/, "", key); gsub(/[[:space:]"]/, "", key)
      if (key != want) next
      val = line; sub(/^[^=]*=/, "", val); gsub(/[[:space:]"'"'"']/, "", val)
      print val; exit
    }')"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  printf '%s\n' "$version"
}
