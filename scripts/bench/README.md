# AgentFlagship 1.5 β · 试验协议预览

这里提供离线判定器与记录模板，**不调用模型、不接收 API Key、不代替付费授权**。从仓库根目录执行，使用 Node 24、Git、npm、已安装的项目依赖。不要让工作成员看到题库、评审脚本或对照解法；只提供独立题目目录、公开输入和允许范围。检查会执行候选 JS，临时目录不是沙箱，外部提交必须另行隔离。

## v1.6.6 离线自测

从仓库根目录执行 `node scripts/bench/selftest.mjs > selftest-local.json`，或执行 `pnpm test:self`。使用 Node 24.18.0。仅在隔离目录运行随仓库提供的本地样例。每题先拒绝错误实现，再执行独立判定器核对参考实现。D 组每项须精确命中一条宿主回归；不计模型成绩。压力题、接续率的计算及限制见[自测说明](../../docs/selftest/v1.6.6.md)。

## 命令

```sh
node scripts/bench/run.mjs smoke
node scripts/bench/run.mjs init B1 /tmp/af-new-b1
# 在新目录中改写 main.mjs 的默认导出；原始弱实现应判失败
node scripts/bench/run.mjs verify B1 /tmp/af-new-b1
node scripts/bench/run.mjs verify D3
node scripts/bench/run.mjs template pilot > pilot.json
node scripts/bench/run.mjs template full > full.json
node scripts/bench/run.mjs next pilot.json
node scripts/bench/run.mjs summary full.json
```

- A1–C5 是 15 个最小 JS 合约题；入口、参数、输入、检查条件和允许文件见 cases.json。A5 只改 README，C5 初始化相邻两次提交。每题新建目录；检查前后核对文件清单及范围外内容，独立判定进程限时 5 秒。模型正式试验需将每个基线冻结为 Git 提交并从该提交复制同一输入。A–C 是合约测试，不是完整浏览器或多进程业务应用。
- D1–D5 直接调用宿主回归：草稿保留、缺包重验、缺块拒绝、重启补记、目标漂移。每项另起进程，限时 30 秒。测试使用合成仓库，涉及模型处均为替身；D3 仅查证据完整性。不得把这些断言计为付费试验成绩。
- smoke 校验 A1/B1/C1 的弱实现与参考实现。模板绑定 cases.json、独立判定器、协议、运行器及 D 组测试文件的 SHA256；题目、顺序或哈希变化需重开一批。保留旧模板，勿覆盖实测文件。

## Beta 2：用桌面核对同一份记录

在「设置 → 运行洞察 → 评测工作台」导入上面的 pilot.json（上限 2 MiB），应显示 0/15、未记录外部批准。运行 node scripts/bench/run.mjs summary pilot.json 可对照桌面脱敏汇总。导入的是带 records 的原始表，不是汇总。桌面预算编辑只生成新模板，不回写已有文件。

- Node 在构建时生成题目清单与协议指纹；桌面只收到题号、标题与指纹，和 CLI 共用 analysis.mjs。Beta 1 原版指纹仅作只读归档，其他未知指纹拒绝。不要手工替换 protocolHash。
- approved 必须为布尔值 true；调用次数为整数、预算为正、币种统一为 CNY 或 USD。已执行行需提供 40 或 64 位小写十六进制提交 ID、检查退出码、评审和证据等。试跑同样检查。顺序、同题基线、同组模型版本或环境不一致时不再给出下一条。
- 若仍有待执行项，任一组已知用量触顶即停止；未知金额不折算为零，也不抵消已知超支。最后一条恰好用完预算不算超支。即使 next 返回题号，也仅限人为操作。

## 三臂试验尚未获批

先用 A1/B1/C1/D1/D4 做 15 次试跑。独立审批后才另开 20 题 × 3 臂 × 3 轮的 180 次正式记录。single 为单 CLI，fixed 为固定主控＋执行者，advice 为人工采纳建议；同一内核、工具池及验收器。轮换顺序，不将试跑并入正式数据。每次在干净副本上执行；按题保存基线、目标、候选 SHA、模型与 CLI 版本、环境、检查退出码、首次/最终通过、人工分钟、总耗时、调用数、计量来源和可追溯的盲评记录。失败和中止也要记录原因，费用未知填 null，不能写 0。

每批先取得明确的外部授权，另存模板并记录 approved 与三组 limits；每组包含 calls、seconds、cost、currency。每次开始前执行 next，未批准、金额不明、上限用尽、关键退化或中断均暂停。该命令只给出离线判断，不能控制外部工具的扣费与超时，也不能验证签字。外部执行端还须独立设置硬限额。没有任何自动启动入口。

summary 按 A/B/C/D 分组，A–C 每臂合计 45 次，D 单列。人工分钟取中位数；可比总费用（含失败）除以成功数。默认策略始终不改；配对、指标或计量缺失维持原策略。最终通过数不得低于两个参照；人工时间或成本至少改善 15%，另一项不得恶化超过 5%。原改动损失、意外重派、重复阶段卡、关键反例漏过任一发生就暂停。达到门槛也只进入人工复核，不自动启用路由。

## 调度器压测（与模型试验分开）

在 packages/kernel 中依次执行以下命令，汇总 AF15_SCHEDULER 行：

```sh
for i in 0 1 2; do
  AF_LOAD_ROTATION=$i pnpm exec tsx --test --test-name-pattern="AF15 scheduler" test/managed-run.test.ts
done
```

每档 12 个独立任务、6 个可选测试成员，轮换并发档位 1/3/6。确定性 Node 子进程等待 300 ms 后写文件，Git 工作树、调度器与 SQLite 实跑。计时从批准到执行反馈；核对每个候选文件，不自动合入。CPU 只计测试宿主进程；RSS 每 25 ms 采样，包含同进程测试框架的既有内存，不含子进程。不是机器总占用、真实模型吞吐或节费证据。
