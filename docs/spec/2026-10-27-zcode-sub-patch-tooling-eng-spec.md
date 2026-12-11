---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-11'
authority_refs:
  - 'patch/*.sh 五个可执行脚本的 CLI 接口（参数、--dry-run、退出码约定）'
  - 'patch/*.sh 环境变量开关（ZCODE_REAL_HOME / ZCODE_TOOLCHAIN_ROOT / ZCODE_BACKUP_ROOT / ZCODE_ROOT）及默认值推导（推导值展开的家在 patch/README.md「环境变量」节）'
  - 'patch/verify-migration-checksums.mjs 的 CLI 与退出码约定（0=全匹配含 SKIP-DYN；1=DIFF/EXTRA/取数错误）'
  - 'patch/backup-zcode-data.sh 的备份范围与 manifest 格式（zcode-backups/<ts>/manifest.json）'
  - 'patch/series 格式（单行 branch <远端>/<分支>，提交运行时按 merge-base 算出）与 local/patched-<短SHA> 分支命名约定'
  - '补丁提交来源（fork 分支 weidwonder/ZCode@feat/local-task-api）与首次替换的源码准备（展开的家在 patch/README.md 流程一）'
  - 'docs/report/zcode-patched-build-compat.md 的降级兼容性结论（安全，附证据）'
---

# zcode-sub_技术 Spec — ZCode 补丁版工具链（构建 / 安装替换 / 数据保全 / 跟随上游）

> 单仓库的详细技术规范。遵循 `spec写作纪律.md`：零上下文可动手、RFC2119、无占位符。
> 本文按 RFC 2119 解释 MUST / MUST NOT / SHOULD / MAY。
> 调查结论（构建身份、强更门、降级兼容、凭据保留）的完整证据在 `docs/report/zcode-patched-build-compat.md`，本文只引用结论不重复论证。

## 0. 阅读导引（MUST，前置）

- **一句话目的**：让用户能用开源 ZCode 源码 + 本地补丁构建桌面版，安全地替换/并存于正式版，登录态与任务历史不丢，且上游每次发版都能低成本跟上（上游基线与装机版本以 `engineering-context/dependencies/ZCode.md` 的「上游快照状态」行为准）。
- **端到端场景**：
  1. 用户首次替换（源码目录须已含补丁提交，取法见 `patch/README.md` 流程一）：`patch/backup-zcode-data.sh`（保全数据）→ `patch/build-desktop.sh <ZCode 源码目录>`（构建补丁版）→ `patch/install-desktop.sh <产物>`（替换/并存）→ 打开 ZCode 验证登录态与历史任务。
  2. 上游发新版：先在 fork 上把稳定分支 `feat/local-task-api` rebase 到新上游（旧 tip 打 tag 留档），再 `patch/sync-upstream.sh <ZCode 源码目录>`（fetch → 重建补丁分支 → cherry-pick 稳定分支上的补丁提交 → 冲突即停并打印文件清单 → typecheck/lint → 补丁改动过的测试）→ 通过后重跑 build/install。
  3. 补丁版有问题要回退：`patch/rollback-desktop.sh`（从 `zcode-backups/apps/` 恢复上一份正式版 .app）；数据层回滚按 `patch/README.md` 的手动步骤用备份目录恢复。
  4. 构建期身份选错（连了测试后端）：`build-desktop.sh` 无条件以 `ZCODE_ENV=production` 组装构建环境（外部漏设不可能进入构建进程），后端环境不存在错配路径，杜绝测试后端包冒充正式包。
- **核心流程图**：
  ```mermaid
  flowchart TD
    A[backup-zcode-data.sh] --> B[build-desktop.sh]
    B --> B1{--identity}
    B1|preview 默认| B2[ZCODE_PREVIEW_IDENTITY=1<br/>ZCode Preview.app 并存]
    B1|production| B3[原地替换 /Applications/ZCode.app]
    B2 --> C[install-desktop.sh]
    B3 --> C
    C --> D[运行验证]
    D -->|有问题| E[rollback-desktop.sh]
    E --> D2[恢复正式版]
    U[上游 sync 新版] --> R[fork 稳定分支：旧 tip 打 tag patches/旧上游版本，rebase 到新上游并推回]
    R --> F[sync-upstream.sh]
    F -->|冲突| F1[停止+打印冲突文件]
    F -->|通过| B
  ```
- **决策表**：
  | 输入 / 状态 | 条件 | 走向 / 处置 | 结果 |
  |---|---|---|---|
  | build `--identity preview`（默认） | `ZCODE_ENV=production` + `ZCODE_PREVIEW_IDENTITY=1` | 产物 `ZCode Preview.app`，与正式版并存 | 强更门/自动更新天然跳过；登录态共享 |
  | build `--identity production` | `ZCODE_ENV=production` | 产物 `ZCode.app`，原地替换 | 强更门暴露：服务端下发的 minimalVersion 高于补丁版版本号时启动被拦 |
  | install 时 ZCode 在运行 | `pgrep` 命中 | 打印进程并退出码 3，不杀进程 | 用户手动退出后重跑 |
  | sync 时 cherry-pick 冲突 | `git cherry-pick` 非零 | 停止，打印 `git diff --diff-filter=U` 文件清单 | 现场（分支+冲突标记）保留给人工处置 |
  | 本座位/无权限环境跑脚本 | 任意写操作 EACCES | 明确报错并提示 `dwc grant <目录>` | 不绕过权限 |

## 1. 范围

- 本仓库（zcode-sub）做什么：`patch/` 下五个可执行 bash 脚本（外加被五个脚本 source 的共用库 `patch/lib.sh`：`log` / `die` / `ensure_writable` / `mise_tool_version`，不单独执行）+ `patch/series` + `patch/verify-migration-checksums.mjs` + `patch/README.md` + 调查报告 `docs/report/zcode-patched-build-compat.md`。
- **不做什么**：
  - 不修改 ZCode 源码仓库的任何文件（含 `/Users/weidwonder/projects/ZCode` 主工作树与其 worktree）——补丁本身由另一子任务开发。
  - 不做数据自动回滚（覆盖用户 `~/.zcode` 是高风险动作，README 提供手动步骤，脚本不代做）。
  - 不做 Windows / Linux 构建（产物只面向 mac arm64；bundle.mjs 本身支持其它目标，本工具链不暴露）。
  - 不做签名与公证（开源构建链路 `identity: null`；install 脚本仅提供可选 ad-hoc 重签）。
  - 不改全局 Node/pnpm（Node 以解压目录方式放工具链根目录，版本取上游 `mise.toml` 的 [tools]——`ZCODE_TOOLCHAIN_ROOT`，默认值见 patch/README.md「环境变量」）。
- 依赖的上游 / 被依赖的下游：
  - 上游 ZCode 源码（github.com/zai-org/ZCode，本地 `/Users/weidwonder/projects/ZCode` 只读），Node / pnpm 版本以上游 `mise.toml` 的 [tools] 为准（脚本运行时读取），打包入口 `pnpm bundle:desktop`（根 `package.json` scripts），身份解析 `packages/desktop/scripts/desktop-product-identity.mjs#resolveDesktopProductFlavor`，mac 签名默认关（`packages/desktop/electron-builder.config.js` 的 `identity: shouldEnableMacSigning ? … : null`）。依赖声明见 `engineering-context/dependencies/ZCode.md`。
  - 补丁提交：ZCode fork `weidwonder/ZCode` 的稳定分支 `feat/local-task-api`（`patch/series` 只写 `branch fork/feat/local-task-api`；分支状态以 `engineering-context/dependencies/ZCode.md` 的上游快照行为准）；该分支只放干净提交、保持线性。开发分支 `feat/local-bot-webhook` 含 v1 引入与 revert 对冲对、`chore(local-dw):` 提交，MUST NOT 指给 series。
  - 下游：本工具链产出的 `.app` 交给用户在真机安装；本座位不执行安装。
- **既有系统清单**：

| 既有模块 / 机制 | 从哪知道它的 | 本次可能怎么碰到 | 卡片补了吗 |
|---|---|---|---|
| ZCode 桌面构建身份（production/preview 双轴） | `packages/desktop/scripts/desktop-product-identity.mjs#resolveDesktopProductFlavor` | build-desktop.sh 设环境变量选身份 | 本次新补 `dependencies/ZCode/构建身份与打包.md`（上游事实卡，落依赖目录） |
| 强制升级门 maybeBlockStartupForForceUpdate | `packages/desktop/src/main/forceUpdateGuard.ts#maybeBlockStartupForForceUpdate`（调用条件在 `packages/desktop/src/main/index.ts` 的强更段） | production 产物受其约束，报告评估 | 本次新补 `dependencies/ZCode/更新与强制升级.md`（同上） |
| SQLite 迁移账本（schema_migration / tasks_schema_migration / project-storage schema_migration） | `packages/shared/src/sqlite-migrations/runner.ts#migrateExclusive` | 备份脚本在线备份这些库；报告结论 | 本次新补 `dependencies/ZCode/数据目录与迁移.md`（同上） |
| 凭据加密（钥匙串保存的随机主密钥，`enc:v2`；旧 `enc:v1` 读到即迁移） | `packages/shared/src/credential-security/systemCredentialCipher.ts#createSystemCredentialCipher` | 报告论证登录态保留；backup 带上 `credential-source` / `credential-secret` | 本次新补 `dependencies/ZCode/凭据与登录态.md`（同上） |

（「pnpm workspace 构建链」与「~/.zcode 数据布局」两个视角已并入上表「构建身份与打包」「数据目录与迁移」两行的同名域卡。）

### 1.1 功能需求（MUST 编号）

| 编号 | 需求 |
|---|---|
| FR-001 | `patch/backup-zcode-data.sh <备份目录>`：对 `~/.zcode` 下所有 SQLite 库用 `sqlite3 <db> ".backup <dst>"` 在线备份（含 WAL 状态），复制其余配置/数据文件（范围见 §4.1），生成 `manifest.json`（路径、字节数、sha256）与 `sha256sums.txt`；不修改源数据；可重复执行（目标已存在则中止并提示）；ZCode 数据目录不存在时报错退出 1 并提示「HOME 被重定向的环境请设 `ZCODE_REAL_HOME=<真实家目录>`（或直接设 `ZCODE_ROOT`）」（`--dry-run` 同样拦截）；支持 `--dry-run` 与 `--minimal`。 |
| FR-002 | `patch/build-desktop.sh <ZCode源码目录>`：从源码根 `mise.toml` 的 [tools] 读 Node 与 pnpm 精确版本（读不到退出 1），确保该 Node（下载解压到 `<工具链根>/node-v<版本>`——工具链根 = `ZCODE_TOOLCHAIN_ROOT`，默认值见 patch/README.md「环境变量」；已存在直接用；不改全局）与该 pnpm 可用（缺失或版本不符时自动安装到 `<工具链根>/pnpm-<版本>`，`--prefix` 隔离不动全局，失败才报错）；`pnpm install`（幂等）；以 `ZCODE_ENV=production`、`ZCODE_AUTO_UPDATE=0`、按 `--identity preview|production`（默认 preview）设定身份变量；缓存默认重定向到工具链根（pnpm store / npm cache / node-gyp / XDG / electron 与 electron-builder cache，用户已显式设置的不覆盖）；xcode-select 指向残缺 Xcode 而 CommandLineTools（判 `clang` 可执行且 `SDKs/MacOSX.sdk` 存在——CLT 不带 xcodebuild，不能以它为判定）可用时自动改用 CLT 的 `DEVELOPER_DIR`/`SDKROOT` 并告警；执行 `pnpm bundle:desktop`（mac arm64），bundle 整体失败但本次已产出 .app/.zip（受限沙箱 hdiutil 必败致 DMG 阶段失败）时打印产物并视为成功；`--no-dmg` 显式走 zip 通路（复刻 prepare→build→electron-builder --mac zip + 体积审计，跳过 bundle.mjs 的 DMG 与收尾机械校验）。结束时打印产物路径（.app unpacked 目录与 .dmg/.zip）。支持 `--dry-run`（只打印将执行的命令不执行）、`--skip-install`、`--no-dmg`。 |
| FR-003 | `patch/install-desktop.sh <产物 .app 或 .dmg>`：从产物 Info.plist 读 CFBundleIdentifier/CFBundleName 决定安装目标（`dev.zcode.app` → `/Applications/ZCode.app`；`dev.zcode.app.preview` → `/Applications/ZCode Preview.app`）；检测目标 app 是否在运行（pgrep，检测手段不可用时警告并要求 `--yes` 确认）；把现有 app `mv` 到 `<家目录>/projects/zcode-backups/apps/<Name>-<版本>-<时间戳>.app`（备份根 `ZCODE_BACKUP_ROOT` 可改）；`ditto` 拷入新包；`xattr -dr com.apple.quarantine`；默认 ad-hoc 重签（`--no-sign` 跳过）。支持 `--dry-run`。 |
| FR-004 | `patch/rollback-desktop.sh`：列出 `<家目录>/projects/zcode-backups/apps/`（备份根 `ZCODE_BACKUP_ROOT` 可改）的可回滚快照；无参数恢复最近一份（或 `--from <快照路径>` 指定）；同样检测运行、mv 当前包到备份区（带 `rolledback-from-` 前缀）、mv 快照回 `/Applications`。支持 `--dry-run`。 |
| FR-005 | `patch/sync-upstream.sh <ZCode源码目录>`：读 `patch/series` 唯一的 `branch <远端>/<分支>` 行（其他非注释行报错退出 1）；远端 `origin` 或补丁远端不存在时报错并给出 `git remote add` 命令；`git fetch origin` 与 `git fetch <补丁远端>`；从 `origin/main` 创建 `local/patched-<短SHA>` 分支（已存在则中止）；要 pick 的提交 = `git rev-list --reverse --no-merges $(git merge-base origin/main <ref>)..<ref>`（范围内有合并提交时告警跳过；为空时告警，仅建分支）；冲突即停（打印冲突文件清单，保留现场，退出码 4）；全部通过后跑 `pnpm typecheck`、`pnpm lint`，再把 `git diff --name-only --diff-filter=d origin/main..HEAD` 中的 `*.test.ts` / `*.test.tsx` 交给 `pnpm vitest run`（没有时告警跳过；任一失败退出 5）；Node 版本取 `origin/main:mise.toml` 的 [tools] node（读不到退出 1，工具链目录有该版本时 PATH 前置）；结尾打印下一步（build-desktop.sh）。git 命令一律带 `-c safe.directory='*'`。支持 `--dry-run`（不 fetch；打印新分支名、算出的提交清单、将跑的校验命令与选中的测试文件；本地没有补丁分支引用时报错提示先 fetch）。 |
| FR-006 | `patch/README.md`：首次替换、上游更新、回滚三条流程的完整命令序列；两份身份方案的取舍依据（指向调查报告）；已知风险（强更门、TCC 重授权、降级数据损耗、备份位置）。 |
| FR-008 | `patch/verify-migration-checksums.mjs <ZCode源码目录> [--zcode-root=...]`：只以会话库、任务索引、项目存储三个迁移清单文件为锚点，按结构扫描迁移对象（带 `id` 字符串字面量，或在数组里以 `...` 展开的常量对象），对 `sql` / `checksumInput` / `previousIds` 受限求值（字符串、模板串、数组、本文件或 import 进来的常量）后按 runner 规则复算 checksum——带 sql 用 `sha256(sql.trim())`，带 checksumInput 用 `sha256(JSON.stringify(checksumInput))`；求不出的条目记 SKIP-DYN；与用户库账本逐条比对，任一 DIFF 或账本含源码清单外条目（EXTRA）即非零退出——上游更新后替换安装前的降级门检。 |
| FR-007 | 调查报告 `docs/report/zcode-patched-build-compat.md`：覆盖任务书四大问（降级风险/登录凭据/强制升级门/推荐方案与回滚），结论全部附 `文件:行` 或实测输出作为证据；含「以 2026-10-27 库状态为准」的时效声明。 |

## 2. 数据模型 / 数据结构

备份产物结构（`patch/backup-zcode-data.sh` 的输出契约）：

```
<备份目录>/                          # 默认 <家目录>/projects/zcode-backups/<YYYYMMDD-HHMMSS>/（ZCODE_BACKUP_ROOT 可改）
  manifest.json                      # 元数据（见下）
  sha256sums.txt                     # 每行 "<sha256>  <相对路径>"，shasum -a 256 -c 可校验
  zcode/cli/db/db.sqlite             # sqlite3 .backup 产物（不含 -wal/-shm）
  zcode/v2/tasks-index.sqlite
  zcode/v2/<其余文件按原相对路径>      # 复制（见 §4.1 范围表）
  zcode/skills/... zcode/cli/agents/...
```

`manifest.json` 字段：

```json
{
  "createdAt": "<ISO8601>",
  "sourceRoot": "<家目录>/.zcode",
  "zcodeAppVersion": "x.y.z",
  "files": [
    {"path": "cli/db/db.sqlite", "bytes": 984227840, "sha256": "…",  // bytes 为示意值，实际随使用增长
     "method": "sqlite-backup", "sourceMtime": "2026-10-27T20:24:00+08:00"}
  ],
  "skipped": [
    {"path": "v2/cache/", "reason": "runtime-cache"},
    {"path": "workspace/", "reason": "large-regenerable"}
  ]
}
```

- `zcodeAppVersion` 取 `/Applications/ZCode.app/Contents/Info.plist` 的 CFBundleShortVersionString（读不到写 `null`，不失败——备份不应因 app 元数据不可读而中止）。
- 每个文件 MUST 记录 `method`：`sqlite-backup` / `copy`，恢复时按 method 区分（sqlite-backup 产物是自包含快照）。

## 3. 接口契约（脚本 CLI）

| 接口 | 入参 | 出参 / 退出码 | 调用方 |
|---|---|---|---|
| backup-zcode-data.sh | `[<备份目录>]` `--minimal` `--dry-run` | 退出码 0=成功；1=环境错误；2=目标已存在。stdout 打印备份目录与文件数 | 用户 / 派发者 |
| build-desktop.sh | `<ZCode源码目录>` `--identity preview\|production` `--skip-install` `--no-dmg` `--dry-run` | 0=成功并打印产物路径；1=失败（依赖缺失、构建失败）；dry-run 只打印命令 | 用户 |
| install-desktop.sh | `<产物路径 .app/.dmg>` `--no-sign` `--yes` `--dry-run` | 0=安装完成；1=错误；3=目标 app 运行中（不杀，提示退出后重试） | 用户 |
| rollback-desktop.sh | `[--from <快照>]` `--yes` `--dry-run` `--list` | 0=回滚完成；1=错误；3=运行中；`--list` 只列快照 | 用户 |
| sync-upstream.sh | `<ZCode源码目录>` `--dry-run` | 0=同步+校验通过；1=环境错误（series 解析错、缺远端、读不到 mise.toml 版本、git 取数失败）；4=cherry-pick 冲突（现场保留）；5=typecheck/lint 失败或补丁测试失败 | 派发者 |
| verify-migration-checksums.mjs | `<ZCode源码目录>` `--zcode-root=<目录>` | 0=可精确验证项全匹配（含 SKIP-DYN 标注）；1=DIFF/EXTRA 任一或取数/提取错误；解析方式：只以三个迁移清单文件为锚点按结构扫描迁移对象并受限求值（规则见脚本头注释） | 用户/派发者（上游更新后替换安装前必跑） |

约定（全部脚本共同）：
- `set -euo pipefail`；shebang `#!/usr/bin/env bash`。
- 每个写操作前打印 `[patch] > <命令>`（与 ZCode bundle.mjs 的日志风格一致）。
- EACCES / Permission denied MUST 原样报错并提示 `dwc grant <目录>`，MUST NOT 尝试 sudo、改权限、建软链。
- `--dry-run` 下 MUST NOT 产生任何写副作用（下载、git 写、mv、cp、codesign 全部跳过）。
- 临时文件一律 `mktemp -d` 系统临时目录，退出时清理（`trap`）。

## 4. 核心逻辑 / 流程

### 4.1 backup-zcode-data.sh 备份范围

| 路径（相对 `~/.zcode`） | 方式 | 理由 |
|---|---|---|
| `cli/db/db.sqlite` | sqlite3 在线备份 | 会话库（约 1 GB 且随使用增长，WAL 活跃，文件复制会拿到撕裂快照） |
| `v2/tasks-index.sqlite` | sqlite3 在线备份 | 任务索引库（WAL 活跃） |
| `v2/*.json`、`v2/credential-source`、`v2/credential-secret`、`v2/certs/`、`v2/agent-config/`、`v2/runtime/`、`v2/gen-ui-state/`、`v2/onboarding-record.json` | 递归复制（存在才复制） | 凭据/设置/bot 配置等全部结构化数据；credential-source / credential-secret 是凭据密钥来源（os 来源的密钥在系统钥匙串，备份带不走，见凭据事实卡） |
| `skills/`、`cli/agents/` | 递归复制 | 用户安装的技能与 agent 定义（skills 65 项，体积小价值高） |
| `cli/plugins/`、`cli/memories/`、`cli/log/` | 递归复制（非 minimal） | 用户插件与记忆；log 体积大但取证需要 |
| `workspace/`、`cli/artifacts/`、`cli/exec/`、`cli/rollout/`、`cli/image-cache/`、`cli/pdf-cache/`、`v2/visualizations/`、`v2/cache/`、`v2/crash/`、`v2/logs/`、`feedback/`、`backup/`、`plugin-workspace/` | 跳过 | 任务工作区与可再生产物、缓存与 ZCode 自身的迁移备份，体积大（数 GB）；全部记入 manifest 的 skipped |
| `cli/db/db.sqlite-wal/-shm` | 跳过 | 在线备份产物自包含，复制 WAL 无意义 |

`--minimal` 选项：只备两个 sqlite + `v2/*.json` + `v2/credential-source` / `v2/credential-secret` + `v2/certs` + `v2/agent-config`（首次快速保全核心，适合装补丁前临时保底）。

### 4.2 build-desktop.sh 流程

1. 校验源码目录存在 `package.json` 且 `pnpm-workspace.yaml` 存在，否则退出 1。
2. Node 工具链：版本取源码根 `mise.toml` 的 [tools] node（`patch/lib.sh#mise_tool_version`，只认 x.y.z；读不到退出 1）；`<工具链根>/node-v<版本>/bin/node` 不存在（工具链根 = `ZCODE_TOOLCHAIN_ROOT`，默认值见 patch/README.md「环境变量」）→ 从 `https://registry.npmmirror.com/-/binary/node/v<版本>/node-v<版本>-darwin-arm64.tar.gz` 下载（官方 `https://nodejs.org/dist/…` 兜底，重试一次）解压；`PATH` 前置该 bin 目录。
3. pnpm：版本取同一 `mise.toml` 的 [tools] pnpm；PATH 中版本恰好相同则直接用（shebang `#!/usr/bin/env node` 会随 PATH 取上一步的 Node）；缺失或版本不符时自动 `npm install --global --prefix <工具链根>/pnpm-<版本> pnpm@<版本>`（`--prefix` 装进工具链目录，不动全局），失败才报错。
4. `pnpm install`（除非 `--skip-install`）。
5. 身份变量（来源：`desktop-product-identity.mjs#resolveDesktopProductFlavor` 的解析规则）：
   - `--identity preview`（默认）：`ZCODE_ENV=production ZCODE_PREVIEW_IDENTITY=1`
   - `--identity production`：`ZCODE_ENV=production ZCODE_PREVIEW_IDENTITY=0`（显式置 0 与不设等价——源码 isPreviewIdentityRequested 对 `""`/`"0"` 同判 false——并可防外部环境泄漏，与 `ZCODE_AUTO_UPDATE=0` 同理）
6. 常量：`ZCODE_AUTO_UPDATE=0`（`scripts/build-time-config.mjs#resolveBuildTimeConfig`：不设即关，显式置 0 防私有默认值干扰）、`ELECTRON_MIRROR` 未设时置 npmmirror（bundle.mjs 默认即此，显式置出于确定性）。
7. `pnpm bundle:desktop -- --os mac --arch arm64`（bundle.mjs 内部完成 prepare:runtime-assets → build → electron-builder → 产物校验 → 体积审计）。失败兜底：bundle 整体失败但 dist 下本次已产出 .app/.zip（典型为受限沙箱 hdiutil ENXIO 致 DMG 阶段失败）时打印产物并视为成功；`--no-dmg` 时改为 zip 通路——在 `packages/desktop` 目录复刻 prepare:runtime-assets → build → `electron-builder --config electron-builder.config.js --mac zip --arm64` → 对 zip 跑 `scripts/audit-bundle-size.mjs`，跳过 bundle.mjs 的收尾机械校验（打印警告）。
8. 成功后定位并打印：`packages/desktop/dist/mac-arm64/ZCode[ Preview].app`（unpacked，可直接交给 install-desktop.sh）与 dist 下最新 `.dmg`、`.zip`。

### 4.3 install-desktop.sh / rollback-desktop.sh

- 产物形态判定：参数是 `.app` 目录（有 `Contents/Info.plist`）直接用；是 `.dmg` 则 `hdiutil attach -nobrowse -readonly` 挂载后取其中唯一 `.app`，`hdiutil detach`（拷贝用 ditto，跨卷保权限/元数据）。
- 身份→目标：读 `CFBundleIdentifier`：`dev.zcode.app` → `/Applications/ZCode.app`；`dev.zcode.app.preview` → `/Applications/ZCode Preview.app`；其它 → 报错退出 1（不装不明身份的包）。
- 运行检测：`pgrep -f "<目标路径>"`（pgrep 本身不可用时——如座位沙箱——打印警告，要求 `--yes` 显式确认已退出）。
- 脚本设计为**由用户本人在本机终端直接运行**（自动化座位对 `/Applications` 不可写）：开场先打印「执行计划」编号步骤全貌（运行检测→旧包去向→ditto→xattr→codesign），再逐步执行；rollback 同风格。
- 替换：`mv "<目标>" "<备份区>/<Name>-<旧版本>-<YYYYMMDD-HHMMSS>.app"`（同卷 mv 原子）→ `ditto "<新>" "<目标>"` → `xattr -dr com.apple.quarantine "<目标>"` → 默认 `codesign --force --deep --sign - "<目标>"`（`--no-sign` 跳过）。ad-hoc 签名的取舍依据见报告 §5。
- rollback：`--list` 列备份区；恢复时同样检测运行、先把当前包 mv 到备份区（文件名前缀 `rolledback-from-`，保留现场供再回退），再把指定快照 mv 回 `/Applications`。

### 4.4 sync-upstream.sh 流程

1. 读 `patch/series` 的 `branch <远端>/<分支>`（缺失、多行或其他非注释行 → 退出 1）；校验远端 `origin` 与补丁远端存在（缺 → 退出 1 并给出 `git remote add` 命令）。
2. 在源码目录 `git -c safe.directory='*' fetch origin` 与 `fetch <补丁远端>`（dry-run 跳过；dry-run 下本地无该引用 → 退出 1 提示先 fetch）。
3. `local/patched-$(git rev-parse --short origin/main)` 已存在 → 报错退出 1（提示手工清理，不自动删分支）。
4. Node 版本：`git show origin/main:mise.toml` 的 [tools] node（读不到退出 1）；工具链根下有该版本时 PATH 前置，否则提示后用当前 PATH 的 node。
5. 补丁提交：`BASE=$(git merge-base origin/main <ref>)`，picks = `git rev-list --reverse --no-merges BASE..<ref>`；`BASE..<ref>` 内合并提交数 > 0 时告警（合并提交里的冲突解决不会带过来）；picks 为空时告警并继续建分支。
6. `git switch -c <分支> origin/main` → 逐个 `git cherry-pick <sha>`；任一失败 → `git status --short` + `git diff --name-only --diff-filter=U` 打印冲突清单，提示改在 fork 稳定分支上 rebase 解决，退出 4，**不做任何 reset/revert/清理**。
7. 校验：`pnpm typecheck`、`pnpm lint`；再取 `git diff --name-only --diff-filter=d origin/main..HEAD` 中匹配 `\.test\.tsx?$` 的文件跑 `pnpm vitest run <文件…>`（没有则告警跳过）；任一失败退出 5。dry-run 用 `BASE..<ref>` 的同一规则预报测试文件。
8. 打印下一步指引（build-desktop.sh）。

## 5. 错误处理 / 降级 / 失败模型

| 失败分类 | 恢复行为 | 操作员干预点 |
|---|---|---|
| 下载 Node 失败（npmmirror 与官方都失败） | 报错退出 1，打印两个 URL 供手动下载放置 | 手动下载解压到工具链根（`ZCODE_TOOLCHAIN_ROOT`，默认值见 patch/README.md「环境变量」）后重跑 |
| `pnpm install`/构建失败 | 原样透传 bundle.mjs 的错误输出退出 1 | 用户在源码目录自查；脚本不重试（bundle.mjs 自带 electron-builder 3 次重试） |
| install 时目标运行中 | 退出 3，不杀进程 | 用户退出 ZCode 后重跑 |
| install 中途失败（mv 后 ditto 前） | 报错并提示：旧包已在备份区，重跑 rollback-desktop.sh 恢复 | rollback |
| sqlite3 不可用 | backup 退出 1 并提示安装 sqlite3（macOS 自带，异常环境才缺） | — |
| cherry-pick 冲突 | 退出 4，保留现场 | 首选：`git cherry-pick --abort` 并删掉本轮 `local/patched-*` 分支，回 fork 稳定分支 rebase 到新上游、解决冲突后推回，再重跑 sync；临时应急才在现场 `git cherry-pick --continue` |
| `patch/series` 解析错（缺 branch 行、多行 branch、`!` 行或其他无法识别的行） | 退出 1，打印出错行 | 改 series 为唯一一行 `branch <远端>/<分支>` |
| 源码仓库缺 `origin` 或补丁远端 | 退出 1，打印 `git remote add` 命令 | 按提示加远端后重跑 |
| 读不到上游 `mise.toml` 的 `[tools]` node/pnpm 精确版本（x.y.z） | build/sync 退出 1 | 上游换了版本声明位置时改 `patch/lib.sh#mise_tool_version` |
| 补丁测试失败或未被上游 vitest 配置选中（No test files found） | sync 退出 5，分支保留现场 | 修测试；未选中时在 fork 稳定分支把测试登记进上游测试清单（`scripts/engineering-test-files.json` 等）后重跑 |
| 备份目标目录已存在 | 退出 2（防覆盖旧备份） | 换目录或删旧目录 |

## 6. 安全 / 鉴权 / 配置 / 不变量

- **不碰凭据**：备份脚本复制 `credentials.json` 时只读复制+哈希，MUST NOT 在任何日志/输出中打印文件内容。
- **不改权限**：EACCES 一律上抛（见 §3 约定）。
- **安全不变量**：
  - Invariant 1: backup 脚本对源数据只读（sqlite3 `-readonly` + `.backup`；`cp -p`），任何写 `~/.zcode` 的路径都是 bug。
    - 强制机制：只允许白名单命令形态（见 §4.1 表）；不接受把源目录当目标的参数。
    - 违反时：视为脚本 bug，评审门拦截。
  - Invariant 2: install/rollback MUST NOT 删除任何 `.app`（只 mv 到备份区）。
    - 强制机制：脚本内无 `rm` 对 .app 的调用；备份区写满时报错而非删除旧备份。
  - Invariant 3: `--dry-run` 下零写副作用。
    - 强制机制：dry-run 分支提前 return，写操作全部在其后。
- **配置 Cheat Sheet**：

| 字段 | 类型 | REQUIRED | 默认 | 说明 |
|---|---|---|---|---|
| `--identity`（build） | preview\|production | 否 | preview | 产物身份；取舍见报告 §6 |
| `--minimal`（backup） | flag | 否 | 关 | 只备 sqlite+顶层 json |
| `--no-sign`（install） | flag | 否 | 关（默认签） | 跳过 ad-hoc 重签 |
| `--yes`（install/rollback） | flag | 否 | 关 | 跳过运行检测失败时的交互确认 |
| `--from`（rollback） | 路径 | 否 | 最新快照 | 指定恢复源 |
| `--skip-install`（build） | flag | 否 | 关 | 跳过 pnpm install |
| `--no-dmg`（build） | flag | 否 | 关 | zip 通路：跳过 DMG 与 bundle.mjs 收尾机械校验（受限沙箱 hdiutil 必败时用） |
| 环境变量开关 | 环境变量 `ZCODE_REAL_HOME` / `ZCODE_TOOLCHAIN_ROOT` / `ZCODE_BACKUP_ROOT` / `ZCODE_ROOT` | 否 | 见 `patch/README.md`「环境变量」节 | 家目录与各目录根可配；各变量含义、默认值推导与适用脚本以该节为准（本表不展开——事实的家在对外操作文档，别处只放指针）。注意备份目标根 `ZCODE_BACKUP_ROOT` 与 backup 的源数据根 `ZCODE_ROOT` 是两个不同开关 |

## 7. 可观测性

- 每步操作打印 `[patch] > <命令>`；关键产物打印绝对路径。
- backup 结束打印汇总：文件数、总字节、跳过清单条数、耗时。
- 无后台任务、无指标埋点需求（一次性运维脚本）。

## 8. 兼容性 / 迁移

### 8.1 兼容取舍决策（用户拍板，MUST）

首版交付口径（2026-10-27）：全部产出是 zcode-sub 仓新增文件（脚本+文档），ZCode 源码零改动，不改变任何 ZCode 既有可观察行为；工具链**使用**层面改变用户机器状态的动作（替换 /Applications、写备份目录）均由用户手动逐条执行，且可经 rollback 恢复。

2026-10-28 开源去个人化改造补充的兼容取舍：

| 对象 | 旧 | 新 | 结论 | 迁移 |
|---|---|---|---|---|
| `patch/*.sh` 默认路径（`REAL_HOME` / `TOOLCHAIN_ROOT`） | 写死作者家目录 `/Users/weidwonder`；工具链在 `<家>/projects/.toolchains` | `REAL_HOME=${ZCODE_REAL_HOME:-$HOME}`；`TOOLCHAIN_ROOT=${ZCODE_TOOLCHAIN_ROOT:-<家目录>/.cache/zcode-sub/toolchains}`（`<家目录>` = `ZCODE_REAL_HOME`，未设时为 `$HOME`） | 不兼容（用户 2026-10-28 拍板） | HOME 被重定向的环境设 `ZCODE_REAL_HOME=<真实家目录>`；想复用旧工具链设 `ZCODE_TOOLCHAIN_ROOT=<家目录>/projects/.toolchains`，否则可删旧目录（下次构建会重新下载约 40 MB） |

2026-12-11 跟随上游 v4.2.0 的兼容取舍（拍板人 weidwonder，2026-12-11）：

| 对象 | 旧 | 新 | 结论 | 迁移 |
|---|---|---|---|---|
| `patch/series` 格式 | 逐行列补丁提交 SHA；`! <命令>` 行声明 cherry-pick 后的自定义校验 | 只写一行 `branch <远端>/<分支>`；提交由 sync 运行时按 `merge-base..ref` 算出；补丁测试从补丁改动的 `*.test.ts(x)` 自动挑选 | 不兼容，同意（weidwonder，2026-12-11） | 源码仓库加补丁远端 `git remote add fork https://github.com/weidwonder/ZCode`；补丁提交改在 fork 稳定分支 `feat/local-task-api` 维护 |
| series 中的 `!` 行与无法识别的行 | `!` 行执行为校验命令；其他行当 SHA | 一律报错退出 1 | 不兼容，同意（weidwonder，2026-12-11） | 删除 `!` 行与 SHA 行，只留 `branch` 行 |
| sync-upstream.sh 退出码 5 | typecheck/lint 或 `!` 自定义校验失败 | typecheck/lint 或**自动挑选的补丁测试**失败（含补丁测试未被上游 vitest 配置选中） | 不兼容，同意（weidwonder，2026-12-11） | 调用方按退出码 5 的新含义处置；补丁测试登记进上游测试清单 |
| 工具链版本来源 | 脚本写死 Node / pnpm 版本 | 读源码根（sync 读 `origin/main`）`mise.toml` 的 `[tools]`；缺文件或版本不是 x.y.z 时 build/sync 退出 1 | 不兼容，同意（weidwonder，2026-12-11） | 上游声明位置变化时改 `patch/lib.sh#mise_tool_version` |

### 8.2 替换清单（Replacement Ledger，MUST）

首版无被取代物（全新增）。2026-10-28 补登：

| 被取代物 | 类型 | 取代者 | 引用数 | 处置 | 核销 |
|---|---|---|---|---|---|
| 三个脚本（backup/install/rollback）写死的 `REAL_HOME`、两个脚本（build/sync）写死的 `TOOLCHAIN_ROOT` | 配置项 | `ZCODE_REAL_HOME` / `ZCODE_TOOLCHAIN_ROOT` 推导（§8.1） | 0（`patch/`、`scripts/`） | 删除 | ✅ |

2026-12-11 补登：

| 被取代物 | 类型 | 取代者 | 引用数 | 处置 | 核销 |
|---|---|---|---|---|---|
| `patch/series` 的 SHA 行与 `! <命令>` 行（sync-upstream.sh 的 custom_checks） | 文件格式 / 脚本逻辑 | 单行 `branch <远端>/<分支>` + 运行时提交计算与补丁测试自动挑选（§8.1） | 0（`patch/`、`scripts/`） | 删除 | ✅ |
| build-desktop.sh / sync-upstream.sh 写死的 `NODE_VERSION` / `PNPM_VERSION` | 配置项 | `patch/lib.sh#mise_tool_version` 读上游 `mise.toml` | 0（`patch/`） | 删除 | ✅ |
| verify-migration-checksums.mjs 的固定常量名 / 迁移 id 清单与 SKIP-SCOPE 豁免 | 脚本逻辑 | 按结构扫描三个迁移清单并受限求值（FR-008） | 0（`patch/`） | 删除 | ✅ |


### 8.3 数据迁移 / 灰度

不适用（无数据迁移；数据保全由 FR-001 备份承担）。

## 11. 完成定义（Definition of Done）

| 编号 | 验收项 | 满足 |
|---|---|---|
| AC-001 | §0 阅读导引齐全 | — |
| AC-002 | 五个脚本 `bash -n` 全部通过；本座位可用工具下 shellcheck（若可用）无 error 级发现 | FR-001~005 |
| AC-003 | 每个脚本 `--dry-run` 实跑：只打印计划、无写副作用（可用前后目录 mtime/清单对比验证） | FR-001~005 |
| AC-004 | backup 对临时构造的模拟 `~/.zcode`（含 sqlite 带 WAL、多类文件）实跑成功：manifest/sha256 齐全、`shasum -c` 通过、源目录 mtime 不变、可重复执行时正确拒绝 | FR-001 |
| AC-005 | build/sync 的 dry-run 输出包含正确的环境变量组合（preview 与 production 两态各自打印正确的变量集） | FR-002, FR-005 |
| AC-006 | install/rollback 的 dry-run 对模拟 .app（含 Info.plist）打印正确的目标路径与 mv/ditto/codesign 计划 | FR-003, FR-004 |
| AC-007 | 调查报告覆盖任务书四大问且结论有出处；推荐方案与脚本默认值一致 | FR-007 |
| AC-008 | `patch/README.md` 三条流程可直接照抄执行 | FR-006 |
| AC-009 | 权限受限环境实测：EACCES 路径的报错包含 `dwc grant` 提示 | FR-001~005 |
| AC-010 | verify-migration-checksums.mjs 对当前上游源码与用户库实跑：exit 0，无 DIFF、无 EXTRA，SKIP-DYN 条目只限 SQL 由函数调用或 `.map` / `JSON.stringify` 拼出的迁移，且逐条在报告（§1.3 或 §0「迁移机制」行）有论证 | FR-008 |

**覆盖自查**：FR-001→AC-002/003/004；FR-002→AC-002/003/005；FR-003→AC-002/003/006；FR-004→AC-002/003/006；FR-005→AC-002/003/005；FR-006→AC-008；FR-007→AC-007；FR-008→AC-010；（流程性）AC-001/009→—。

## 12. 待澄清点

无（任务书已把脚本行为、目录、边界全部定死；身份方案的选择属派发者拍板项，已通过报告给出两案对比与默认值依据，不需要新的业务澄清）。

## 13. 过稿记录（MUST）

- 2026-10-27｜拍板人显式跳过本次｜任务书原文：「用户本人已明确声明本次跳过 spec 过稿门，spec 写完直接实现」。
- 2026-12-11｜通过｜weidwonder 经问答确认 §8.1 四条不兼容改动（series 改为分支声明、`!` 行与无法识别行报错、退出码 5 新含义、工具链版本读 `mise.toml`），并要求「以后升级不要写死版本/提交号」；FR-005 随之改写。FR-008 / AC-010 的改写（迁移门检改为结构化解析、SKIP-DYN 论证出处扩到报告 §0）属实现层验收口径，不属业务可判定部分，未单独送审。
