# 下一主线：动作可处置门 + 提案强绑定 + 审批后再核

日期：2026-12-15
状态：方案版（落地设计，供实施开工前拍板）。
定位：PR#46 合入后的下一主线。R1–R6 复核项已全部落地并带测试（详见
`T1-T4-source-review-remediation.md` 与 `ontology-agent-closure-plan.md`），
本主线补「复核 → 动作执行」之间最后一条可信链断点，并顺带清掉 R1 台账两处残余。

## 1. 决策摘要

在不重做架构的前提下，把 closure-plan 开发包 C/D 的四个真实缺口收口：

1. **提案强绑定**：执行动作必须引用服务端保存的 `ActionProposal`——不带提案不得产生外部效应。
2. **动作可处置门**：`dataStatus=insufficient` / `contractStatus` 未通过的运行不得进入复核批准与提案执行链。
3. **审批后再核（TOCTOU）**：批准卡之后、派发之前，重新核验提案/决定/运行指纹/连接器身份，变化即拒绝。
4. **R1 台账残余**：SQLite 读回复算 `intentDigest`/结构；`phase:'claimed'` 崩溃孤儿提供显式人工对账回收出口。

执行顺序 P0-1 → P0-2 → P0-3 → P1，单一执行者分阶段交付：失败测试 → 最小实现 → 全量回归 →
对应验收证据。不承诺日期。

## 2. 现状核实（缺口实证）

R1–R6 已修，仓内无回归点。剩余断点（均已逐行核实）：

| # | 缺口 | 位置 | 现状 |
|---|---|---|---|
| 1 | 提案绑定可绕过 | `runtime/src/action-executor.ts:787`（`proposalId` 仅传入时校验）、`agent-tools.ts:4972-4977`（schema 可选）、`onto-runtime-service.ts:1164-1186`（wire 可选） | 不带 `proposalId` 的执行仍可走完占位→批准→派发闭环 |
| 2 | 复核决定不看数据/契约状态 | `runtime/src/review-decision.ts:83-149` | `validateReviewDecision` 只核 runId/snapshot/rule/候选，formal 分析 `dataStatus=insufficient` 也能被批准、立提案 |
| 3 | 审批后派发前无再核 | `runtime/src/action-executor.ts:923-941` | 批准后仅 `assertActive`；决定撤销、指纹变化、状态变化、连接器换注册均不拦 |
| 4 | R1 台账残余 | SQLite 读回路径；`action-executor.ts:894-901`（`phase:'claimed'`） | 读回不复算 `intentDigest`/结构；claimed 孤儿无回收/对账出口 |
| 5（邻接） | 正式动作开关是全局布尔 | `action-executor.ts:867-876`、`backend/src/index.ts:120-125` | 未按 connector/env/behavior 分级——列为本主线之后的候选（§7） |

## 3. 不可改变的边界（红线）

- deepseek-harness 只读；harness 依赖 `link:`。
- 打分只在 `core/src/rules.ts`；`humanReviewRequired=true` 恒真；判定在规则引擎、认定在人工。
- ISSUED 只读；改包 fork 新版本（试点包 fork 由人工签发）。
- 动作执行是外部写入：无获准复核 + 服务端提案 + 批准卡，不得产生外部效应。
- 新工具登记 `runtime/src/agent-grants.ts` 的 `ONTOOL_NAMES`；新 wire 方法登记
  `backend/src/client.ts` 的 `allDescriptors`；client `inject` 列全；文案双语内联注册。
- 批准卡不授予权限；无权限即使批准也不执行（既有口径不变）。

## 4. 设计

### P0-1 提案强绑定（PROPOSAL_REQUIRED）

- `ExecuteActionInput.proposalId` 改为必填（`action-executor.ts`）：缺失 →
  `AgentToolError('PROPOSAL_REQUIRED', ...)`，错误发生在原子占位之前，外部调用计数 0。
- 两个出口同步收紧：
  - 工具面 `execute_behavior_action`（`agent-tools.ts`）schema `proposalId` 改 `required: true`；
  - wire `executeAction`（`onto-runtime-service.ts`）入参必填，缺失同码拒。
- 保留不要求提案的路径（停用/对账能力不缩水）：
  - `reconcileActionRecord`（人工对账回读，不新增外部效应）；
  - 既有台账回放分支（`existing !== null` 的重放/在途恢复——业务键已锚定旧提案，台账行携带 `proposalId` 供核对）；
  - 演练/模拟 dryrun 入口不豁免——演练也走提案链（演练标注如实，见 §6 失败路径）。
- 提案单次消费语义不变（`consumeProposal`）：批准被拒也须新提案重新批准（现状口径保留）。
- 兼容：旧台账行 `proposalId` 缺失（历史无提案执行）——只读保留、回放正常；不自动补、不阻断对账。

### P0-2 动作可处置门（DISPOSAL_GATE）

- `validateReviewDecision` 增加可处置校验（决定 === 'approved' 时）：
  - `runRec.result.dataStatus === 'insufficient'` → 拒 `REVIEW_NOT_DISPOSABLE`（缺依据待补数，不可处置）；
  - `runRec.result.contractStatus` 有值且非通过（`'failed'`）→ 同码拒；
  - `dataStatus === 'conditional'`（探索条件性分数）→ 允许复核，但提案/执行面按 §P0-3 的
    分析模式核对：`analysisMode=formal` 才可提正式动作；explore 结果产生的提案只能绑
    simulated/dryrun 连接器（来源性质与计算模式分开，closure-plan §11 口径）。
- 同源生效：工具面（`record_review_decision`）与 wire（`recordReviewDecision`）共用
  `validateReviewDecision`，一处改两面生效；提案创建（`create_action_proposal` / `createActionProposal`）
  复核同一门（决定不可用 + 不可处置 → `PROPOSAL_NOT_DISPOSABLE`）。
- workbench 复核面：按钮禁用 + 禁用原因如实显示（「依据不足待补数」「契约未通过」），
  不吞原因、不伪造可处置。

### P0-3 审批后再核（TOCTOU 防换窗）

派发前（`saveActionRecord(phase:'dispatched')` 之前）新增 `reverifyBeforeDispatch()`，逐项核对，
任一失败 → `DISPATCH_RECHECK_FAILED`（零外部效应，台账如实留拒绝码）：

1. 提案仍 `pending` 已消费状态一致（未被取消/未被第二路消费）；
2. 关联 `ReviewDecision` 仍 `approved` 且候选集含本提案候选（决定未被撤销/改判）；
3. 运行指纹不变：`snapshotDigest`/`ruleFingerprint` 与 RunRecord 台账仍一致
   （复用 `review-decision.ts` 同源核对，不另写判据）；
4. 可处置门仍过（§P0-2，重跑一次）；
5. 连接器身份未变：`currentConnectorIdentity()` 与提案绑定的 `connectorId/env/kind` 一致
   （现状 `PROPOSAL_CONNECTOR_MISMATCH` 在执行前已核，此处覆盖「批准等待窗口内换注册」）；
6. 连接器前置再验钩子 `ActionConnector.precheck?(intent, context)`：真实实例状态由连接器
   核验（closure-plan §6）；钩子缺失或抛错 fail-closed（formal 必须实现；simulated 可缺省）。
   外部写入仍靠连接器侧版本条件/原子条件防竞争窗口（不在此层承诺恰好一次）。
7. 批准回执摘要核对：`grant.approvalDigest` 与 `contextDigest` 一致（现状隐式，显式化 + 测试）。

### P1 R1 台账残余

- SQLite 主路径读回（`loadActionRecord`）复算 `intentDigest` 与必填结构
  （behaviorId/objectRef/payload/businessKey），与行值不符 → `ACTION_LEDGER_CORRUPT` fail-closed
  （不覆盖、不自动修；只读保留待人工核对）。
- `phase:'claimed'` 孤儿回收：新增人工触发出口（工具面 `reconcile_action_record` 扩展 + wire
  同步）——对「占位后无 approvalDigest 且超过阈值（默认 1h）」的 claimed 行允许人工裁定
  `aborted`（回收占位）或 `unknown`（转对账）；不自动重跑；同业务键新操作须新提案重新批准。
  台账行留裁定人（宿主身份）与时间。

## 5. 改动面清单

| 文件 | 改动 |
|---|---|
| `runtime/src/action-executor.ts` | `proposalId` 必填 + `PROPOSAL_REQUIRED`；`reverifyBeforeDispatch()`；claimed 孤儿人工裁定；读回复算 |
| `runtime/src/action-store.ts` | 提案状态核对辅助；`ActionConnector.precheck?` 钩子类型 |
| `runtime/src/review-decision.ts` | 可处置门（`REVIEW_NOT_DISPOSABLE`）+ 分析模式核对 |
| `runtime/src/agent-tools.ts` | schema 收紧（proposalId 必填）；`reconcile_action_record` 扩展孤儿裁定；新错误码渲染文案 |
| `runtime/src/onto-runtime-service.ts` | `executeAction`/`createActionProposal`/`recordReviewDecision` 同源收紧；孤儿裁定 wire |
| `runtime/src/agent-grants.ts` | `ONTOOL_NAMES` 若新增工具名同步登记 |
| `backend/src/client.ts` | `allDescriptors` 同步新 wire 方法 |
| `backend/tests/*` | attack-surface 不变量表新增行 + 全表重放 |
| `runtime/tests/*` | 本主线验收单测（§6） |
| `workbench/src/client/panels/run.ts` 等 | 复核面可处置禁用原因、提案/执行拒绝码上墙（双语） |
| `tests/browser-e2e/journeys/03-action-approval.mjs` | 旅程补断言：缺提案拒绝、insufficient 拒批、审批后篡改拒派发 |

## 6. 验收口径

单测/集成（runtime tests，全部新增）：

1. 缺 `proposalId` 执行（工具 + wire）→ `PROPOSAL_REQUIRED`，外部连接器调用计数 0。
2. `dataStatus=insufficient` 的 run：`record_review_decision(approved)` → `REVIEW_NOT_DISPOSABLE`；
   对旧批准试图立提案 → `PROPOSAL_NOT_DISPOSABLE`；外部调用 0。
3. `contractStatus='failed'` 同上；`dataStatus='conditional'` + formal 动作 → 拒（只能 simulated/dryrun）。
4. 批准后逐项篡改（撤销决定 / 换候选 / 换 ruleFingerprint / 换 snapshot / 换连接器注册 / 取消提案）
   → `DISPATCH_RECHECK_FAILED`，外部调用 0；同上下文重放幂等不退化（既有 R6 回归不破）。
5. `precheck` 抛错 / formal 连接器缺 `precheck` → fail-closed，零外部效应。
6. 手改 SQLite 行 `intentDigest` → 读回 `ACTION_LEDGER_CORRUPT`；claimed 孤儿人工裁定
   `aborted` 后同键新操作须新提案，旧占位不自动复活。
7. 红线回归：`humanReviewRequired=true` 恒真、禁语扫描零命中、ISSUED 只读、无身份 fail-closed
   不可探测（既有用例全绿）。

全量回归（验证阶梯）：

- `core` 454+ / `runtime` 全量 / `backend` 383+（attack-surface 全表重放）；
- workbench 构建 + `node --check`；`scripts/dump-config.ps1`；
- 生成插件重生成 + e2e；浏览器 E2E 全旅程 32 步 59 期望不退化。

## 7. 其他候选主线（排序与理由）

| 序 | 候选 | 优先级 | 说明 |
|---|---|---|---|
| 1 | **本主线**：可处置门 + 提案强绑定 + 审批后再核 | 高 | 纯仓内、不依赖外部条件；堵最后一条信任链断点 |
| 2 | 正式动作分级开关（connector/env/behavior 维度） | 中高 | 与本主线执行器改动天然衔接；默认关闭，部署配置开放 |
| 3 | 试点动作包与外验收收口（`aml-analysis@1.1.0` + `BHV-AML-OPEN-REVIEW-TICKET` + F1/F2） | 中高（有外部依赖） | 1.1.0 签发须人工；F2 需真实测试 API/凭证到位后启动 |
| 4 | 数据快照生命周期 + 只读工具业务范围围栏 | 中 | closure-plan B/C 剩余；独立风险面 |
| 5 | 中途 `HUMAN_REVIEW` 恢复通道 | 低（暂缓） | 方案已列后续版本：需步骤游标/不可变上下文/副作用不重跑 |
| 6 | 语义级审读回执 | 暂缓 | 不进放行链（closure-plan §8 已定） |

## 8. 实施顺序

1. **P0-1**：失败测试（缺提案执行）→ schema/wire/执行器收紧 → 回归。
2. **P0-2**：失败测试（insufficient 批准）→ 校验门 + 提案面 + workbench 禁用原因 → 回归。
3. **P0-3**：逐项篡改失败测试 → `reverifyBeforeDispatch` + `precheck` 钩子 + 回归（含并发/重放）。
4. **P1**：读回复算 + claimed 孤儿裁定 → 回归。
5. 收尾：attack-surface 全表重放、E2E 旅程补断言、AGENTS/README 测试数同步、验收证据归档。

每阶段独立交付：失败测试 → 最小实现 → 全量回归 → 对应验收证据；不跨阶段合并提交。
