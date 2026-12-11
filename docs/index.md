# docs 索引（现行口径）

- [ZCode 补丁版工具链技术 Spec](spec/2026-10-27-zcode-sub-patch-tooling-eng-spec.md)——五脚本接口、备份范围、双身份构建变量与验收矩阵。
- [zcode-sub 桥接程序技术 Spec](spec/2026-10-27-zcode-sub-bridge-eng-spec.md)——CLI 命令面、状态目录、MCP reply_to_parent 与对本机任务 API（契约 v2）的字段依赖。
- [ZCode 补丁版构建兼容性调查报告](report/zcode-patched-build-compat.md)——降级打开数据的安全性、登录态、强更门实测与方案对比；§0 为 2026-12-11 上游基线的源码层复核记录（未真机复核项逐条标注），结论速览与 §1 起为 2026-10-27 首次调查的结论与证据。
- [测试场景覆盖度台账](report/测试场景覆盖度.md)——桥接程序与补丁工具链各场景的测试覆盖与缺素材挂账。
- 操作文档：[patch/README.md](../patch/README.md)——首次替换 / 上游更新 / 回滚三条流程与已知风险。
