# patch/*.sh 共用函数（由 sync-upstream.sh、build-desktop.sh source，不单独执行）。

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
