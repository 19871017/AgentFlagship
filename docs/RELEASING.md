# 发布清单：正式版从 v1.6.3 起

> **v2.0.0 暂停发布。** 目前可下载的是 v1.9.0。源码包版本为 2.0.0，不能当成已发布版本。未完成 Muse 的 R1–R10 真实演练、逐题举证、失败修复复跑及独立复核前，不创建 v2.0.0 标签、草稿或 Release。
>
> 暂停期间，版本检查区分候选源码与正式下载，仓库发布脚本拒绝 draft 和 publish。这不是远端仓库保护规则。收到复核结论并确认允许发布后，须通过单独的变更移除暂停条件、更新双语下载与说明并重跑下列检查；旧包、旧 SHA 的 CI 不能复用。v2.0.0 正式发布后停止公开迭代。

- [ ] 在干净分支同步根包、desktop、kernel、shared、ui 的版本，更新 README.md、README.en.md 的标题、版本说明链接、校验示例和下载直链、CHANGELOG 和 docs/releases 下的版本说明。运行 `pnpm install --frozen-lockfile`，依次执行 `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build`。核对版本说明和 MIT / 第三方声明。
- [ ] Apple Silicon 真机上执行 `pnpm --filter @agent-office/desktop test:mac-image`。隔离验证 Electron 启动与刷新、浏览器断线恢复；自有凭据的真实 CLI 仅在本地合成项目运行，不把用户数据放入 CI。
- [ ] 提交，执行 `pnpm package:mac`、`pnpm verify:mac` 和 `node scripts/release.mjs prepare`。检查实际镜像中版本、提交、通道、只读挂载、临时安装及历史库恢复；校验文件位于 packages/desktop/release/SHA256SUMS。只做 ad hoc 签名，不做付费公证。
- [ ] 先推送候选分支，核实同一 SHA 的 Ubuntu 与 macOS 两个 CI 任务全部成功、基线仍一致，才快进推送 main。main 同一提交双平台再次通过后在**同一提交**创建并推送附注标签。用正常的 gh 登录环境执行以下命令，不在隔离测试 HOME 下发布。

```sh
node scripts/release.mjs draft    # 不覆盖已有 Release，核对 GitHub 的两个远端摘要
node scripts/release.mjs publish  # 仅发布校验通过的草稿，设为 latest，重新下载比对
node scripts/release.mjs verify   # 只读复验；网络中断先确认发布状态，不重复发布
node scripts/release.mjs audit    # 分页比对所有远端标签和已公开 Release
```

- [ ] 验证 README 两个下载链接和旧客户端检查更新。若失败，停止推进；草稿不合格不得公开，不覆盖同名资产。已公开版本有问题应在新补丁修复，不移动旧标签。旧版缺失的历史记录仅补标为源码归档，不伪造安装包、签名或验收；归档不设 latest。回退前关闭程序并恢复匹配的备份。
