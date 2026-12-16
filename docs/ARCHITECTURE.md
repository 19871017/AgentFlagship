# 从“确认方案”到交付回执

一条排查路径：如果点击确认后看不到交付，依次核对方案修订号、同仓库可用槽位、线程现场和回执，最后才查渲染。以下路径均相对 packages/。

1. **界面状态**：ui/src/components/GroupChat.tsx 保留时间轴、滚动和输入。PlanCards 管审批与成员选择，ExecutionFeedbackCard 管交付与返工展示，ChatMarkdown、ChatFormatting、ChatStreaming 分别管预览、文本清理和流式阅读。
2. **编排入口**：kernel/src/supervisor/orchestrator.ts 持有同一组运行状态，保留原有方法签名。ops-directives → ops-planning → ops-approval 负责从指令到确认；ops-scheduling → ops-lifecycle → ops-workers 负责排队、线程、执行。ops-receipts 和 ops-recovery 负责回执和现场恢复。各模块用 Pick 声明所需依赖；只以类型导入入口，状态不复制、回调不提前捕获。
3. **数据边界**：kernel/src/db/repository.ts 持有单一 SQLite 连接和嵌套事务边界。queries-timeline、queries-runs、queries-indexing 等按数据职责拆开；repository-records 提供记录类型与转换。子模块不创建新连接或自行提交外层事务。

## 防回归

- pnpm test 包含三个模块集合的 1500 行预算、审批意图和嵌套事务回滚测试。迁移或重命名模块时同步维护 scripts/module-size.test.mjs。
- pnpm build 后，在装有 Chrome、Python Playwright 的本机运行 python3 scripts/verify-delivery-browser.py /tmp/af-advice --advice-only，以两个宽度验证派工选项、输入草稿、折叠和确认载荷。
- 改动派工链路时保留实际 Git 工作树、依赖顺序和未授权不合入的测试；不得只以模拟成功消息代替。
