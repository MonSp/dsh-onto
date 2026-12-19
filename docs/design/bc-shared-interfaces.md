# B/C 共享接口（可信数据 × 实例鉴权与动作契约）

日期：2026-11-16
状态：M1-prep 接口基线。B（可信数据与正式分析）、C（实例级鉴权与动作契约）、
E（业务报告）实现前先对齐此文档；实现顺序 B → C → E，接口变更须回写本文档。

对应方案：`ontology-agent-closure-plan.md` §5（开发包 B）、§6（开发包 C）、§8（开发包 E）。
边界不变式仍见 `AGENTS.md`：打分只在 `core/src/rules.ts`、`humanReviewRequired=true` 恒真、
知识只进草案队列、ISSUED 只读。

## 0. 职责切分（谁拥有什么）

| 接口 | 拥有者 | 使用者 | 落点 |
|---|---|---|---|
| `DataSnapshot` | B | C（动作前置条件核验数据时效）、D（快照摘要进 ReviewDecision/ActionProposal）、E（报告展示） | `core/src/types.ts`（纯结构）+ backend 连接器生成 |
| `analysisMode`（explore/formal） | B | C（formal 才允许动作提案）、E（报告固定展示） | core 已有 `ScenarioRunOptions.analysisMode`；B 把它透出到工具/wire/CLI |
| `contractStatus` / `dataStatus` / `reviewStatus` | B（前两个）/ D（reviewStatus 定义、B 先占位） | C（动作前置检查 dataStatus/reviewStatus）、E（报告三行展示） | `core/src/types.ts` |
| `BusinessIdentity`（宿主用户+租户+业务角色+数据范围） | C | B（取数授权）、D（ReviewDecision 复核人身份）、E（报告身份行） | `backend/src/business-policy.ts` |
| `ActionContract`（O2 行为动作契约扩展） | C | D（ActionProposal 校验）、E（报告动作面） | `core/src/types.ts`（声明）+ core/validate.ts（校验）+ derive（进派生） |
| 特征证据记录 `FeatureSourceRecord` 增强 | B | D/E | `core/src/types.ts`（已有骨架，B 补持久化与传播） |

## 1. `DataSnapshot`（可信取数快照）

来源性质与计算模式**分开**：`nature ∈ simulated | business-source`（连接器身份），
`analysisMode ∈ explore | formal`（计算策略）。模拟来源即使 formal 也不得调用真实业务动作
（方案 §11 决策表）——判定在 C 的动作门，不在此结构里。

```ts
/** 受保护存储 locator：完整快照落受控存储，结构只留可回查引用 + 摘要。 */
export interface SnapshotLocator {
  /** 受控存储内的快照键（如 snapshots/<id>.json）；Agent 上下文只出现本 locator，不内联原始数据。 */
  key: string
  /** 快照内容 sha256（canonical JSON），防换内容保 locator。 */
  sha256: string
}

export interface DataSnapshot {
  /** 服务端分配的快照 ID（run- 前缀同惯例：snap-<uuid8>）。 */
  snapshotId: string
  /** 服务端登记的 sourceId（apiSources 条目 id）；Agent 不得自称 provenance=connector。 */
  sourceId: string
  /** 连接器实现版本（部署配置登记），连接器升级后旧快照仍可辨识来源版本。 */
  connectorVersion: string
  /** 业务租户（身份面）；取数范围受 BusinessIdentity.dataScope 约束（C 给出）。 */
  tenant: string
  /** 查询摘要：对象/类型/时间窗等查询条件的 canonical JSON 摘要（不存敏感参数本体）。 */
  queryDigest: string
  /** 取数时刻（ISO）。 */
  fetchedAt: string
  /** 业务时间范围 [from, to]（数据覆盖的业务时间窗，用于时效判定）。 */
  businessWindow: { from: string; to: string }
  /** 完整性：连接器报告分页/截断状态。incomplete → formal 不可得可处置结果。 */
  completeness: { complete: boolean; paged?: boolean; truncatedReason?: string }
  /** 快照 locator（受保护存储）。 */
  locator: SnapshotLocator
  /** 来源性质（连接器身份，见上）。 */
  nature: 'simulated' | 'business-source'
}
```

要点（方案 §5）：
- 只证明「通过已登记来源获得」，**不自动证明数据正确或业务完整**——正式分析另查
  时效、完整性、实例模式、必需特征、场景关系覆盖。
- `provenance='connector'` 的 RuntimeDataset 现由服务端连接器产线赋值；Agent/wire/CLI
  入口一律强制覆盖为 inline/file（已有防线），B 只把连接器通道的产出打成 snapshot。
- 快照保留期：合成快照默认 30 天，审计/动作记录默认不删；到期仅显式清理，排除
  在途/待对账引用（方案 §11）。

## 2. 三状态（不得混为一谈）

`audit.passed` 保留兼容字段，但 UI/动作策略**不得**单独解释为可信或可执行。

```ts
/** 规则与输出结构是否符合契约（O1/O2/O3 闭合 + 输出契约）。 */
export type ContractStatus = 'conformant' | 'non-conformant'

/** 来源、时效、完整性及特征依据是否满足该场景要求。 */
export type DataStatus =
  | 'verified'       // 连接器来源 + 时效/完整性/必需特征全过
  | 'conditional'    // 探索通道或部分依据缺失（条件性分数）
  | 'insufficient'   // formal 且缺源/超时效/不完整——不可处置
  | 'unverified'     // 内联/文件/未声明来源

/** 是否待人工复核、已同意处置或已驳回（D 定义实体，B 先占位字段）。 */
export type ReviewStatus = 'pending' | 'approved' | 'rejected'
```

- formal 缺少场景必需依据 → `DataStatus='insufficient'`，结果态为
  **不可完成/待补数**，不得把「缺特征后 0 分」展示为低风险。
- explore 允许 `conditional` 分数，但逐候选降级标注（已有 pendingChecks 机制沿用）。
- 结构落点：`ScenarioRunResult` 增加 `contractStatus` / `dataStatus`（B 实现时加），
  `reviewStatus` 字段位由 D 落实体；E 报告固定三行展示。

## 3. `BusinessIdentity`（实例级鉴权输入）

身份只来自可信宿主或业务认证服务，**不来自工具参数**的 username/role/tenant。

```ts
export interface BusinessIdentity {
  /** 宿主可信用户 id（宿主会话身份解析，不靠模型声明）。 */
  userId: string
  /** 业务租户。 */
  tenant: string
  /** 业务角色集合（如 analyst / reviewer）。 */
  roles: string[]
  /** 数据范围：允许取数/读取的对象类型与实例过滤（服务端策略配置）。 */
  dataScope: { objectTypes: string[]; instanceFilter?: string }
}
```

三次不同检查（方案 §6）：**类型存在 → 实例存在 → 当前用户有权操作目标实例**。
授权判定六元组：`宿主用户身份 + 租户 + 业务角色 + 操作 + 目标实例 + 数据范围`——
操作（读取/扩图/导出/动作…）与目标实例是**判定入参**，不进 `BusinessIdentity` 本体，
每次调用显式传入（`authorize(identity, operation, targetRef)`）。
覆盖读取、扩图、候选之外的关系/行为、载荷内对象、运行历史、导出和动作；
批准卡不是授予业务权限的工具（无权限时点允许也不执行）。

落点：`backend/src/business-policy.ts`（新增）。宿主拿不到可信业务身份时
formal 模式保持关闭，不以自由字符串替代身份集成。

## 4. `ActionContract`（O2 行为动作契约扩展）

声明进本体包（受校验表达式，不嵌任意代码），派生进 tool-contracts，沿 DERIVED_DRIFT 链。

```ts
/** 载荷字段契约（白名单/必填/类型/范围）。 */
export interface ActionFieldSpec {
  name: string
  type: 'string' | 'int' | 'float' | 'bool' | 'date' | 'ref'
  required: boolean
  /** 数值范围（int/float）。 */
  range?: { min?: number; max?: number }
  /** ref 字段：允许的对象类型（其余拒绝）。 */
  refTypes?: string[]
}

export interface ActionContract {
  /** 所属行为（O2BehaviorType.id）。 */
  behaviorId: string
  /** 载荷字段白名单。 */
  fields: ActionFieldSpec[]
  /** 对象角色与关系要求（锚点对象须处于的关系/状态；受限表达，见下）。 */
  requires?: {
    relations?: string[]   // 须存在的关系类型 id
    states?: string[]      // 须满足的状态属性条件（attr=value 受限形式）
  }
  /** 允许的前置状态（对象状态机）。 */
  precondition?: { attr: string; equals: string | number }[]
  /** 所需权限（业务角色要求，对照 BusinessIdentity.roles）。 */
  requiredRoles: string[]
  /** 支持的连接器能力与契约版本。 */
  connector: { capability: string; contractVersion: string }
  /** 场景是否允许提出该动作 + 要求哪类人工决定。 */
  scenarioBinding: { scenarioId: string; decisionKind: 'business-review' | 'approval' | 'both' }
}
```

受限条件表达：`precondition` / `requires.states` 只允许
`<attr> <op ∈ =,≠,>,<,≥,≤> <常量>` 的合取式——受限且可校验，**不嵌任意代码**；
真实实例状态由连接器核验，审批后派发前再次核验，外部系统用版本条件/原子条件写。

首动作只定义**创建复核工单**（方案 §11）；「转账行为记录」不得当作转账执行授权。

## 5. B/C 交互点（谁在什么时候读谁）

```text
B 取数入口
  → business-policy.resolveIdentity(ctx)         [C] 得到 BusinessIdentity
  → connector.fetch(query, identity.dataScope)   [B] 连接器按范围取数
  → DataSnapshot 落受控存储 + RunRecord 引用      [B]
  → runScenario(..., { analysisMode })           [core]
  → contractStatus / dataStatus 回填              [B]

C 动作入口（execute_behavior_action 扩展面）
  → resolveIdentity(ctx)                          [C]
  → ActionContract 校验（字段/角色/前置/连接器能力）[C]
  → 核验 run 的 dataStatus ≠ insufficient          [B 产出]
  → 核验 reviewStatus = approved（ReviewDecision） [D 产出]
  → 核验 DataSnapshot 时效（未过期、非在途清理）    [B 产出]
  → 系统批准卡 → 派发                              [D/现有]
```

formal 模式缺源/超时效/不完整 → **不可处置**（`insufficient`），
动作入口拒绝并给出待补数清单——绝不把缺特征 0 分当低风险。

## 6. 明确不做（本轮）

- 不做多租户规模化策略引擎（单用户单租户试点，保留实例级检查）。
- 不做跨主机事务存储（SQLite 单机台账，D 包落）。
- 不做语义 LLM 裁判（E 包明确排除）。
- 不把 `analysisMode='formal'` 当作可信证明——调用方要求 formal ≠ 满足可信条件。

## 7. 变更记录

- 2026-11-16 初版：DataSnapshot、三状态、BusinessIdentity、ActionContract、交互点。
  B 实现（T3）以本文档为准落 core 类型与 backend 连接器；C 实现（T4）落
  business-policy 与契约校验；实现中发现接口缺口先改文档再改代码。
