# dsh-onto：四方对比后的行动清单

> 依据：BKN Foundry、NVIDIA Auto Ontology、crewpal 本体方案与 dsh-onto 自身
> （O1/O2/O3、Claim、特征窗口聚合、签发状态机）的四方对比。
> 原则：dsh-onto 在治理闭环上已是四方最强，补的是**答前防线、评测证据、授权切片**三块。
> 日期：2026-12-04。
> **核校（2026-12-04）**：逐条对代码实况复核，修正 3 处与实况不符的缺口表述（P0-2 数字、
> P0-3 门槛、P1-4/P1-6 现状），补挂点与最小加法若干；修正处标注【核校】。
> 测试基线实跑：core **370** + backend **343** 全绿（原写 307+328、AGENTS.md 写 303+318
> 均为历史数字，已同步）。
> **落地（2026-12-04）**：P0 三项已开发（见文末「六、P0 落地记录」）；开发后基线
> core **389** + backend **346** 全绿，README/AGENTS.md 已同步。
> **二轮深比（2026-12-07）**：对 BKN Foundry、NVIDIA Auto Ontology 源码库逐条深读后
> 修订本清单（见文末「七、二轮深比增补」，全文见
> [dsh-onto-深对比-BKN-AutoOntology.md](dsh-onto-深对比-BKN-AutoOntology.md)）。

## 一、P0（机制性补齐，直接对应现有架构位）

### 1. 答前可答性判定（来源：Auto Ontology `check_answerable`）

- **现状缺口（核校确认属实）**：三层审计闭合（O1/O2/O3_CLOSED）与输出契约（
  `humanReviewRequired` 硬编码 true、mustInclude、禁语三道出口闸）都是**答后**检查；
  `runScenario` 入口的闸只有 DERIVED_DRIFT 门禁、场景存在性、seedIds 形制、数据通道
  互斥与越权校验——答前"这个包/场景能不能回答这个问题"没有 coverage 判定。
  最接近的 `dataStatus='insufficient'`、`pendingChecks + refill` 都是**答后**降级补数
  循环，不是答前拒答/反问。
- **做法**：
  1. 新增 `check_answerable` 类工具/校验：输入问题 → 沿场景卡 inputs、规则 featureSources、
     O1 对象覆盖度算 coverage；
  2. coverage 低于阈值 → 先反问澄清（"包里没有 X 数据，要不要先看 Y"），不进 pipeline；
  3. 挂在双入口的查询/分析之前，与 `agent-answer-guard` 合流（语义分工：guard 管答后出口，
     check_answerable 管答前准入）。
- **挂点（核校补充）**：
  1. **最优收口：core `runScenario()` 入参面**（现 seedIds/场景存在性校验旁，
     `core/src/scenario.ts`）——5 个调用方全汇聚于此（`run_scenario` 工具、批跑
     `runScenarioBatch`、wire `@Remote('runScenario')`、`invoke_expert`、CLI `run`），
     挂这里双入口（及 CLI/专家）自动全覆盖；
  2. Agent 面独立预检工具：`list_scenarios` 旁新增 `check_answerable`（`runtime/src/agent-tools.ts`），
     返回"可答/需澄清（缺哪些输入/特征）"，让模型答前先反问；
  3. 业务页/固定页预检：wire `runScenario` 入口段同口径返回可答性，workbench「场景运行」tab
     与生成业务页运行面上墙。
- **判定原料现成**：场景卡 `inputs/goal/boundary`、规则 `featureSources` +
  `inferFeatureSources`、装配期 `EvidenceReadiness`（`core/src/sourcemap.ts`，可下沉复用）、
  `dataSources.fetch` 的 `objectTypes/timeWindow` 查询面。
- **参考实现**：Auto Ontology 的 `check_readiness / check_answerable` 工具面（Apache-2.0）。

### 2. 有/无本体的评测 lift（来源：Auto Ontology eval 方法论）

- **现状缺口（核校修正数字与机制表述）**：**370（core）+ 343（backend）** 项测试证明
  "跑得对"，`runs compare`（`compareRunRecords`）能比两次 run 的候选增删、分数 delta、
  排除件增删与 trial 标记，但**没有"有本体 vs 无本体（或有/无某规则、有/无 skill 模板）"
  的对照评测**——运行配置（本轮用了哪套规则/模板/特征）根本没进 RunRecord/RunDiff 数据面，
  无法量化本体的收益。这是对外（开源 README、客户验收）最缺的一张表。
- **做法**：
  1. 固定问题集（各域已有样例包与 run 夹具，如 `examples/aml-run.json`）；
  2. 同一数据、同一模型跑对照：完整包 vs 去掉规则/skill 模板/特征窗口的消融配置；
  3. 三指标：命中规则准确率（人工金标）、候选数、token/步数；
  4. 复用 `runs compare` 的基础设施出表，README 贴 lift 表（对齐 BKN 消融表形式）。
- **消融挂点（核校补充，按最小加法排序）**：
  | 消融轴 | 现状 | 最小加法 |
  |---|---|---|
  | 规则轴 | **今天就能做**：`ScenarioRunOptions.ruleConfig` 内存覆盖整套 scoring/exclusion（不落包、不绕签发），`trialRuleConfigFromDrafts` 是现成先例 | 只差编排与出表 |
  | skill 模板轴 | run 级开关缺位 | `ScenarioRunOptions` 加 `skillRefs` 覆盖（或 fork 场景卡置空 `SKILL_RUN.skillRefs`）。注意模板只影响**叙述文本**（`buildNarrative`），不动 riskScore——A/B 指标应是叙述 token/步数，不是准确率 |
  | 特征轴 | run 级开关缺位 | `ScenarioRunOptions` 加 `features/featureRecipes` 覆盖（`wantFeatures` 门与 recipes 注入位是现成的） |
  | 有/无本体整体 | 无机制 | RunRecord 加 `ablation?: {axis, variant}` 或运行配置指纹，透出到 `RunDiff`/`DIFF_FIELD_REFS`；`runs compare` 是两两对比，矩阵聚合需外层编排或多 run 投影 |
- **附带**：给 `O2SkillTemplate` 补"有/无模板"的 A/B——BKN 的 Path Guidance 消融已证明模板
  对 token/步数的量化收益，dsh-onto 有同型物但没有数字。

### 3. 元素级认证状态（来源：Auto Ontology Certification）

- **现状缺口（核校确认属实，门槛表述修正）**：签发是**包级**动作（`store.ts`
  DRAFT→IN_REVIEW→ISSUED 状态机、`issuedBy` 拒 agent/llm、ISSUED 只读、`issueRecord`
  包级留痕）；core 全库无 `certified` 类字段，`O2ScoreRule`/`O2ExclusionRule`/
  `O2SkillTemplate` 均无认证位。签发门槛 `assertIssueReady`（`core/src/validate.ts`）是
  **五条合取**：error=0 ∧ ≥1 场景卡 ∧ ≥1 打分规则 ∧ 有排除规则时场景显式 `exclusionRefs`
  ∧ 重派生+加载门禁过；质量分（100−10e−2w）只是回执，不设分数线。
  缺的是"包内哪些术语/规则经过专家盖章、哪些还是草稿"——多域包里"部分可信"是常态。
- **做法**：
  1. 元素级 `certified` 标记（对象/规则/模板各自可盖章），草稿元素参与运行时必须显式声明；
  2. 编辑已认证元素 → 认证自动失效（对齐 Auto Ontology "edits are re-embedded" 的思路）；
  3. 包级签发加严：签发时包内打分规则**全部 certified**（在五条门槛之上追加，替换"≥1 条"的
     弱口径）。

## 二、P1（多客户/多域落地前必须有）

### 4. 授权切片与上下文裁剪（来源：crewpal 一案一授权 + 模型可见域）

- **现状缺口（核校修正：六元组已有实例维与 run 级授权域，真缺口是模型可见域与跨域授权）**：
  六元组（`runtime/src/business-policy.ts`：宿主用户身份+租户+业务角色+操作+**目标实例**+
  数据范围）已含实例维；run 级授权域已在：`scopeDataQuery` 按 dataScope 过滤取数、
  `assertBusinessDataset` 逐实例复核、`runAccessBinding` 把授权域哈希写入 RunRecord（跨身份
  不可见）、对象收权 deny-by-default（`agent-grants.ts`）。**真缺口**：
  1. 实例粒度弱：`instanceFilter` 仅前缀匹配，无逐实例 ACL、无属性级授权条件；grantScope
     收权是类型段粒度；
  2. 身份缺席即无过滤：explore 通道无身份时 `scopeDataQuery` 整个跳过，只带未核验降级轴——
     需要显式处置策略（收紧或明示）；
  3. **模型可见域裁剪不存在**：`buildPrompt` 把 request.content 原文整段拼进 prompt，无按
     授权裁剪实体/特征再喂 LLM 的机制，可推断越权信息的派生结果（嫌疑关系等）不过滤；
  4. **跨域/跨案件授权不存在**：首期"单用户、单业务租户"声明在案；多域=换包零改引擎，但无
     "跨案须多案授权"概念。
- **做法**：
  1. 模型可见域裁剪：传给 LLM 的实体/特征按授权域裁剪，可推断越权信息的派生结果不进上下文
     （缺口 3，优先）；
  2. 跨域/跨案件分析必须显式多域授权（对齐 crewpal"跨案须多案授权"，缺口 4）；
  3. explore 无身份通道的显式策略：收紧为拒答，或维持放行但降级轴显式上墙（缺口 2）；
  4. 逐实例 ACL/属性级授权条件按客户现场需要再上（缺口 1，前缀匹配够用则不动）。

### 5. 数据不在手时的虚拟对象层（来源：crewpal 虚拟对象层 + dsh-onto 现有 bindings）

- **现状缺口（核校修正一处）**：`DATA_INGEST` 与 field-maps/api-sources 假设数据可读；
  source-maps 映射恒为**整批** `SourceRows → RuntimeDataset`，没有"只读映射 + 按需取数"
  模式——但运行连接器边界**已有查询式取数面**（`DataQuery{objectTypes, timeWindow,
  instanceIds}`，`runtime/src/data-sources.ts`），按需取数的接口形状是现成的，缺的是
  source-maps 侧的惰性/按需绑定。crewpal 的"专题数据留在原平台、只做映射与实体索引"是
  合规落地的另一半。
- **做法**：
  1. bindings 支持"只读映射 + 按需取数"模式（挂 `DataQuery` 现成形状），数据不整包进
     dsh-onto 存储；
  2. 引入实体解析（业务键 → canonical id、合并/拆分、匹配置信度低于阈值进人工确认队列）——
     现状 `idRule` 只有 ID 格式规则（`idRuleMatches` 只校验 idTemplate 与 idRule 同构），
     id 冲突目前是"首条保留"（SM_ID_CONFLICT）而非合并，归一规则完全缺位；
  3. 时间/参与角色口径统一（发生/采集/入库三时间、未知地点显式标记）——现状只有
     `occurredAt`/`timeField`/`fetchedAt`，三时间与地点口径零代码，照抄 crewpal 最小语义
     规范即可。

### 6. 降级行为矩阵（来源：crewpal 降级验收）

- **现状缺口（核校修正："fail-closed 只覆盖发布面"不成立）**：fail-closed 面其实已覆盖
  运行面（身份不可确认拒受控业务、收权 deny-by-default、快照摘要不符拒回查、未登记 sourceId
  不回退内联）。真缺口是运行面**降级**（非 fail-closed）行为散在各处、无逐项汇总验收表：
  LLM 失败回落词面启发（`llm.ts`）、经验提示失败降级冷启动、取数不完整/超时效 →
  `dataStatus=insufficient`、`deriveFeatures` 缺数 SKIP 不落 0（unverified-caller）、
  特征缺口 → `pendingChecks + refill`——逐项有行为且部分有测试，但没有矩阵。已有的近邻表
  （attack-surface 防线不变量表、`f2-matrix` 动作回执矩阵）覆盖的都不是降级面。
  另有一个明确空白：**连接器 fetch 抛错直接冒泡为工具错误，无降级态**。
- **做法**：列"依赖缺失 × 入口（Agent/业务页/CLI）"矩阵，每格写死降级后的行为与用户可见
  状态（含 fetch 抛错一格），进测试断言（LLM 失败回落词面启发已有，补其余维度），形式对齐
  attack-surface 不变量表的"全表重放"纪律。

## 三、P2（观察与借鉴，不急）

| 项 | 来源 | 处置 |
|---|---|---|
| Schema 预载 / 工具裁剪 / 路径引导的消融表 | BKN | 与第 2 条合并做（规则轴 `ruleConfig` 挂点现成），README 引用形式参考 BKN |
| 上下文工程（Context Loader：召回→粗排→精排） | BKN | dsh-onto 特征已是结构化取数，token 压力小；仅当场景卡输入变大时再评估 |
| 版本 diff 视图 | BKN Lang | fork 状态机已有，缺 diff UI；workbench 有图谱，加一个版本对比视图即可 |
| 元素变更影响面分析（改一个特征定义，哪些规则/run 受影响） | 四方共同未解 | `featureSources` 反向索引是现成基础：加"变更影响查询"（哪些 rule 引用了该 feature → 哪些已签发包包含） |
| 从外部查询历史反哺（不只 run 自身） | Auto Ontology | 经验循环输入源扩展：对话轮次原料（CONVERSATION）已在**七类**原料中（原写"六类"过时），打通即可 |
| 关系扩线不以未认定派生关系为证据 | crewpal 风险对策 | dsh-onto 的 Claim 隔离已天然满足，仅在跨包引用外部派生结果时需要同样红线 |

## 四、明确不做

- 不上 OWL/RDF/推理机（与 crewpal 一致，边界已写进双方文档）。
- 不引 BKN 代码（License 限制）。
- 不做全量物化数据搬迁（与 crewpal 虚拟对象层同判）。

## 五、已在位的防线锚点（核校确认，防重复建设）

清单里的"缺口"勿与下列已有机制重复建设：

- **agent-answer-guard**（`runtime/src/agent-answer-guard.ts`，`llm/stream` 出口闸）：禁语
  遮蔽、字段级数字核验（R2）、规则引用绑定（M1-E）、无运行支撑降级（T3.2）、核验说明持久化
  ——答后出口防线已闭合，`check_answerable` 只补答前。
- **审计包独立性三条件**（`core/src/review.ts`）：纯落盘导入/纯读包、检查行确定性可复现、
  信任根带外（未验签 `signatureOk=null` 不冒充通过）。
- **surface 闸**（`core/src/surface.ts`）：数值/分数/规则 ID 槽位只准字段绑定、字面量数据
  校验拒绝、v1 配额。
- **快照受控存储**（`runtime/src/data-sources.ts`）：完整数据落 workspace `snapshots/`，
  Agent 上下文只见 locator+摘要；provenance 只由服务端产出。
- **批准卡不授予权限**：权限判定在批准之前且派发前复核；动作只能由绑定场景提出。
- **降级显式标注**：explore 通道结果带 `dataStatus=unverified/conditional` +
  `pendingVerification` 上墙——第 6 条矩阵是把这类散点收编成表，不是新建机制。

## 六、P0 落地记录（2026-12-04）

P0 三项已开发并全量验证（core 389 / backend 346 / apps-tax 12 / apps-wst 3 全绿，
dump-config OK）：

- **P0-1 答前可答性**：core `answerability.ts` `checkAnswerable`（inputs/featureSources/
  O1 覆盖度三轴 coverage + 缺口建议动作）；`runScenario` 加 `opts.answerability` 准入闸
  （不足抛 `NEEDS_CLARIFICATION`，不进 pipeline）；Agent 工具 `check_answerable` +
  `run_scenario`/`run_scenarios` 的 `enforceAnswerability` 参数；wire `checkAnswerable`
  （Remote + allDescriptors + ONTOOL_NAMES 已登记）。
- **P0-2 消融评测**：`ScenarioRunOptions` 三轴覆盖（`skillRefs`/`features`/`featureRecipes`，
  规则轴沿 `ruleConfig`）；`RunRecord.ablation` 留痕 + `compareRunRecords`/`RunDiffView`
  透出（ablationA/B + DIFF_FIELD_REFS）；`buildAblationTable` 多 run 出表 + CLI
  `runs ablation <runId...>`；CLI `run` 加 `--no-rules/--no-skills/--no-features
  /--ablation <axis>:<variant>`。
- **P0-3 元素级认证**：`ElementCertification`（by/at/digest，对象/规则/模板各自可盖章）；
  `certifyElement`/`certificationStatusOf`（digest 绑定内容，编辑即 CERT_STALE 失效）；
  validate 上墙 `CERT_BY_AGENT`（error，认定在人工）/`CERT_STALE`（warn）；签发门禁
  `ISSUE_GATE_CERT`；运行面草稿元素显式声明（`allowDraftElements` + `result.draftElements`）；
  CLI `package certify`（写盘过 ISSUED 只读守卫 + 重派生）。

**两个口径决策**（有意为之，后续可收紧）：

1. 可答性准入闸**默认关闭**（`enforceAnswerability`/`opts.answerability` 显式开启）——
   现有"缺特征→pendingChecks 降级"的探索语义是合法行为，默认拦截会打断补数循环；
   `check_answerable` 工具提供答前预检，正式分析可开闸。
2. 签发认证门槛按**认证制度启用**判定：任一元素盖章即启用，此后打分规则须全部认证
   （`ISSUE_GATE_CERT`）；无认证位的旧包（含已签发样例包）沿用现状门槛——给存量包
   盖章须 fork 新版本后 `package certify` 逐条补。

**未尽事项**：workbench/生成业务页的可答性预检按钮（wire 已就绪，纯 UI 上墙）；
README 的 lift 表（需按 P0-2 链路实跑消融矩阵 + 人工金标后贴数）；Agent 工具面的
ablation 标记参数（评测现走 CLI，够用则不再加面）。

## 七、二轮深比增补（2026-12-07，源码级）

> 对 `D:\trunk\onto\bkn-foundry`、`D:\trunk\onto\auto-ontology` 全库深读后的修订，
> 逐条机制出处见 [dsh-onto-深对比-BKN-AutoOntology.md](dsh-onto-深对比-BKN-AutoOntology.md)。
> 许可前提：BKN（OpenBKN License 附加条件）**只借设计不抄代码**；Auto Ontology（Apache-2.0）
> 可参考实现。

**各条深比后的增补（并入对应条目的做法/未尽事项）**：

| 条目 | 增补 | 来源 |
|---|---|---|
| P0-1 | ① **值级覆盖**：具名常量与实例属性值全等计覆盖（Auto Ontology `coverage.py` 的 `_value_covered_entities`，纯函数可实现）；② **候选清单回显**（uncovered_entities + 最接近候选当反问素材）；③ **readiness 三探针折叠**：连接器可达/数据装载/包派生折成一个 `ready`，`blockers` 与 `unverified` 分列（Auto Ontology `readiness.py`） | Auto Ontology |
| P0-2 | ① 消融表补**平均步数/平均 Token** 两列（BKN README 消融表口径：配置→通过率/步数/Token）；② **answer-judge 判定词 `exists/not_exists/same_record`** 机器化"缺数非错答"（BKN `21-answer-judge-test-expect.sql`）；③ 金标**带外 + 读取留痕**（BKN 加密 golden + gold_access_audit 最小版）；④ 评测元数据 digest（模型/环境/数据集 sha256/评测器版本，Auto Ontology BENCHMARK.md 头）+ token 计法 `(prompt−cached)+completion` + "lift 不翻转门禁"；⑤ **声明漂移 CI**：工具名↔ONTOOL_NAMES↔allDescriptors↔工具描述一致性断言（Auto Ontology `check_skill_claims.py` 模式，把"guard 静默跳过/404"两条历史教训机制化，挂 attack-surface 全表重放纪律） | BKN + Auto Ontology |
| P0-3 | 增补两个低成本 UI 语义：**三态聚合**（certified/partial/pending，Auto Ontology `dal/terms.py` `_certification` 单点 rollup）、**可见性感知徽章**（未授权元素不计入他人所见认证进度）。四面粒度不吸收 | Auto Ontology |
| P1-4 | 缺口 3 吸收 **PII 值级抑制**思路：可推断越权的派生结果**进上下文当刻扣留**（非只过滤最终答案，Auto Ontology `pii_values.py`）；缺口 1 有了设计参照（BKN 四档属性可见性 none/schema/masked/full + 行过滤谓词下推至分页前）；补"不限域 vs 拒一切"两态防混淆断言（Auto Ontology `dal/users.py` 注释同判） | BKN + Auto Ontology |
| P1-6 | 补两格：**降级不清空结果**（BKN rerank 降级语义"退回输入序、不能空结果"）；readiness unverified/blockers 分列进矩阵 | BKN + Auto Ontology |
| P2（检索） | 维持"不建召回-精排管线"；吸收 **shadow 灰度纪律**：改默认阈值前先影子跑收集差异证据（BKN `semantic_instance_rerank.go` off/shadow/on） | BKN |
| P2（版本 diff） | diff 配对语义照 BKN `bkns/diff`：按 type+id 配对 → lineage 报重叠 → 按名 fallback | BKN |
| P2（经验反哺） | 差异表补 **supersedes/contradicts/unrelated 裁决语义**（Auto Ontology conversation graph："unrelated 是裁决不是关系，存下它才不用再花钱走到它"） | Auto Ontology |
| P2（新增） | ① **六证据态口径词表**（Observed/computed/modeled/predicted/recommended/committed，进禁语同族的口径面）；② **runtime-contract 三栏契约**（gate/fail-closed/handoff）挂 agent 技能面 | Auto Ontology |

**明确不做（追加）**：term families / semantic FK 自动编译（人工建模路线无此问题面）；
BKN 式完整 Eval 平台工作区（26 表级，金标最小版够用）；召回→粗排→精排管线（结构化取数
token 压力小）；skill 供应链 Sigstore 签名（DSH 插件签发已覆盖，观察即可）。

**深比结论（不变式确认）**：两家均无"打分规则引擎 + 签发 + 审计包"闭环——BKN 规则=行动
触发条件/影响契约、Auto Ontology rule=打标规则；dsh-onto 的"判定在规则引擎、认定在人工"
与 ISSUED 只读/DERIVED_DRIFT 在对比中更显稀缺，不弱化、不外移。

## 八、二轮深比落地记录（2026-12-07）

「七、二轮深比增补」的可代码化项已开发并全量验证（**core 412 / backend 361 / runtime 116
全绿，workbench 构建 + node --check 通过，dump-config 2/2 OK**）：

- **P0-1 值级覆盖 + 候选回显 + readiness 折叠**：`answerability.ts` 加 `valueCovered`
  （具名常量/实例属性值全等计覆盖）、缺口 `candidates` 回显（bigramDice 最近候选当反问素材）、
  实体轴覆盖（`AnswerabilityReport.uncoveredEntities`）；新增 `checkReadiness`（connector/
  data/derive 三探针，`ready` 单点折叠、`blockers` 与 `unverified` 分列）。
- **P0-2 评测 lift 三列 + answer-judge + 金标留痕 + 声明漂移 CI**：`runstore.ts` 加
  `EvalMetrics`（steps/promptTokens/cachedTokens/completionTokens）+ `effectiveTokens`
  （(prompt−cached)+completion）+ `evalMetaDigest`；`AblationTableRow` 补 steps/tokens/
  evalMetaDigest 三列（缺省 null 不补 0）；`judgeAnswer`（判定词 exists/not_exists/
  same_record，缺数→`cannot_answer` 非错答）；`saveGolden`/`readGolden`/`listGoldenAccess`
  （`evals/golden/` + `golden-access.jsonl` append-only 带外留痕）；`backend/tests/
  tool-claims.test.mjs` 声明漂移 CI（defineTool↔ONTOOL_NAMES、@Remote↔allDescriptors、
  描述非空三向对账）。消融矩阵脚本 `scripts/ablation-matrix.ps1` 已实跑贴数（README lift 表，
  无规则轴命中归零可量化）。
- **P0-3 认证三态聚合 + 可见性徽章**：`validate.ts` 加 `certificationRollup`（certified/
  partial/pending 单点 rollup，可选 `visible` 谓词做可见性感知徽章）+ `packageCertificationRollup`；
  workbench 包管理状态列上墙三态徽章。
- **P1-4 授权切片（模型可见域 + 两态防混淆 + PII 值级抑制 + 跨案）**：`runtime/business-policy.ts`
  加 `clipDatasetForScope`（进上下文当刻扣留越权对象/触碰边/候选，`withheld` 计数上墙）、
  `BusinessDataScope` 两态语义（缺省=不限域、`[]`=拒一切）+ `inDataScope` 单点、
  `assertCrossCaseAccess`（compare_runs/show_run_diff 跨案须多案授权）、`ExploreNoIdentityPolicy`
  显式策略；`agent-tools.ts` expand_entity 输出按授权域裁剪。6 个插件身份提供者 `dataScope`
  保部署意图。
- **P1-5 虚拟对象层（惰性取数 + 实体解析 + 时空口径）**：`sourcemap.ts` 加 `materializeLazy`
  （`LazyBinding` 按需取数即席转换，不整包入库）；新 `normalize.ts`（三时间分列发生/采集/
  入库、`PlaceRef` 显式未知、业务键三级归一、`resolveEntities` 同键合并/跨型拆分/人工确认队列）。
- **P1-6 降级矩阵 + 降级不清空**：`backend/tests/degradation-matrix.test.mjs` 7 格
  （LLM 失败回落 / derive SKIP+pendingChecks / dataStatus / fetch 抛错→`FETCH_FAILED` /
  readiness / 降级不清空×2）。
- **P2 可落地**：`diffview.ts` `pairVersionElements`（id→lineage→按名 fallback，未配对单侧
  挂载）+ workbench 版本 diff 视图；`experience.ts` `adjudicateExperiences`（supersedes/
  contradicts/refines/unrelated，contradicts 严格限互斥对恒 needsHuman）；`audit.ts` 六证据态
  `EVIDENCE_STATES` 词表 + `tagEvidenceState`；`agent-skills.ts` runtime-contract 三栏契约；
  `features.ts` `changeImpact` + CLI `package impact --target <feature|element>`（P2-4 元素
  变更影响面：featureSources 反向索引→引用规则 + 已签发包须 fork / 未签发包可直接改分流）。

**P2-5「从外部查询历史反哺」的处置（不新建桥）**：CONVERSATION（对话轮次）已走
`knowledge.ts`（CONVERSATION 解析→草案队列，`turnId/sourceId` 溯源）→ 人审批准 → 物化进包 →
run → `experienceFromRun` → `ExperienceNote` 的既有管线，外部查询历史经此反哺经验循环；再叠加
`adjudicateExperiences` 的 conversation-graph 裁决（七 P2-经验反哺）即可比对经验。另建
「对话轮→ExperienceNote」直连桥会伪造 runId/TaskSignature、把知识解析职责错置进经验模块——
不做（过度工程 + 错误抽象）。P2-6「关系扩线不以未认定派生关系为证据」由 Claim 隔离 +
六证据态口径天然满足（关系从不进 evidenceChains、未认定派生关系不作证据），为不变式，无新代码。

**口径决策**：「不限域 vs 拒一切」两态定为**缺省=不限域、`[]`=拒一切**（Auto Ontology
防混淆），26 处旧 `objectTypes: []` 调用点改 `{}` 保"不限域"意图；消融表 steps/tokens 缺省
null 如实标 `—`（CLI 直跑不自报 eval，不虚构）；命中规则准确率仍待人工金标（带外补）。

**不变式确认**：打分仍只在 `rules.ts`、输出恒 `humanReviewRequired=true`、ISSUED 只读、
DERIVED_DRIFT 不变；声明漂移 CI 挂 attack-surface 全表重放纪律（防线改动必全表重放）。
