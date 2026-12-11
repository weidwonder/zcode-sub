# 依赖声明：ZCode

> 每个被本项目调用的上游（SDK / 服务 / 共享库）一份，落 `engineering-context/dependencies/<上游名>.md`。
> 它写"本项目用了上游什么"，是卡片的反向。升级上游时与上游仓库根 `CHANGELOG.md` 的 `不兼容` 条目按**接口名**取交集即得影响面。判据与升级处置顺序见 dw-code-facts 的 `代码事实纪律.md` §10.2。

- 上游与当前版本：github.com/zai-org/ZCode，版本与 SHA 见下方「上游快照状态」行（本地克隆 `/Users/weidwonder/projects/ZCode`）；桥接 CLI 依赖其「本机任务 API」补丁（契约 v2，权威文档为补丁里的 `docs/local-task-api.md`）
- 确认时间：2026-12-11（按上游 v4.2.0 源码逐行复核本表与四张事实卡；本机任务 API 契约由补丁定义，桥接侧最后一次对齐在 2026-10-28：workspace_open_blocked、invalid_model_selection、defaultThoughtLevel 已交付）

**上游快照状态（本仓唯一登记具体 SHA / 版本号 / 服务端状态的地方；其他文档只链到这里）**：origin/main = 82a618d4（v4.2.0，2026-12-11 核对；上一基线 3c5b2276 = 3.16.2）。补丁稳定分支：fork github.com/weidwonder/ZCode 的 `feat/local-task-api`（`patch/series` 指向 `fork/feat/local-task-api`），只放干净提交、线性；本地克隆里的 `fork/feat/local-task-api` 引用 2026-12-11 仍为基于 3c5b2276 的旧 tip 708c29dc（未 fetch，fork 上实际 tip 待派发者核对），v4.2.0 干净分支由补丁移植任务产出（本地分支 `feat/local-task-api-v4.2.0`）。**待更新（本分支合并 main 的前置条件，由派发者在用户批准后执行）**：先把本地 `feat/local-task-api`（04442b1b，3.16.2 期的 6 个补丁提交，即旧稳定分支 tip）打成 tag `patches/3.16.2` 推到 fork，再把 `feat/local-task-api-v4.2.0` 推成 fork 的 `feat/local-task-api`；完成后在本行写新 tip 与 tag。上游 v4.2.0 已自带 `turn.steerQueued` 的 `inputPresentation` schema，旧补丁系列里的 schema 修复提交（fix(shared): accept inputPresentation…）不再需要。补丁开发分支 `feat/local-bot-webhook`（含 v1 webhook ingress 引入 + revert 对冲对与 local-dw 过程文档提交）MUST NOT 指给 series。装机现状（2026-12-11 plutil 实测）：/Applications 为补丁版 ZCode Preview 3.16.2（dev.zcode.app.preview），无 /Applications/ZCode.app；官方 3.16.3（dev.zcode.app，官方签名）此前已由用户移到 zcode-backups/apps/ZCode-3.16.3-official.app。生产 `/api/v1/client/configs` 于 2026-10-27 实测未下发 `forceUpdate` 门槛（v4.2.0 起请求带登录 JWT，按身份下发，未复测；服务端随时可变）。上游 zai-org/ZCode 不接受外部 PR，补丁只在 fork 分支维护。

## 用到的部分

| 接口名 | 调用点（文件:行） | 注意事项 |
|---|---|---|
| `GET /health` | src/api.js:141 | 校验 `api=="zcode-local-task-api"` 且 `version==2`，否则视为不是本 API |
| `POST /api/tasks` | src/api.js:158（cmdRun src/cli.js:522；mode 默认 yolo，D-v2-17） | body `{workspacePath, prompt, title, clientRequestId, mode, modelSelection?}`（mode 默认 yolo；clientRequestId 幂等键，同键去重返回同一 taskId；网络失败同键重试一次；modelSelection=`{providerId, modelId, options?{reasoningLevel}}` strict——多余键/空串 400，`GET /api/models` 的 `preferred` 可原样回传）；title 传本地任务名；工作区族错误（409 workspace_not_open/workspace_open_timeout/workspace_open_blocked、400 workspace_path_invalid）与 400 invalid_model_selection 由 api.js `workspaceApiError` 统一映射（exit 3 / exit 1 / zcode_model_invalid exit 1）——所有 op 端点一致 |
| `GET /api/models` | src/api.js:205（cmdModels、validateModelSelection——D-v2-21 默认档位补全在此） | `?workspacePath=`（必带，缺参 400 bad_request——cmdModels 因此要求 --cwd，缺失或非绝对路径本地报用法错误 exit 1，不发请求）；返回 `{providers:[{providerId, displayName, models:[{modelId, displayName, thoughtLevels(缺失→[]), isDefault, defaultThoughtLevel?}]}], preferred?}`preferred 形状即 modelSelection；defaultThoughtLevel 已交付（=最高档，无档位模型不给），B 按「max 优先→defaultThoughtLevel→末档」消费并在 models 文本表展示；B 以此做本地预校验（zcode_model_invalid exit 1 列可选值）；409 workspace_open_timeout → exit 3 |
| `POST /api/tasks/:id/model` | src/api.js:224（cmdModel） | body `{modelSelection(必填 strict 400), workspacePath?, clientRequestId?}` → `200 {ok:true}`；运行中允许换模型（GUI 仅 Highspeed 锁、Host 不可见——agent 拒绝时 503）；clientRequestId 幂等独立 model 命名空间（与 send/create 隔离） |
| `POST /api/tasks/:id/messages` | src/api.js:257（cmdSend src/cli.js:633 含 --interrupt、cmdResume src/cli.js:721） | delivery auto/queue/steer + 可选 `clientRequestId`（1..200、每任务命名空间 10 分钟去重、命中回首次应答含 commandId 原值、空串 400）；auto 不带 requestedDelivery——运行中去向由会话 follow-up mode 裁决（GUI 默认 queue：`packages/ui/src/v4/composer/followupModeSettings.ts#resolveAppFollowupMode`，设置 zcodeInteractionBehavior≠guide 即 queue）、queue→`"queue"`、steer→`"guide"`（与 GUI 同一条 v4 sendText 链路：`packages/shared/src/zcode-protocol-v4/command.ts#sendText` 的 requestedDelivery；上游 `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts#sendPrompt` 不带 requestedDelivery，由补丁 feat(services) 提交扩展）；**空闲任务收到 steer 按实际去向应答 sent、无 steer 事件**；应答 `steered` 仅为**受理**，注入结果以事件流为准（见 events 行）；B 的 `--interrupt` 是本地组合原语（stop→轮询 GET 回 idle→新一轮发送），不经本端点特殊参数 |
| `POST /api/tasks/:id/stop` | src/api.js:281（cmdStop src/cli.js:732；cmdSend --interrupt 第一步 :647） | 202 即受理 |
| `GET /api/tasks/:id` | src/api.js:299（cmdResult src/cli.js:801、cmdResume 前置检查、cmdRun 并发计数刷新、cmdSend --interrupt 轮询 idle） | status 五值；lastAssistantText 为最后完整助手回复 |
| `GET /api/tasks/:id/events?after=&waitMs=` | src/api.js:314（cmdWait src/cli.js:832，事件批与信箱 reply 按时间先后合并输出） | 长轮询 ≤30s；seq 是不透明递增游标（释放后从高水位续编、新缓冲从时间纪元起编），after 超出当前缓冲回 `{resync:true}`，客户端 GET 任务后游标归 0 继续跟随；事件字段终值 `text`/`error`/`summary`/`turnId`/`commandId`（枚举清单在 spec §3）；steer 注入结果三事件为 CLI 投影——`input.steered{commandId}`←`turn_steer_queued`（`packages/shared/src/zcode-task-types-core.ts#ZCodeTurnSteerQueued`，commandId=202 应答 commandId=事件 inputId，对账键，也可能来自 GUI 侧引导；上游桌面端协议 schema 已接受 CLI 事件的 `inputPresentation`——`packages/shared/src/zcode-protocol/index.ts#zcodeTurnSteerQueuedEventPayloadSchema`，事件正常到达；B 仍不依赖它判成功）、`steer.injected`/`steer.fellBack{error}`←`turn_steer_status` drained/discarded/rejected（同文件 `#ZCodeTurnSteerStatus`） |
| `local-task-api.json` 开关文件 | src/cli.js#cmdSetup（`switchFile` 路径；读/写 `{enabled,port,token}`，0600） | ZCode 只读该文件；桥接 setup 是写入方之一（契约第 1 条） |
| `mcp.servers` stdio 配置（type/command/args/env/enabled） | src/cli.js#mcpConfigSnippet（command 取 src/cli.js#stableNodePath：Cellar→opt） | 用户层配置文件 `~/.zcode/cli/config.json`；schema `apps/zcode-cli/packages/adapters/src/config/schema.ts`（stdio 分支：command 必填、args/env 可选、enabled 可选）；需 `features.mcp` 开启（`apps/zcode-cli/packages/adapters/src/mcp/config-loader.ts` 读 `merged.features?.mcp`）；env 只传 `ZCODE_SUB_HOME` |
| MCP `reply_to_parent(task, message)`（本仓提供，ZCode 拉起） | src/mcp.js（信箱写入 src/mailbox.js#appendReplyLine、登记校验 src/tasks.js#getTask） | ZCode 以真实用户身份拉起 stdio server，直写状态目录信箱 |
| `pnpm bundle:desktop`（上游根 package.json script → `packages/desktop/scripts/bundle.mjs#main`） | patch/build-desktop.sh「打包」段（`run_in_src pnpm bundle:desktop`） | 内部串行 prepare→build→electron-builder→macOS 更新清单补写→产物机械校验→体积审计，勿拆步调用（`--no-dmg` 通路例外，见构建事实卡） |
| `mise.toml` `[tools]` node / pnpm（上游工具链版本钉死） | patch/lib.sh#mise_tool_version（build-desktop.sh「工具链版本」段读源码根 mise.toml；sync-upstream.sh「工具链」段读 `origin/main:mise.toml`） | 唯一版本来源：`.nvmrc` 只写主版本、package.json `engines` 是范围；只认 x.y.z，读不到报错退出 |
| `ZCODE_ENV` / `ZCODE_PREVIEW_IDENTITY` / `ZCODE_AUTO_UPDATE`（上游构建期环境变量协议） | patch/build-desktop.sh「构建环境」段（`BUILD_ENV` 数组） | `ZCODE_ENV` 缺省按 test 后端处理，连生产必须显式 `=production`；`ZCODE_AUTO_UPDATE=0` 只关自动更新、关不掉强更门 |
| 迁移账本表 `schema_migration`（会话库）/ `tasks_schema_migration` 与项目存储 `schema_migration`（tasks-index 库）；三个迁移清单文件 | patch/verify-migration-checksums.mjs#LISTS（清单文件锚点）、#readLedger | 只读查询；checksum 规则按条目属性：带 sql → `sha256(sql.trim())`，带 checksumInput → `sha256(JSON.stringify(checksumInput))`（`packages/shared/src/sqlite-migrations/runner.ts#checksum`）；脚本按结构扫描清单并受限求值，上游移动清单文件或改清单结构时报错退出 |
| 数据布局 `getAppConfigDir()`（`<dataBaseDir>/.zcode/v2`）与 `cli/db/db.sqlite` | patch/backup-zcode-data.sh「备份范围」段（`SQLITE_DBS`）；src/cli.js#cmdSetup（开关文件路径 `switchFile`） | dataBaseDir 优先级：设置里的自定义数据目录（`setDataBaseDir`）> `ZCODE_DATA_BASE_DIR` > HOME；凭据/设置/bot 配置在 `v2/`、会话库在 `cli/db/`；与 flavor 无关（Preview 与 production 共享）；桥接 CLI 只认 `ZCODE_DATA_BASE_DIR`/HOME，用户在 GUI 改过数据目录时需同样设置该环境变量 |
| `credentials.json` 与密钥来源文件 `credential-source` / `credential-secret`（`enc:v2` 密文，密钥在 macOS 钥匙串或同目录私有文件） | patch/backup-zcode-data.sh「备份范围」段（`CREDENTIAL_KEY_FILES`、`COPY_GLOBS` 的 `v2/*.json`） | 备份只读复制+哈希，MUST NOT 在日志打印内容；os 来源的密钥在钥匙串，备份带不走；钥匙串访问控制随应用签名（凭据事实卡） |
| fork 稳定分支 `feat/local-task-api`（经 `fork` 远端引用 `fork/feat/local-task-api`） | patch/series（`branch` 行）；patch/sync-upstream.sh「补丁分支引用」段（读取）、「要 cherry-pick 的提交」段（merge-base + rev-list）、`collect_tests` 函数与「校验」段（补丁测试选取与 `pnpm vitest run`） | 分支须线性、只含干净提交；合并提交被跳过并告警；补丁测试须能被上游 vitest 配置选中（上游根 vitest.config.ts 只跑登记清单） |
| `local/patched-<上游短SHA>` 分支命名（本仓约定，作用于上游仓） | patch/sync-upstream.sh 的 `BRANCH_PREFIX` 与 `BRANCH` 赋值（fetch 段之后） | 已存在即中止，不自动删 |

## 业务域地图

| 业务域 | 一句话 | 事实卡 |
|---|---|---|
| bots-webhook | ZCode 第三方 Bot 的 webhook 通道（v1 调查结论：会话语义、bind、/status 文案、messageId 幂等——现作决策记录考古用，v2 传输层不再使用） | `dependencies/ZCode/bots-webhook.md` |
| 构建身份与打包 | 安装包身份（ZCode / ZCode Preview）、后端环境与 mac 构建链 | `dependencies/ZCode/构建身份与打包.md` |
| 更新与强制升级 | 自动更新与启动期强更门，决定旧客户端能否连生产后端 | `dependencies/ZCode/更新与强制升级.md` |
| 数据目录与迁移 | `~/.zcode` 布局、三组 SQLite 迁移账本与跨版本打开行为 | `dependencies/ZCode/数据目录与迁移.md` |
| 凭据与登录态 | 登录凭据存储与加密，替换/并存 app 的登录保留 | `dependencies/ZCode/凭据与登录态.md` |
