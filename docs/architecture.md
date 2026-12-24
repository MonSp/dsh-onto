# dsh-onto 业务本体建模平台 — 架构

> 本文件自成一体：平台的目标、概念、规则与结构在此完整定义，阅读不依赖任何外部文档。
> 一句话：**把专家脑子里的业务口径写成机器可校验、可签发、可派生的结构；判定在规则引擎，认定在人工。**

## 1. 定位与原则

同一业务对象在不同系统里名字/含义不同、判定口径散落代码、AI 先说结论后补合规——本平台把业务口径收敛为
**业务本体包**（O1 对象 / O2 规则 / O3 场景 / O4 分析计划 / O5 查询 / O6 行为），并围绕它提供：包管理与签发、建模、知识库解析人审、
校验、派生、规则引擎与场景执行。四条产品纪律：

1. **业务判定内容只活在 O2/O3**（阈值、权重、排除项、输出契约、禁用表述）；规则引擎是唯一判分路径。
2. **LLM 只起草草案**（带置信度）；原料永不直写包，人审批准后才物化；LLM 不参与打分、不改已签发内容。
3. **认定永远在人工**：输出恒为 `humanReviewRequired=true`；签发（ISSUED）是人审动作。
4. **派生物可再生成、带指纹**：手改派生物 → 运行时拒绝加载（`DERIVED_DRIFT`）；重新派生即恢复。

## 2. 总体结构

```
浏览器 ── dsh Web UI（未改动）
            │  slots: main / sidebar.panellist
            ▼
  @dsh-onto/workbench（Web UI bundle：概览|建模|验证与签发|运行与复核|知识与经验；专家视图可切回原九 tab）
            │  ctx.remote.dsh-onto{Workspace,Model,Validate,Derive,Knowledge,Runtime}
            ▼
  dsh Host（profile=dsh-onto = web 模板 + @dsh-onto/backend + @dsh-onto/workbench）
            │  @dsh-onto/backend 注册 dsh-onto* wire 服务（唯一后端落点）
            │  工作区 <profile>/onto/workspace/packages/<name>/<version>/
            ▼
  @dsh-onto/core（纯 TypeScript 引擎库 + CLI，零 harness 依赖）
```

- **deepseek-harness 只读**：以官方扩展点接入（`dsh.bundle.patch` 注册 bundle、`dsh.client` 进启动图、
  `TypertRemoteService` + `@Remote` 自建 wire），不改 harness 一行代码。
- **core 可独立运行**：CLI 与单元测试（`node --test`）不依赖浏览器与 dsh。
- 业务本体包是**一等交付物**：YAML 目录树，可导出/导入 JSON 归档，跨部署搬运
  （绑定 `knowledgeRef` 的包随归档携带其 K 快照与索引，导入即自包含，不依赖源端 `knowledge/`）。

## 3. 核心概念

### 3.1 业务本体分层（O1–O6；类型判定指引 ontology-modeling-type-guide）

| 层 | 元素 | 回答 |
|---|---|---|
| **O1 对象层** | 对象类型、属性、关系类型、稳定 ID 规则、值域字典 | 业务世界里有什么、怎么关联 |
| **O2 行为规则层** | 打分、排除、**降权 DERATE** 规则（`rules/derate-rules.yaml`）、`feature-scaling.yaml` 处置阈值（缺失 = warn `FEATURE_SCALING_MISSING`）、方法论模板；行为类型暂留本层，按重释裁决表迁出（见本节末） | 对象能做什么、怎么判断 |
| **O3 场景层** | 场景卡：目标、边界、输入/输出、引用位（ruleRefs/behaviorRefs/flowRefs/queryRefs/roleRefs）、输出契约、复核门禁、审计项；**不再内嵌流程步骤**（flowRefs 命中计划时 load 期以计划步骤覆盖内存 pipeline，保存不回写卡） | 解决什么问题、能说什么 |
| **O4 分析计划** | `o4-analysis-plans/`（`PLAN-*`）：步骤编排（DATA_INGEST/QUERY/BEHAVIOR_CALL/RULE_EVALUATE/SKILL_RUN/AUDIT_CHECK/HUMAN_REVIEW）、sceneRef 唯一绑定场景、dependsOn DAG 无环、≤20 步 | 端到端怎么编排 |
| **O5 查询与报表** | `o5-queries/`（`QUERY-*`）：sourceObjects/joins（关联类型白名单）/parameters/conditions/resultColumns/aggregation（一对多必须显式 none/group-by/count） | 怎么取数与呈现 |
| **O6 行为模型** | `o6-behaviors/`（`BEHAVIOR-*`）：业务系统受控动作——capability(READ/WRITE)、前后置条件、failureSemantics(ABORT/COMPENSATE/MANUAL)+补偿引用、syncTriggers 跨对象且补偿禁上链 | 系统能执行什么动作 |

**事件不是本体 Schema 要素**。事件是行为类型的运行时发生记录（行为实例）与规则命中消息，落在
行为实例表、事件流与审计日志中；包内出现 `events` 建模元素是校验错误。
**行为与事实的边界**（指引）：已发生的事实（通联/转账/混投等）归 O1 关系或外部事实数据，只有系统发起、
带前后置与失败语义的动作才进 O6；69 条存量 BHV 的逐条裁决见 `docs/design/bhv-reclassification-review.md`
（本地 only，评审后按「同一包只 fork 一次」波次落地）。

### 3.2 ID 语法

```
<TYPE>-<PKG_TAG>-<NAME>     例：OBJ-AML-ACCOUNT、RULE-AML-SCORE-FANOUT、PLAN-AML-FIND-CLUES
dict-<slug>                 例：dict-txn-type
属性引用：<OBJ|REL ID>.<attrName>     例：OBJ-AML-ACCOUNT.acctNo

TYPE ∈ {PKG, OBJ, REL, BHV, RULE, SKL, SCN, TOOL, FM, SRC, AGT, AUD, TERM,
        KOBJ, R, BEHAVIOR, PLAN, QUERY}
```

新前缀（类型判定指引 ID 全量统一，批 5）：K 层对象/关系用 `KOBJ`/`R`（k-2 起）、系统动作用
`BEHAVIOR`、分析计划 `PLAN`、查询 `QUERY`；旧 `OBJ`/`REL`/`BHV` 双轨保留解析——ISSUED 旧版本
不可变且须持续可加载，新内容用新前缀。

全包 ID 唯一；引用必须闭合（场景 → 模板 → 规则 → 对象，每层都能解析）。跨包引用必须在
`package.yaml` 的 `externalRefs` 声明，未声明的外部 ID 视为未闭合。

### 3.3 签发状态机

```
DRAFT → IN_REVIEW → ISSUED
```

- **签发 = 人审通过**。`issuedBy` 必须是人工身份（agent/llm 被拒）；ISSUED 后源文件只读。
- 要改：**fork 出新版本**（DRAFT），禁止直接改已签发内容；issueRecord 记录版本沿革。

### 3.4 三层本体（K / B / I，ontology-three-layer）

在包内 O1–O6 之上，按**归属判据**把本体收敛为三层（术语冻结）：

| 中文 | 英文 | 层 | 回答 |
|---|---|---|---|
| 知识本体 | Knowledge Ontology | K | 业务世界里有什么、怎么关联、叫什么（对象/关系/术语/值域字典/来源锚点/知识规则/知识行为） |
| 业务本体 | Business Ontology | B | 对象能做什么、怎么判断、解决什么问题（对象/规则/场景/分析计划/查询/行为/绑定；现行包） |
| 实例本体 / 运行本体 | Instance / Run Ontology | I | 哪次运行、谁决定、执行了什么、证据是什么（运行记录/审计/经验；现行 runstore/audit/experience） |

**K 层（P1 已落地 `core/src/kstore.ts`）**：

- **每租户一份、统一命名空间**：租户单元 = dsh profile 工作区；不分包，ID 语法沿用
  `<TYPE>-<TAG>-<NAME>` / `dict-<slug>`，TAG 为知识域标签（租户内唯一，`TERM` 为术语新增类型前缀）。
- **要素**：ObjectType / RelationType / Attribute / Dictionary / **Term（TERM：概念、别名/同义词、领域口语映射）**
  / **KnowledgeSource（来源锚点：TABLE/API/DOCUMENT/PROMPT 凭证，实体/属性/关系/规则/行为经 `sourceRef` 指向）**
  / **KnowledgeRule（知识规则：SCORING/EXCLUSION/DERATE，entityRefs+sourceRef 必填）**
  / **KnowledgeBehavior（知识行为：领域语义，ownerEntity/objectEntity+sourceRef 必填，不登记已发生事实）**。
- **时间线版本（只追加不改写）**：每次人审批准物化产出新的不可变快照
  `knowledge/versions/k-<seq>/`（`manifest.yaml` + `objects/relations/terms/dicts/sources/rules/behaviors` 七源，
  k-1 时代 4 源版本按 `manifest.sources` 声明校验、持续可用），历史版本永久可引用；引用语法 `kver:<seq|digest>`；
  manifest 记源文件 sha256 与 `contentDigest`，篡改即 `K_VERSION_DRIFT`（磁盘出现未声明源文件同样判漂移）。
- **ID 全量统一（批 5，k-2）**：`migrate-k2` 把 k-1 的 `OBJ-*`→`KOBJ-*`、`REL-*`→`R-*` 并登记来源锚点、
  回填对象/属性/关系 `sourceRef`（属性继承对象级锚点，待人审细化）；k-2 为 DRAFT，ISSUED 签发留人工
  （同 k-1 先例）。绑定包元素经 `knowledgeRef: KOBJ-*/R-*` 链接 K（双算比对 `linked[]`，合并不注入防双对象）。
- **K 治理（复用签发状态机）**：`DRAFT → IN_REVIEW → ISSUED`；`issuedBy` 必须人工（agent/llm 拒）；
  ISSUED 成为 `index.yaml.activeVersion` 且不可变，改 = 新物化版本（父指针 `parent`）。
- **签发态被消费端强制（PR#55 收口①）**：绑定 `knowledgeRef` 的包签发前，其 K 版本必须可解析且已 ISSUED——
  `validate` 报 warn `KNOWLEDGE_REF_UNISSUED`（迁移期不阻断校验/派生/运行），
  `store.transition` 签发硬门拒（未签发 `KNOWLEDGE_REF_UNISSUED`、K 不可解析 `KNOWLEDGE_REF_UNRESOLVED`，fail-closed）；
  K 签发态**不进**派生 manifest（送审/签发不触碰已派生 B，无需重派生）。
- **TAG 注册**：`knowledge/index.yaml` 登记知识域标签；未登记 TAG 的草案拒入队列 / 拒物化。
- **K 草案人审队列**：`core/src/kstore.ts` 持 `knowledge/queue/candidates.json`，语义同 `knowledge.ts`
  （pending/approved/merged/rejected、forcedReview、conclusionLike 拦截、幂等键 `TAG+层+targetKind+name`）；
  **物化目标为 K**（approved 草案逐条应用+快照校验，失败进 skipped，不产生空版本）。
- **归属分道**：知识要素（ObjectType/RelationType/Attribute/Dictionary/Term）物化到 K；
  业务要素（行为/规则/模板/场景/红线/绑定）仍走业务包物化通道（迁移期兼容，见设计文档 §7 P1–P4）。
- **接口面**：CLI `k`（`k tag register` / `k draft` / `k queue` / `k review` / `k preview` / `k materialize` /
  `k versions` / `k show` / `k transition` / `k index`）；wire `ontoKnowledge.k*`；
  agent 只读工具 `list_k_versions` / `get_k_version`。

```
<dataRoot>/knowledge/
  index.yaml                # namespace / TAG 注册表 / activeVersion 指针 / nextSeq
  versions/k-<seq>/         # 不可变快照（manifest.yaml + objects/relations/terms/dicts.yaml）
  queue/candidates.json     # K 草案人审队列
  sources/ skeletons/ queue.json   # 现行知识管线（原料/骨架/包草案队列）共存
```

**B 层引用化（P2 已落地 `core/src/knowledge-ref.ts` + `loadPackage` 解析切换）**：

- **绑定**：`package.yaml` 新增 `knowledgeRef: { version: "kver:<seq|digest>", namespace?: <租户> }`；
  解析器反推 `<dataRoot>/knowledge`（`workspace/knowledge` 或 host profile `dataDir/knowledge`），
  校验快照源文件指纹（`manifest.sources` 声明驱动，4 源 k-1 与 7 源 k-2 均覆盖）+ `contentDigest` + 命名空间；解析失败回退包内 O1（回滚策略，不中断旧路径）。
- **双解析兼容（先包内后 K）**：`loadPackage` 统一合并 O1（对象/关系/字典；包内同 ID 优先，K 补齐缺失 ID）；
  派生、校验、画布图谱、特征投影、源映射、插件脚手架、uimap、场景执行与运行时的 `loadPackage` 全同源消费合并模型。
- **双算比对**：同 ID 两边都有时比对内容摘要——一致计 `identical`，不一致计 `conflicts`；`validate` 报
  `KNOWLEDGE_DUAL_CONFLICT`（包内优先；请收敛到 K 或移除包内副本）；`info KNOWLEDGE_REF` 回显绑定与双算计数；
  K 解析失败报 `KNOWLEDGE_REF_INVALID` / `KNOWLEDGE_REF_UNRESOLVED` / `K_VERSION_DRIFT`。
- **跨层指纹**：`derived/manifest.yaml` 增 `knowledgeRef`（kver / namespace / contentDigest）；
  `loadgate` 校验 K 快照漂移/缺失即 `DERIVED_DRIFT`（K 新版本不触碰已绑定 B 的派生结果——快照语义；
  回退派生后 K 出现须重派生）。
- **保存不回写**：`savePackage` 只写包内本地 O1 源文件（含本地修改/新增）；未改动的 K 派生元素不烘进包源
  （wire JSON 往返同样过滤；被改动的 K 元素作为本地覆盖落盘，交双算校验上墙冲突）。
- **归档随行（PR#55 收口②）**：`exportVersion` 对绑定包随行携带绑定 K 版本快照 + 索引（`archive.knowledge`）；
  `importVersion` 在目标缺该 K 版本时落盘（已存在不覆盖——快照不可变，差异交 validate/loadgate 上墙），
  目标无索引时按随行索引落盘（`activeVersion` 指向不存在版本则置空）；随行形状非法
  （非 `k-<seq>` 版本 / 文件名越白名单）整体拒收，不留半写状态。
- **入口**：`package create --knowledge-ref <kver:…> [--knowledge-namespace NS]`；CLI `validate` / `derive` /
  `gate` 与 wire `ontoWorkspace`/`ontoModel` 自动走跨层解析。

I 层显式绑定（`RunRecord.instanceBind`）按设计 P3 实施；K 层与 B 引用化均为纯新增，删除 `knowledgeRef` 即回到现状。

**I 层显式化（P3 已落地 `core/src/runstore.ts` / `experience.ts` / `diffview.ts` / `review-metrics.ts`）**：

- **实例绑定**：`RunRecord.instanceBind = { businessOntology: { package, manifestDigest }, knowledgeVersion, datasetDigest }`
  ——由 `buildRunRecord({ versionDir })` 落库；`manifestDigest` 取派生 manifest 的 `sourceDigest`
  （同源同指纹，跨重复派生稳定）；`knowledgeVersion` 为 `knowledgeRef` 解析到的 `k-<seq>`
  （未绑定 null；K 暂不可解析时记录原始引用）；`datasetDigest` 与 `RunRecord.datasetDigest` 同值回指。
- **归层声明（audit/experience 属 I 层）**：审计包导出 `RunExportManifest.instanceBind` 与归档本体、
  经验卡 `ExperienceNote.instanceBind` 随行携带三层绑定，可回指其运行的本体快照。
- **消费面**：`compareRunRecords` / `RunDiffView.head` 透出 `instanceBindA` / `instanceBindB` 与
  `sameKnowledgeVersion`（两侧都有绑定才判，任一缺省为 null，不虚构 true）；
  `review-metrics` 形状升 **v2**，`versions[].knowledgeRef` 透出包的 K 绑定（未绑定包无此键）。
- **兼容**：旧 RunRecord / 经验卡 / 审计包缺省不落键（零回归）；`buildRunRecord` 不传 `versionDir`
  不产生绑定；`DISPATCH_RECHECK_FAILED` 批准窗口校验与 `ruleFingerprint`/`snapshotDigest` 语义全部继承。

**存量迁移（P4 已落地 `migrate-k` CLI + 仓库根 `knowledge/`）**：

- **迁移工具**：`dsh-onto migrate-k --dir <versionDir> [--root <ws>] [--tag <TAG>] [--by <who>] [--dry-run]`——
  包内字典/对象/关系逐条与 K 快照比对：缺失 → create 提案、不一致 → update 对齐提案、一致 → 跳过；
  全部**只入 K 草案队列走人审**（`k review` + `k materialize`），不直写 K；幂等（同键就地更新），`--dry-run` 零写入。
- **红线（ISSUED 改须 fork）**：DRAFT 包（aml/med）原地绑定 `knowledgeRef`；ISSUED 包先 fork 再迁移
  （tax-risk 1.0.0 → **1.1.0**、wst-ops 1.2.0 → **1.3.0**，均为 DRAFT 迁移候选，签发仍是独立人工步骤）。
- **仓库根产物**：`knowledge/index.yaml` + `knowledge/versions/k-1/`（67 条提案物化：22 对象 / 31 关系 / 14 字典）
  + `knowledge/versions/k-2/`（批 5 迁移：KOBJ/R 重命名 + 5 来源锚点 + sourceRef 回填，7 源，**DRAFT 待人工签发**）
  + `queue/candidates.json`（迁移溯源，入库）。四个绑定包已重指 k-2 并补元素级 knowledgeRef（链接配对），双算零冲突、校验 0 error、加载门禁绿。
- **与指引 §一目录落点的对应**：指引的 `ont-*-knowledge/knowledge/{entities,relations,terms,sources,rules,behaviors}`
  在本实现中落为单租户 KStore 快照 `knowledge/versions/k-<seq>/{objects,relations,terms,dicts,sources,rules,behaviors}.yaml`
  （entities→objects；按域 TAG 而非独立包；字典独立保留为 dicts.yaml）——快照不可变+指纹的版本化布局优先于逐元素目录。
- **引用闭包（多域 K 收口）**：合并视图 = 包内 O1 ∪（包内容引用 ∩ K 的传递闭包）——租户 K 是共享命名空间，
  包视图不倾倒未被引用的跨域知识（画布/工具契约/计量覆盖不串域）。
- **拷贝纪律**：带 `knowledgeRef` 的包拷到临时/profile 工作区必须同时拷 `knowledge/`
  （`copyRepoKnowledge` 助手；E2E/`setup-profile`/`m4-seed`/生成插件 `seed-release` 均已接线），否则解析回退并按
  `KNOWLEDGE_REF_UNRESOLVED` / `DERIVED_DRIFT` 上墙。
- **externalRefs 兼容开关（双写期）**：未绑定 K 的存量包保持现状；绑定 K 后 `externalRefs` 进入只读兼容期
  （validate 报 `EXTERNAL_REFS_DEPRECATED` warn），K 迁移完成后废弃（设计 §9.6）。

## 4. 包目录与文件要素

```
packages/<name>/<version>/
  package.yaml                  # 名称、版本、域、状态、签发记录、externalRefs、knowledgeRef（P2；O1 可外置 K 快照）
  o1-objects/
    object-types.yaml           # { kind: O1ObjectTypes, objects: [...] }
    relation-types.yaml         # { kind: O1RelationTypes, relations: [...] }
    dictionaries/*.yaml         # { kind: O1Dictionary, id: dict-*, values: [...] }
  o2-behavior-rules/
    behavior-types.yaml         # { kind: O2BehaviorTypes, behaviors: [...] }（旧 BHV 暂留；按裁决表迁出中）
    rules/score-rules.yaml      # { kind: O2ScoreRules, rules: [...] }
    rules/exclusion-rules.yaml  # { kind: O2ExclusionRules, rules: [...] }
    rules/derate-rules.yaml     # { kind: O2DerateRules, rules: [...] }（DERATE 降权；非空才存在）
    feature-scaling.yaml        # { kind: FeatureScaling, disposition: { reviewThreshold, highRiskThreshold } }（非空才存在）
    skill-templates/*.yaml      # { kind: O2SkillTemplate, template: {...} }
  o3-scenarios/*.yaml           # { kind: O3ScenarioCard, scenario: {...} }（flowRefs 绑定计划时不含 pipeline）
  o4-analysis-plans/*.yaml      # { kind: O4AnalysisPlan, plan: { id: PLAN-*, sceneRef, steps, dependsOn } }
  o5-queries/*.yaml             # { kind: O5Query, query: { id: QUERY-*, sourceObjects, joins, resultColumns, aggregation } }
  o6-behaviors/*.yaml           # { kind: O6Behavior, behavior: { id: BEHAVIOR-*, capability, failureSemantics, ... } }
  bindings/
    field-maps.yaml             # 源字段 → O1 属性引用
    api-sources.yaml            # 数据源清单
  derived/**                    # 派生物（只读、可再生成、带指纹）
  quality-report.json           # 校验器生成，不手改
```

要素示意（完整类型见 `core/src/types.ts`）：

```yaml
# o1-objects/object-types.yaml
kind: O1ObjectTypes
objects:
  - id: OBJ-AML-ACCOUNT
    name: 账户
    idRule: "<bank_code>:<acct_no>"
    attributes:
      - { name: acctType, type: enum, enumValuesRef: dict-acct-type }
      - { name: openDate, type: date }
    lifecycle: [active, closed]

# o2-behavior-rules/rules/score-rules.yaml（全部 weight 合计必须 = 1.0）
kind: O2ScoreRules
rules:
  - id: RULE-AML-SCORE-FANOUT
    name: 分散转入集中转出
    weight: 0.25
    expression: "min(1, inboundCount/10) * min(1, outboundAmount/100000)"
    threshold: 0.6
    evidenceTemplate: "近 {windowDays} 日转入 {inboundCount} 笔"

# o2-behavior-rules/rules/exclusion-rules.yaml（打分前执行）
kind: O2ExclusionRules
rules:
  - id: RULE-AML-EXCL-SALARY
    name: 代发工资降权
    action: downweight          # drop | downweight
    factor: 0.3
    condition: "tag == 'salary'"

# o3-scenarios/*.yaml
kind: O3ScenarioCard
scenario:
  id: SCN-AML-FIND-CLUES
  name: 识别可疑交易线索
  goal: 从客户/账户出发识别可疑交易线索
  boundary: 仅输出候选线索；报送与否人工决定
  inputs: [{ name: customerId, type: string, required: true }]
  outputs: { fields: [candidateId, riskScore, hitRuleIds, evidenceChains, pendingChecks] }
  pipeline:
    - { stepId: s1, stepType: DATA_INGEST }
    - { stepId: s2, stepType: BEHAVIOR_CALL }
    - { stepId: s3, stepType: RULE_EVALUATE, order: before-scoring }   # 排除段
    - { stepId: s4, stepType: RULE_EVALUATE }                          # 打分段
    - { stepId: s5, stepType: SKILL_RUN, skillRefs: [SKL-AML-NARRATIVE] }
    - { stepId: s6, stepType: AUDIT_CHECK }
    - { stepId: s7, stepType: HUMAN_REVIEW }
  output_contract:
    mustInclude: [candidateList, riskScore, evidenceChains, pendingChecks]
    forbiddenPhrases: [认定洗钱, 确定为地下钱庄, 已构成犯罪]
  review_gate: { required: true, threshold: 0.75 }
  auditChecks: [O1_CLOSED, O2_CLOSED, O3_CLOSED]
```

## 5. 校验与质量分

| 级别 | 规则 |
|---|---|
| error | **引用闭合**：包内所有 ID 引用必须有定义（场景→模板→规则→对象；派生→源）；externalRefs 除外 |
| error | **属性可解析**：`OBJ.attr` / `REL.attr` 必须落在属性表 |
| error | **权重合计**：打分规则 weight 合计 = 1.0；方法论模板权重集合与规则集合一致（同 ID 同权重） |
| error | **字典可解析**：`enumValuesRef` / `dict-*` 必须存在 |
| error | **事件不进 Schema**：不得出现 `events` 建模元素 |
| warn | ID 未被引用（派生端点 AGT-/AUD-/TOOL- 除外） |
| info | 覆盖统计（对象/关系/行为/规则/场景计数） |

`score = clamp(0, 100, 100 - 10×errors - 2×warnings)`；报告落 `quality-report.json`，由校验器生成。

## 6. 派生链与加载门禁

签发后从源生成运行时契约（`derived/**`，只读、可再生成）：

| 源 | 派生物 | 用途 |
|---|---|---|
| O1 | `tool-contracts/`（工具契约、ID 规范、对象粒度收权） | 取数与工具调用 |
| O2 | `rule-engine-config/`（exclusion 先于 scoring；权重来自 O2；`llmForbidden: true`） | 打分执行 |
| O3 | `scenario-orchestration.yaml` + `audit-checks.yaml`（含禁语）+ `agent-duties.yaml`（阶段职责/人工门禁） | 编排与闸门 |
| 全部 | `manifest.yaml`（源与派生逐文件 sha256 + sourceDigest） | 防漂移 |

**加载门禁**：运行时加载前必须校验 manifest——缺 manifest / 指纹不符 / 源清单不一致 → 拒绝加载
（`DERIVED_DRIFT`）。派生物被手改 → 拒绝；重新派生 → 恢复。ISSUED 包派生后把 manifest 的 sha256
记入签发记录（库外锚点），防「改派生物 + 改 manifest」双改。

> §7/§8 原文摘录见 `docs/design/spec-7-8-excerpt.zh.md`（本地文件，不入库）。

## 7. 规则引擎

```
输入：候选列表（特征值 + 标签）
1. 排除段（before-scoring）：drop 剔除 / downweight 降权
2. 打分段：每条规则表达式映射到 [0,1]，按 weight 加权汇总
3. 缺失特征 → pendingVerification=true（待核实，不硬判）
输出：{ candidateId, riskScore, hitRuleIds[], evidenceChains[], pendingChecks[] }
```

- **每一分必须回指规则 ID**；证据链用 `evidenceTemplate` 以特征值回填。
- **禁止 LLM 参与打分**；输出永远不含「认定」。
- 表达式语言自研（无 eval）：数值/字符串字面量、`+ - * /`、括号、`min/max/abs/clamp`、
  比较与逻辑运算、`tag == 'x'` 标签成员判断；标识符解析为候选特征值。

## 8. 场景执行与输出契约

场景解释器按 pipeline 做**最小步派发**（不引入重型工作流引擎）：

| stepType | 语义 |
|---|---|
| `DATA_INGEST` | 数据归一、建图（对照 O1 校验实例） |
| `BEHAVIOR_CALL` | 行为实例生成与关系聚合 |
| `RULE_EVALUATE` | 规则引擎；`order=before-scoring` 为排除段，否则打分段 |
| `SKILL_RUN` | 方法论模板叙述（只回填模板，禁认定） |
| `AUDIT_CHECK` | 三层闭合闸门 |
| `HUMAN_REVIEW` | 人工复核标记 |

**输出契约（所有场景必含）**：候选名单、风险分、命中规则 ID、证据链、待核实点；
`humanReviewRequired = true`；禁用表述（场景卡 `forbiddenPhrases`）零容忍扫描。

**三层审计闭合**（防幻觉闸门）：O1 闭合（引用的对象/关系真实存在）、O2 闭合（行为实例与规则命中
真实发生）、O3 闭合（未越出输出契约且禁语零命中）。不闭合 → 降级为待核实点；审计链带时间戳可回放。

## 9. 知识库管线（LLM 边界）

```
上传原料(sha256 幂等) → 按类型路由 LLM 解析 → 草案候选(层/类型/名称/载荷/置信度/依据)
  → 候选队列(同 包+层+类型+名称 幂等跳过) → 人工: 批准/合并/驳回 → 物化进包 → 校验 → 签发
```

七类原料与抽取重点：`LEGACY_SYS`（旧系统算法/标签 → O2 判定口径）、`CASE_SAMPLE`（样例 → O1 + 统计口径）、
`POLICY`（制度 → 阈值/排除/红线）、`SCHEMA_API`（表结构/接口 → O1 属性/绑定）、`WORK_ORDER`（工单 → O3 场景骨架）、
`CONVERSATION`（对话轮次 → 草案留痕与溯源，conversational-modeling P3）、
`DOCUMENT`（文档类：PDF 提取文本/表格文本/说明书 → 对象/属性/统计口径/阈值规则/红线，zero-concept-loop P2）。

| LLM 可以 | LLM 不可以 |
|---|---|
| 字段归一、别名消歧建议 | 规则判定 / 打分 |
| 起草草案（带置信度） | 修改已签发 Schema |
| 解释与叙述证据 | 绕过对象 ID 编造关系 |
| 意图翻译成规则参数 | 把候选写成认定 |

硬规则：原料永不直写包；**结论性表述（认定/确定为/已构成…）只允许落 `forbiddenPhrases` 红线，
禁止进入输出契约**；置信度 < 0.75 强制人审；LLM 失败回落词面启发（结果标注 `engine: deepseek|heuristic`）；
物化仅发生在人工批准后，且拒写 ISSUED 包。

## 10. 多域适配

| 不变（骨架） | 可变（内容） |
|---|---|
| O1–O6 语法、校验、评分 | 对象/规则/场景/计划/查询/行为的具体定义 |
| 签发状态机、派生指纹 | 禁用表述（红线） |
| LLM 边界、人审门禁 | 绑定的数据源、字段 |
| 三层审计闭合 | 领域词典 |

引擎代码不含任何领域常量：`packages/aml`（反洗钱）、`packages/med`（医疗）与 `packages/tax`（税务）
只是包内容，换包即换域，引擎零修改（`core/tests/multi-domain.test.mjs` 三域证明）。

## 11. 模块地图与测试

| 模块 | 职责 | 测试 |
|---|---|---|
| `core/src/types.ts` `ids.ts` | 模型类型；ID 与属性引用语法 | — |
| `core/src/store.ts` | 包存储、签发状态机、fork、导入导出 | `tests/store.test.mjs` |
| `core/src/validate.ts` | 校验全规则 + 质量分 | `tests/validate.test.mjs` |
| `core/src/derive.ts` `loadgate.ts` | 派生链、manifest 指纹、加载门禁 | `tests/derive.test.mjs` |
| `core/src/rules.ts` | 表达式求值、排除→打分 | `tests/scenario.test.mjs` |
| `core/src/scenario.ts` `audit.ts` | 场景派发、三层审计、禁语扫描 | `tests/scenario.test.mjs` |
| `core/src/runstore.ts` | RunRecord 运行留痕、两轮对比、审计归档（`workspace/runs/`） | `tests/runstore.test.mjs` |
| `core/src/knowledge.ts` `llm.ts` | 七类原料解析、人审队列、物化、对话草案与骨架门 | `tests/knowledge.test.mjs` |
| `core/src/graph.ts` | 图谱构建（画布数据源）与 issue 节点定位；场景 refs 入图（缺省=全部）；规则可选 `featureSources` 画 feature→O1 边 | `tests/graph.test.mjs` |
| `core/src/cli.ts` | `dsh-onto package/validate/derive/gate/run/runs/knowledge` | — |
| `backend/` | dsh-onto* wire 服务 + agent 工具/skill 面（`run_scenario` 等 17 工具、SKL provider） | `tests/agent-*.test.mjs` `tests/model-face.test.mjs` |
| `workbench/` | Web UI 五段任务流（+ 专家视图九 tab） | — |
