# ZCode 补丁版工具链

用开源 ZCode 源码 + 本地补丁构建桌面版，保留登录态与任务历史，替换或并存于正式版，并在上游发版后低成本跟上。上游基线、fork 稳定分支状态与装机版本只登记在 `../engineering-context/dependencies/ZCode.md` 的「上游快照状态」行，本文不写基线版本。

兼容性结论、身份方案对比与证据：`../docs/report/zcode-patched-build-compat.md`（下称「报告」）。本文只给操作步骤。

## 脚本一览

| 脚本 | 作用 |
|---|---|
| `backup-zcode-data.sh [备份目录] [--minimal] [--dry-run]` | 备份 `~/.zcode`（SQLite 在线备份 + 配置文件），默认到 `<家目录>/projects/zcode-backups/<时间戳>/` |
| `build-desktop.sh <ZCode源码目录> [--identity preview\|production] [--skip-install] [--no-dmg] [--dry-run]` | 构建补丁版（mac arm64），默认 Preview 身份 |
| `install-desktop.sh <产物 .app/.dmg> [--no-sign] [--yes] [--dry-run]` | 安装到 /Applications（身份自动判定目标；旧包移入备份区） |
| `rollback-desktop.sh [--from <快照>] [--list] [--yes] [--dry-run]` | 把 /Applications 里的包回滚到备份区快照 |
| `sync-upstream.sh <ZCode源码目录> [--dry-run]` | fetch 上游与 fork → 建补丁分支 → cherry-pick `series` 所指分支上的补丁提交 → typecheck/lint → 跑补丁改动过的测试 |
| `verify-migration-checksums.mjs <ZCode源码目录> [--zcode-root <目录>]` | 迁移 checksum 门检（源码清单 vs 用户库账本） |
| `series` | 补丁来源：一行 `branch <远端>/<分支>`（不列提交号） |

全部 shell 脚本：`set -euo pipefail`；支持 `--dry-run`；Node / pnpm 版本取上游源码根 `mise.toml` 的 `[tools]`（`lib.sh#mise_tool_version`，读不到即报错退出）；可重复执行；`EACCES` 时提示 `dwc grant <目录>`；`git` 一律 `-c safe.directory='*'`。

## 环境变量

| 变量 | 含义 | 默认值 |
|---|---|---|
| `ZCODE_REAL_HOME` | 真实家目录。HOME 被重定向的环境（沙箱/多账号容器）设它指向真实家目录 | `$HOME` |
| `ZCODE_TOOLCHAIN_ROOT` | Node 工具链与构建缓存根目录（build-desktop.sh / sync-upstream.sh） | `<家目录>/.cache/zcode-sub/toolchains` |
| `ZCODE_ROOT` | ZCode 数据目录（backup-zcode-data.sh 的备份源） | `<家目录>/.zcode` |
| `ZCODE_BACKUP_ROOT` | 备份区根目录（数据备份与旧 .app 快照共用） | `<家目录>/projects/zcode-backups` |

`<家目录>` = `ZCODE_REAL_HOME`（未设则 `$HOME`）；下文示例里的 `<zcode-sub 仓库目录>`、`<ZCode 源码目录>` 按实际位置代入。

## 流程一：首次替换（推荐 Preview 并存）

先准备带补丁的 ZCode 源码（`build-desktop.sh` 只构建传入的目录，不会自己打补丁）：`git clone -b feat/local-task-api https://github.com/weidwonder/ZCode <ZCode 源码目录>`——fork 稳定分支 = 上游某个版本 + 补丁提交（基线版本见快照行）。上游发新版后怎么跟上见流程二。

```bash
cd <zcode-sub 仓库目录>
# 0. 备份数据（约 1 GB 会话库在线备份，几分钟）
patch/backup-zcode-data.sh
# 1. 构建（默认 --identity preview：ZCode Preview.app，与正式版并存，强更门/自动更新天然跳过）
patch/build-desktop.sh <ZCode 源码目录>
# 2. 安装（Preview 产物装到 /Applications/ZCode Preview.app，不动正式版）
patch/install-desktop.sh '<ZCode 源码目录>/packages/desktop/dist/mac-arm64/ZCode Preview.app'
# 3. 打开「ZCode Preview」验证：应免登录（凭据共享）、历史任务在；
#    再跑 zcode-sub setup（首次写开关文件后要重启 ZCode Preview 再跑一次），看到「✓ 本机任务 API 正常」
```

要彻底替代正式版（不只并存）时：把正式版也移到备份区——命令与上面 install 的备份同款
`mv /Applications/ZCode.app <家目录>/projects/zcode-backups/apps/ZCode-<版本>-<时间戳>.app`；
回滚时移回 `/Applications` 即可。两份应用并存期间不需要这一步。

回退：直接打开正式版 ZCode 即可（Preview 可留着或拖进废纸篓，不影响正式版）。

### 变体：production 原地替换（方案 B）

```bash
patch/build-desktop.sh <ZCode 源码目录> --identity production
patch/install-desktop.sh <ZCode 源码目录>/packages/desktop/dist/mac-arm64/ZCode.app
```

替换后正式版旧包在 `zcode-backups/apps/ZCode-<旧版本>-<时间戳>.app`，回退用 `patch/rollback-desktop.sh --list` 挑一份恢复。**选这个方案前读报告 §3/§6**：强更门敞口（服务端下发的 minimalVersion 一旦高于补丁版版本号，启动即被拦）、签名丢失（CUA 的辅助功能/录屏要重新授权；钥匙串访问需重新确认，见下「已知风险」）。

## 流程二：上游更新（上游发了新版本）

补丁提交只在 fork 的稳定分支 `feat/local-task-api` 上维护；`patch/series` 只写 `branch fork/feat/local-task-api`，升级时 zcode-sub 侧不用改。

前提：源码目录的 `origin` 指向上游、`fork` 指向补丁 fork（按流程一从 fork clone 的目录先调整一次）：

```bash
git -C <ZCode 源码目录> remote rename origin fork            # 从 fork clone 的：原 origin 就是 fork
git -C <ZCode 源码目录> remote add origin https://github.com/zai-org/ZCode
```

```bash
# 1. 在 fork 上把稳定分支 rebase 到新上游（冲突在这里解决，一次解决、以后复用）
git -C <ZCode 源码目录> fetch origin && git -C <ZCode 源码目录> fetch fork
# tag 必须打在 rebase 之前的旧 tip 上（此刻 fork/feat/local-task-api 指向的提交）；rebase 之后再打就成了新 tip
git -C <ZCode 源码目录> tag patches/<旧上游版本> fork/feat/local-task-api   # 旧 tip 留档，可回看/回退
git -C <ZCode 源码目录> switch -C feat/local-task-api fork/feat/local-task-api
git -C <ZCode 源码目录> rebase origin/main                   # 冲突：解决后 git rebase --continue
git -C <ZCode 源码目录> push --force-with-lease fork feat/local-task-api
git -C <ZCode 源码目录> push fork patches/<旧上游版本>
#    稳定分支保持线性、只放干净提交（不放合并提交、过程文档、revert 对冲对）。
#    上游的 vitest 只跑登记过的测试：补丁新增的 *.test.ts 要能被 pnpm vitest run <文件> 选中
#    （上游根 vitest.config.ts 的 projects / scripts/engineering-test-files.json），否则第 2 步报 No test files found。

# 2. 同步并校验：fetch → local/patched-<上游短SHA> 分支 → cherry-pick 稳定分支上的补丁提交
#    （git rev-list --reverse --no-merges $(git merge-base origin/main fork/feat/local-task-api)..fork/feat/local-task-api）
#    → pnpm typecheck / lint → pnpm vitest run <补丁改动过的 *.test.ts>
patch/sync-upstream.sh <ZCode 源码目录> --dry-run   # 先看算出的提交与测试文件（dry-run 不 fetch）
patch/sync-upstream.sh <ZCode 源码目录>
#    第 1 步做过 rebase 时这里不会冲突；冲突即停（退出码 4，现场保留）。处置：放弃本轮现场，回第 1 步在稳定分支上解决：
#      git -C <ZCode 源码目录> cherry-pick --abort && git -C <ZCode 源码目录> switch --detach origin/main && git -C <ZCode 源码目录> branch -D local/patched-<上游短SHA>

# 3. 在 local/patched-* 分支上重新构建安装（同流程一；build 脚本对任意 checkout 的目录都可用）
# 4. 门检+备份再替换：
node patch/verify-migration-checksums.mjs <ZCode 源码目录>   # checksum 门检，exit 0 才继续
patch/backup-zcode-data.sh
```

最后更新 `../engineering-context/dependencies/ZCode.md` 的「上游快照状态」行（新上游 SHA/版本、稳定分支 tip、留档 tag），并按依赖声明逐行复核用到的上游接口。门检报 EXTRA（账本出现源码清单外的条目，即用户装过更新的版本）时，替换前读报告 §1.5。

## 流程三：回滚

```bash
patch/rollback-desktop.sh --list                 # 看可回滚快照
patch/rollback-desktop.sh                        # 恢复最近一份
patch/rollback-desktop.sh --from zcode-backups/apps/ZCode-<版本>-<时间戳>.app
```

回滚只动 .app，不动 `~/.zcode` 数据。回滚到**更新**的正式版是向前方向，安全（报告 §5）；回滚到**更旧**的版本前先读下面「已知风险」第 4、9 条：旧版本不认识新版迁移与新版凭据格式（凭据改用钥匙串（`enc:v2`）的版本写过的凭据，更早的版本读不出，需重新登录或用升级前的备份恢复 `v2/credentials.json`；见凭据事实卡）。

### 数据恢复（仅在数据异常时）

```bash
# 备份完整性校验
cd <家目录>/projects/zcode-backups/<时间戳> && shasum -a 256 -c sha256sums.txt
# 退出 ZCode 后，用 zcode/ 下同名文件覆盖 ~/.zcode 对应文件（sqlite-backup 产物是自包含快照）
# 例：cp zcode/v2/tasks-index.sqlite ~/.zcode/v2/tasks-index.sqlite
```

数据恢复是覆盖用户数据的动作，工具链只提供备份与校验，**不自动执行**。

## 已知风险与限制

1. **强更门（仅 production 身份）**：服务端 `/api/v1/client/configs` 下发的 `forceUpdate.minimalVersion` 高于补丁版版本号时，补丁版启动即被拦（弹窗只能升级或退出；断网可绕过但应用不可用）。Preview 身份不受影响（官方代码显式跳过）。（报告 §3）
2. **签名**：开源构建产物未签名（macOS 签名默认关），install 默认 ad-hoc 重签。CUA（computer use）的辅助功能/录屏授权绑定签名，替换后首次使用需重新授权；不用 CUA 则无感。（报告 §2.2）
3. **CUA helper 可能缺**：开源构建在无私有 producer 时不随包携带 computer-use helper（报告 §2.2）——依赖 CUA 的场景先实机验证。
4. **降级数据损耗**：补丁版比用户装过的正式版旧时（降级打开），迁移层容忍未知迁移，但若上游改过已应用迁移的 SQL 会阻断启动——替换前跑 `verify-migration-checksums.mjs` 门检（报告 §1）；补丁版使用期间修改设置会抹掉新版新增的设置键，尽量少动设置。
5. **`.dmg` 安装**：支持（只读挂载提取 .app），优先用 build 输出的 unpacked .app 目录，更快。
6. **本座位不能装**：`/Applications` 写权限受限的环境（dwc 座位）跑 install 会报 EACCES——按提示 `dwc grant /Applications` 后由用户环境执行。
7. **Node 工具链**：首次构建会下载上游 `mise.toml` `[tools]` 指定版本的 Node 到 `<家目录>/.cache/zcode-sub/toolchains/`（约 40 MB，npmmirror 镜像），不改全局 Node；位置可用 `ZCODE_TOOLCHAIN_ROOT` 改（见上「环境变量」）。上游若改了版本声明位置，脚本报错退出，改 `lib.sh#mise_tool_version`。
8. **DMG 产物在受限沙箱环境不可得**：dwc 座位等 sandbox-exec 环境里 `hdiutil` 被拦截（ENXIO），electron-builder 的 DMG 阶段必败——属环境限制非脚本缺陷；zip 与 unpacked .app 不受影响。构建脚本提供 `--no-dmg` 显式走 zip 通路（跳过 DMG 与 bundle.mjs 收尾机械校验）；普通模式下 DMG 失败但 zip/.app 已产出时脚本打警告并算成功。`install-desktop.sh` 直接用 .app 产物，不依赖 DMG。
9. **凭据在系统钥匙串（凭据改用钥匙串（`enc:v2`）的版本起，见 `../engineering-context/dependencies/ZCode/凭据与登录态.md`；源码层结论，未真机复核）**：凭据文件仍是 `~/.zcode/v2/credentials.json`，但新写入值是 `enc:v2:os:` 密文，密钥是 macOS 钥匙串条目「ZCode Credential Encryption」（账户名 = 凭据文件路径的 sha256），首次读取时旧 `enc:v1` 值自动迁移；目录用 `v2/credential-source`（内容 `os`）绑定到钥匙串，钥匙串不可用且目录未绑定时改用同目录 0600 私有文件 `v2/credential-secret`（凭据事实卡）。推论：(a) 钥匙串条目的访问控制跟创建它的应用签名走，官方签名版与 ad-hoc 签名的补丁版交替使用、或补丁版每次重装重签后，打开时可能弹钥匙串确认；(b) 目录已绑定钥匙串而读取失败时，ZCode 桌面版会把 `credentials.json` 备份为 `credentials.json.key-unavailable-<uuid>.bak` 后清空、需要重新登录；(c) `backup-zcode-data.sh` 会带上 `credential-source` / `credential-secret`，但钥匙串里的密钥备份带不走——os 来源的凭据备份只能在同一钥匙串条目仍在时恢复；(d) 回到不认识 `enc:v2` 的旧版本会丢登录（旧版把 `enc:v2` 值当明文用）。弹窗形态、拒绝授权时的实际分支需真机验证。
10. **测试登记**：上游根 `vitest.config.ts` 只跑 `scripts/engineering-test-files.json` 清单与 `zcode-cua` 项目；补丁测试文件没被选中时 `sync-upstream.sh` 的 `pnpm vitest run <文件>` 报 No test files found（退出码 5）——在稳定分支上把测试登记进上游的测试清单。
