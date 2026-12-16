# 贡献指南 · Contributing

> v2.0.0 后上游停止公开迭代。本指南供本地复验或自行维护分支使用，不再安排上游合并。 / Upstream is frozen after v2.0.0. These notes are for local verification and independent forks.

请从一个可复现的问题开始：在哪一步、预期发生什么、实际发生什么？建议用 [最后一席](./examples/last-seat/README.md) 的副本，不使用真实客户项目。安全问题请走 [安全报告](./SECURITY.md)，不要提交公开复现。

## 本地验证

使用 Git、Node.js 24.18.0、pnpm 12.16.1。在自己的分支，从仓库根目录依次执行：

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

- 行为修复先附失败用例；重构前先在原实现上运行特征测试。参见 [模块划分](./docs/ARCHITECTURE.md)。不要绕过预算、授权或合入检查。
- 界面变更提供脱敏前后图。有 Chrome 与 Python Playwright 时运行 `python3 scripts/verify-delivery-browser.py /tmp/af-ui`。macOS 另跑 `pnpm --filter @agent-office/desktop test:mac-image`。
- 默认测试不需要模型凭据。真实 CLI 可能收费，仅在得到授权的隔离项目中运行。明确标注模拟数据、真实验证和未验证项。不要把安装包、数据库、模型密钥或本机路径提交到 PR。
- 说明如何恢复原行为。避免顺带重排无关文件。发布由维护者按 [清单](./docs/RELEASING.md) 单独执行。项目代码按 [MIT](./LICENSE) 许可；引入第三方素材须提供来源与授权。

## English

Use a small, isolated fixture. Explain the failing workflow, add a regression test, run the commands above and attach redacted results. Distinguish real CLI runs from simulations and note untested platforms. Do not publish credentials, private data or binaries. Include rollback steps. See the security policy for sensitive reports and retain third-party notices.
