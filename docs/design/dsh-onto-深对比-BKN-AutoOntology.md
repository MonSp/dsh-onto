# dsh-onto 深对比：BKN Foundry × NVIDIA Auto Ontology（二轮）

> 材料：`D:\trunk\onto\bkn-foundry`、`D:\trunk\onto\auto-ontology` 全库深读（2026-12-07，
> 逐条结论附文件出处）；对照 dsh-onto 现状（P0 落地后基线，core 391 / backend 346）。
> 定位：首轮四方对比（见《dsh-onto-本体吸收清单》）之后的二轮**特性级**深比——
> 不再泛比理念，逐个机制给出"吸收 / 不吸收 / 只借设计"的判断，直接回写吸收清单。
> 许可前提：**BKN Foundry 只借设计不抄代码**（`LICENSE-OPENBKN.txt` 附加条件：不得绕过
> entitlement、不得白标/多租户托管）；**Auto Ontology 是 Apache-2.0**，可参考实现（保留版权头）。

## 〇、一句话画像

| | 立身之本 | 最强项 | 与 dsh-onto 的方法论分歧 |
|---|---|---|---|
| BKN Foundry | 本体驱动业务知识网络平台的**技术底座**（纯后台框架） | 评测工程（平台级 Eval 工作区 + 四张消融表）、三级检索（上下文工程）、属性级四档权限 | 规则=行动触发条件/影响契约，**没有打分判定引擎**；"场景"不是一等公民 |
| Auto Ontology | 数据仓 catalog → 语义层**自动生成** + agent 问答 | 可答性预检（coverage）、认证 UX、skill 生态治理、PII 值级抑制 | "rule"=打标规则，**无判定/打分引擎**；认证是审阅标记非门禁 |
| dsh-onto | 业务本体建模 + **判定在规则引擎、认定在人工** + 治理闭环 | 签发状态机、派生防漂移、审计包、禁语红线、场景派发可复现 | —（人工建模路线，不走自动编译） |

三家只有 dsh-onto 有"打分规则引擎 + 签发 + 审计包"闭环；两家强在 dsh-onto 薄弱的
**评测工程、可答性预检细节、权限细化、skill 治理**——正是吸收清单 P0 三项与 P1-4 的靶区。

## 一、建模语言与本体表达

- **BKN Lang**（`adp\bkn\bkn-backend\server\bkn-specification\SPECIFICATION.md`，规范 3.0.0）：
  `.bkn` = YAML frontmatter + Markdown 表格；元素为 object_type / relation_type / action_type /
  risk_type / concept_group / object_metric / value_type / capabilities（Skill/工具箱/MCP 挂载声明）。
  多视角差异点：**事件类**（`kinds` 含 `event` 的对象类，"每个对象是事件账本中的一条事件"）
  与行动类的 Trigger Condition / Impact Contracts（规则→动作→影响契约）。逻辑属性 = 只读 Cypher
  标量（0.2.2，`release-notes\0.2.2.zh.md`）。查询面为完整 Cypher 子集编译器
  （`adp\bkn\bkn-backend\server\logics\cypher\`，含 TCK 覆盖）。
- **Auto Ontology**（`auto_ontology\dal\schema.py` "Semantic tier"）：term / column_attribute /
  sql_attribute / semantic_fk / term_families / zone / owner / tag，**全部自动生成**（catalog 摄取 +
  语义编译）。`HAS_ATTRIBUTE`（列是属性实例）与 `SEMANTIC_FK`（列引用属性）刻意分表；
  term families（`semantic\term_families.py`）按前缀孪生消歧（镜像边→Jaccard ≥0.8 孪生→证据 ≥3 确认）；
  semantic FK 多级验证（"join 两列返行才存推断边"+ 巧合守卫，`semantic\semantic_fk.py`）。
- **dsh-onto**：O1/O2/O3 + Claim + 场景卡六槽位派发（`core/src/types.ts`、`scenario.ts`）。

**判断**：
1. BKN 的**事件类 + 影响契约**（Trigger Condition / Impact Contracts / Affect Object）是 dsh-onto
   O3 行为建模的成熟同型物，值得对照自查 O3 是否覆盖"动作→影响→事件留账"（P2 观察，不抄实现）。
2. Auto Ontology 的 term families / semantic FK 是**自动编译的副产物**——dsh-onto 人工建模路线
   无此问题面，**不吸收**（吸收清单 P1-5 的"实体解析/归一"缺口另论，那是数据接入侧）。
3. 两家都没有"打分规则 + 排除→打分"的判定引擎，dsh-onto `rules.ts` 的"判定在规则引擎"地位
   在对比中更显稀缺——不弱化、不外移。

## 二、认证与签发（对照 P0-3）

| 维度 | Auto Ontology | dsh-onto（P0-3 落地后） |
|---|---|---|
| 粒度 | 4 布尔面：term 的 name_certified / description_certified + 每个 column/sql attribute 一个 certified（`dal\terms.py` `_certification`） | 对象/规则/模板元素级 `ElementCertification`（by/at/digest） |
| 聚合 | 三态 rollup：certified / partial / pending，**单点实现**（`dal\terms.py` 322-351） | 无聚合展示（每元素独立状态） |
| 徽章 | **可见性感知**——"徽章不得反映调用方无权看见的属性"（`_certification(table_ids)`） | 无 |
| 编辑后 | **不失效**（coalesce 保留 flag）；人写/人认证描述可把 generation_status 翻回 generated | **CERT_STALE 自动失效**（digest 绑定内容） |
| 门禁 | 无——仅 UI/搜索展示（`docs\architecture.md`："It doesn't change how the agent retrieves"） | **ISSUE_GATE_CERT**：认证制度启用后打分规则须全部认证才可签发 |
| 认证人 | UI 下拉 / REST，`catalog:edit` 或 owner group 成员 | `certifyElement` 拒 agent/llm（CERT_BY_AGENT，认定在人工） |

**判断**：dsh-onto 的"编辑即失效 + 签发门禁"治理语义显著更强（Auto Ontology skill 文本自己承认
"current model import and certification APIs do not prove atomic promotion"）。吸收两点低成本增补：
1. **三态聚合展示**（certified/partial/pending）——包/场景视角的认证进度一眼可见，纯 UI 语义；
2. **可见性感知徽章**——未授权元素不计入他人看到的认证进度（对齐 P1-4 授权切片）。
   四面粒度（name/description 分开盖章）**不吸收**——dsh-onto 元素即粒度，够用。

## 三、答前防线（对照 P0-1）

Auto Ontology 的两层预检（`mcp\auto_ontology_mcp\readiness.py`、
`retrieval\entity_coverage\`）：

1. **check_readiness**：三个廉价探测（语义层编译/活连接/catalog 已摄取）折成一个判定；
   `blockers` 与 `unverified` 分离（403 归 unverified——"可答判定带着 unverified 仍可提问"）；
   立论是"消灭看起来能用其实不能答的静默死路"。
2. **check_answerable**：LLM 抽实体 → EMBED 检索候选 → **确定性 coverage 打分**
   （`agents\coverage.py`）：距离阈值 0.75 过滤 + **值级覆盖**——"问题里的具名常量是数据里的值
   不是概念"（实体与命中列采样值全等也算覆盖，PII 列排除）；返回 `coverage: float` +
   `uncovered_entities[]` + `candidates[]`（label/attribute/term/id 按分排序）；
   **不替调用方决定反问**——"cheap pre-flight 与昂贵 ask_question 分离"，agent 自行决定澄清。
   反问话术在另一条 interactive 链（`retrieval\interactive\clarify.py`，输出 AskUserAction）。

dsh-onto `checkAnswerable`（`core/src/answerability.ts`，P0-1 落地）：纯函数确定性三轴
（inputs / featureSources / O1 覆盖度）+ 缺口建议动作（clarify / query-objects / switch-scenario）+
NEEDS_CLARIFICATION 准入闸。**确定性优于对方（无 LLM 依赖、可回放同分），但缺三样**：

**吸收（回写 P0-1 未尽事项）**：
1. **值级覆盖**：具名常量（如"XX 仓库""某账户号"）与实例属性值全等 → 计入覆盖
   （feature/object 轴的补充判定，纯函数可实现，无需 LLM）；
2. **候选清单回显**：缺口清单旁附"最接近的候选"（场景/特征/对象类型按相似度），直接当
   反问素材——比只有"缺什么"更好用；
3. **readiness 折叠**：把"连接器可达 / 数据已装载 / 包已派生过"三个廉价探针折成一个
   `ready` 判定，`unverified`（权限不可见）与 `blockers`（确实缺失）分列——挂进
   `dataStatus` 与降级矩阵（P1-6），呼应 BKN"降级路径不能清空结果"。

## 四、评测与消融（对照 P0-2）—— 本轮最大增量

### BKN：消融表 + 平台级 Eval 工作区

- **README 四张消融表**（`README.zh.md` benchmarks 节）：每张 = 单一杠杆开关 + 指标列
  （通过率 / 平均推理步数 / 平均 Token / 响应时间）。Schema 预载 100%/3.2 步/20.07K vs
  不预载 93.33%/5.8 步/38.54K（步数 −44.8%、Token −47.9%）；工具裁剪 6→3 个
  （75%→100%，42.3K→12.8K）；路径指引有/无（100%/37.82s/15,420 vs 80%~100%/53.06s/23,287）。
  跨平台 lift 表：145 题固定集（三类场景），BKN 99.31% vs Dify 96.55% / RAGFlow 86.90%。
  **注意**：问题集不在本仓（openbkn-ai/bkn-samples），仓内只有表和口径。
- **平台 Eval 存储**（`migrations\bkn-backend\mariadb\0.2.2\06-eval-tables.sql`，26 张表）：
  测试集/用例**版本 SHA-256 快照**、**加密 golden 答案**（expected_ciphertext/nonce/sha256）、
  **golden 读取审计表**（`t_bkn_eval_gold_access_audit`，每次读金标都留痕）、断言版本化、
  finding/回归、幂等 run。
- **LLM answer-judge**（`migrations\bkn-agent\mariadb\0.2.1\21-answer-judge-test-expect.sql`）：
  判定词表 `answered / cannot_answer`，按数据期望判（exists / not_exists / same_record），
  明确"**网络缺对象/属性导致无法查证 ≠ 答案错误**"。

### Auto Ontology：skill uplift 五维 + Tier 1-3

- **BENCHMARK.md**（`skills\nvidia-ontology-*\BENCHMARK.md`）：基线 = **同一任务去掉目标 skill**；
  五维（Security/Correctness/Discoverability/Effectiveness/Efficiency）各带权重与判定带
  （"PASS at 50% or above… Overall Tier 3 lift: PASS at +5 points"）；**"Lift 是诊断证据，
  不翻转门禁"**（Overall verdict 只看维度门）。示例：Correctness 53.3%→98.7%（+45.4）。
- **Token 口径**：逐 case with/without 对照，"(prompt − cached) + completion"；
  **Freshness 政策**：skill/数据集/模型/评测器/环境/评分政策任一变化即须重测。
- **evals.json**：机读断言（prompt / expected_output / assertions[] / expected_skill）。
- **check_skill_claims.py**（`dev_tools\`）：SKILL.md 里 METHOD/权限/工具名/环境变量逐条对
  OpenAPI/源码验证，CI 强制——**声明与实现漂移即测试失败**。
- 独立仓 `auto-ontology-eval`：**同一模型、固定问题集、有/无本体 accuracy lift**
  （BIRD / NeMo Gym / 自有金标 SQL）——正是吸收清单 P0-2 说"最缺的那张表"。

### 判断（回写 P0-2 未尽事项，按最小加法）

1. **消融表列口径照 BKN**：`| 配置 | 命中率 | 平均步数 | 平均 Token |`——P0-2 的
   `buildAblationTable` 已有 axis/variant 行，补步数与 token 两列（运行面已有工具调用数与
   LLM 用量可采）；README lift 表贴 BKN 形式。
2. **金标治理照 BKN 最小版**：golden 答案不进 git 明文（加密或带外）+ 读取留痕；
   answer-judge 判定词 `exists / not_exists / same_record` 正好机器化 dsh-onto 的
   "**缺数非错答**"语义（dataStatus=insufficient ≠ 错答）——比人工金标更省。
3. **评测元数据与口径照 Auto Ontology**：模型/环境/数据集 digest/评测器版本进消融表头；
   token 计法（(prompt−cached)+completion）；"lift 不翻转门禁"写进出表脚本的输出说明。
4. **声明漂移 CI**（`check_skill_claims` 模式）：工具名 ↔ `ONTOOL_NAMES` ↔ `allDescriptors`
   ↔ 工具描述 一致性断言进测试——dsh-onto 有"新工具被 guard 静默跳过""wire 方法 404"
   两条历史教训，这是把教训机制化（挂 attack-surface 不变量表纪律）。
5. **BKN 加密 golden / golden 访问审计**：先按最小版做（金标带外 + 读取留痕），完整
   Eval 工作区（26 表）属平台化远景，**不吸收**。

## 五、上下文工程与检索

- **BKN Context Loader**（`adp\context-loader\`）：三层渐进加载（schema 搜索 → 实例查询 →
  逻辑属性），MCP 标准输出；召回 kNN+BM25 RRF 融合（`config.go`）→ cross-encoder 精排
  （`semantic_instance_rerank.go`）三档 off/**shadow**/on——"shadow：照常返回融合序，
  多跑一次模型记录两序差异，用证据回答'值不值 100~400ms'"；降级路径"不能清空结果"；
  属性 ≤20/实例、值 ≤500 字符裁剪；>200 对象类只回导航壳 + 概念组收敛。
  Agent 侧 context budget：结果超限变占位符并"告知模型改小查询"。
- **Auto Ontology**：非对称 embedding 纪律（"存的行用 passage、搜的串用 query，混了不报错
  只是全变差"，`utils\embedding.py`）；rerank **单点使用**（只在 bridge-table 归属，答时不调）；
  对话检索 hybrid（图谱路由 ∪ 向量轮次，"取并集严格优于任一"）。
- **dsh-onto**：特征是结构化取数（DataQuery/featureSources），无检索管线，token 压力小
  ——维持吸收清单 P2"不建召回-精排管线"的判断。**吸收两个工程纪律**（不吸收管线）：
  1. **shadow 灰度**：改任何默认阈值/口径前先影子跑收集差异证据（对齐 attack-surface
     "全表重放"纪律，可作为 f2-matrix 的一列）；
  2. **降级不清空**：任一步失败退回输入序/原样结果，绝不把结果降成空——写进降级矩阵（P1-6）。
- BKN `/mcp-compact` 工具裁剪入口 ↔ dsh-onto 工具面已刻意收窄（`check_answerable` 等
  语义工具），**无需对标**。

## 六、权限与数据安全（对照 P1-4）

- **BKN**：属性级四档 `None / Schema / Masked / Full`（`comm-go\propertyaccess\level.go`，
  "声明序即安全序"）；行过滤谓词**下推至总数计算与分页之前**（`docs\api\knowledge-network-authorization.md`）；
  `ExplainOperation` 解释权限来源（直授 vs 角色 vs 父资源）；entitlement（部署许可）与
  authorization（调用者）**刻意分离**；Ed25519 签名最小能力令牌（`comm-go\projectiongrant`）；
  授权注册表空/坏 → **启动失败 fail-closed**。
- **Auto Ontology**：zone 多态授权（database/schema/table）+ **"None = 不限域 vs 空列表 =
  匹配一切"的区分**（`dal\users.py`："conflating the two is how an access-control bug gets written"）；
  owner group 行内授权（"admin owner 组里的 viewer 可编辑本组的行"）；**PII 全链路**：
  规则优先/LLM 保守兜底（"uncertainty must be treated as PII"）、`pii_processed` 幂等、
  用户摘标签即豁免回填、**值级抑制**（打标 PII 当刻清 value profile + 删携带采样值的语义向量，
  `semantic\pii_values.py`，含 canary 测试）。
- **dsh-onto P1-4 四个缺口的深比后修订**：
  1. **缺口 3（模型可见域裁剪）吸收 PII 值级抑制思路**：可推断越权的派生结果从进入上下文的
     当刻扣留（不只过滤最终答案）——与 agent-answer-guard 的"无运行支撑降级"互补；
  2. **缺口 1（逐实例 ACL/属性级条件）有了设计参照**：四档可见性 + 行过滤下推是成熟形状，
     "前缀匹配够用则不动"改为"按客户现场需要上，上则照四档"；
  3. **防混淆断言**：`scopeDataQuery`/`business-policy` 测试补"不限域 vs 拒一切"两态区分用例；
  4. **fail-closed 强度**：BKN"授权注册表坏即启动失败" ↔ dsh-onto 收权 deny-by-default 已同族，
     无需改。

## 七、工具面与 skill 治理

- **Auto Ontology**：MCP 只暴露语义 allow-list 8 个工具（"暴露全部 API 会主动有害——工具选择
  在那个数量级之前就退化了"，`mcp\auto_ontology_mcp\tools.py`）；**"工具描述即 prompt"**
  覆盖式手写，参数来自 OpenAPI 且 CI 漂移断言；skills 三件套带
  **runtime-contract.yaml**（workflows / artifacts / statuses / **gates**（"truncation 不支撑
  完整性主张"）/ **fail_closed_when** / **handoffs**（缺定义→management、部署问题→setup））；
  `skill.oms.sig` Sigstore 供应链签名（逐文件 sha256 + 证书链）。
- **dsh-onto**：工具面 cordis 注入 + `ONTOOL_NAMES`/`allDescriptors` 手工登记（历史教训在案）、
  agent-skills 模板影响叙述文本（P0-2 已消融）。
- **吸收**：
  1. **声明漂移 CI**（并入四-4，最高优先）；
  2. **runtime-contract 思想**：给 dsh-onto 技能/工具补"闸 / 降级 / 交接"三栏契约
     （gate=禁语与 humanReviewRequired；fail_closed=身份不可确认拒受控业务等；
     handoff=check_answerable 缺口建议动作）——形式可以是工具描述末段或技能卡字段；
  3. 供应链签名（skill.oms.sig）**P2 观察**——DSH 插件自有签发已覆盖大半场景。
- Auto Ontology 的 **answer 后置校验纪律**（`skills\nvidia-ontology-query\references\query-validation.md`）：
  fanout 检测回退、空结果探针、答案数字对账（"一个窄数字核对能抓住为另一查询写的答案"）、
  **六种证据态话术**（Observed / computed / modeled / predicted / recommended / committed
  是不同的证据状态）——dsh-onto agent-answer-guard 已有数字核验（R2），**吸收六证据态进
  口径词表**（区分"观测/计算/建模/预测/建议/承诺"，与禁语红线同族但更细）。

## 八、经验闭环与对话沉淀

- **Auto Ontology conversation graph**（`auto_ontology\conversations\` + `dal\schema.py` 457-576）：
  转写 → 节点（object/fact/preference/event/state/target/proposed/request + Timestamp 独立节点）→
  双层边（knowledge 领域关系 / semantic 陈述关系）；semantic role 闭合集含
  **supersedes / contradicts / precedes / refines / unrelated**——"unrelated 是裁决不是关系，
  存下它才不用下次再花钱走到它"；合并保守阈值（cosine 0.90，"只合并事物不合并陈述、只在
  同型内"）；检索 hybrid（图谱路由 ∪ 向量轮次）。查询历史反哺 catalog（SQL 属性建议、join 统计）。
  但**对话记忆尚未接进主答链**（`docs\conversation-retrieval-plan.md` 自注"A plan, not a built thing"）。
- **dsh-onto**：`experience.ts`（TaskSignature/ExperienceNote + 差异表 + 人审回填 + 抽象巩固）
  已进运行面，闭环比对方完整；CONVERSATION 已在七类原料中（吸收清单 P2 已注）。
- **吸收**：experience 差异表补 **supersedes/contradicts 裁决语义**（两轮经验冲突时显式裁决
  而非并存）——"unrelated/supersedes 是裁决"的洞见对经验压缩（抽象巩固）直接有用。

## 九、版本 / diff / 审计

- **BKN**：`POST /api/bkn-backend/v1/bkns/diff` 跨网络 diff（"definitions paired by type and id，
  lineage 报告重叠，fallback_by_name 配其余"，`docs\api\bkn\bkn.yaml` + `bkn-specification\bkn\differ.go`）；
  导入 mirror/overwrite 两语义（mirror"一个事务内分支恰好等于归档"）；`bkn_spec` 版本
  "其他值拒绝导入、不按猜测读取"；CHECKSUM 不一致警告继续（对象指标网络除外）。
  自认边界："分支生命周期 API 不全（创建/合并/发布/回滚）"。
- **BKN Trace**："只记录一手事实，不从最终回答反推执行信息；未记录的信息必须明确为'未记录'"
  （`bkn-trace\README.zh.md`）——与 dsh-onto "provenance 只由服务端产出"同族原则，互认即可。
- **dsh-onto 更强**：DRAFT→IN_REVIEW→ISSUED + ISSUED 只读/fork、manifest 指纹 + DERIVED_DRIFT
  拒载、审计包独立性三条件——BKN 无签发闭环、CHECKSUM 失配只警告。
- **吸收**：P2"版本 diff 视图"的配对语义照 BKN diff（按 id 配对 + lineage 重叠 + 按名 fallback）；
  BKN"版本号未知即拒绝、不猜测" ↔ dsh-onto loadgate 同族，写进防线锚点互认。

## 十、结论：吸收清单修订一览

| 吸收清单项 | 深比后动作 |
|---|---|
| P0-1 答前可答性 | 补三样：**值级覆盖**、**候选清单回显**、**readiness 三探针折叠**（blockers/unverified 分离） |
| P0-2 消融评测 | 未尽事项具体化：消融表补步数/token 列（照 BKN 口径）；金标带外+读取留痕；answer-judge `exists/not_exists/same_record` 词表；评测元数据 digest；**声明漂移 CI**（check_skill_claims 模式） |
| P0-3 元素级认证 | 增补：**三态聚合展示**（certified/partial/pending）、**可见性感知徽章**；四面粒度不吸收 |
| P1-4 授权切片 | 缺口 3 吸收 **PII 值级抑制**思路（进上下文当刻扣留派生结果）；缺口 1 设计参照四档可见性；补"不限域 vs 拒一切"防混淆断言 |
| P1-6 降级矩阵 | 补两格语义："降级不清空结果"（BKN rerank 纪律）、readiness unverified/blockers 分列 |
| P2 检索管线 | 维持不建；吸收 **shadow 灰度**纪律（改默认先影子收集证据） |
| P2 版本 diff | 配对语义照 BKN diff（id 配对 + lineage + 按名 fallback） |
| P2 经验反哺 | 差异表补 **supersedes/contradicts/unrelated 裁决语义** |
| 新增 P2 | 六证据态口径词表（观测/计算/建模/预测/建议/承诺）；runtime-contract 三栏契约（gate/fail-closed/handoff）挂技能面 |
| 明确不做（追加） | term families / semantic FK 自动编译（人工建模路线无此问题面）；完整 Eval 平台工作区（26 表级）；召回-精排管线；skill 供应链签名（P2 观察） |
