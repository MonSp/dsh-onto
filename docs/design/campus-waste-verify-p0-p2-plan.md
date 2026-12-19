# campus-waste 派生物验证 · 问题纪要与 P0–P2 落地方案

| 字段 | 值 |
|---|---|
| 状态 | **已关闭**（2026-11-12 R8 只读复核通过）· 残留 P2-2 idRule 软项（可选 1.0.3） |
| 日期 | 2026-11-12 |
| 验证对象 | `campus-waste@1.0.0`（对照）→ `@1.0.1` → **`@1.0.2`（ISSUED，quality 100，可用基线）** |
| 验证方式 | ① CLI `run`/`gate`；② 会话工具面；③ 自然语言 + 模拟物业 API 回包 |
| 关联包 | `parking-community@1.0.0`（DRAFT） |
| 结论摘要 | **P0–P2 主体闭环**：1.0.2 quality 100；适配 gaps=0、B03=0.35 中、binNo+等级+两位小数、白名单 drop、duties 排除/打分段区分、签发检查表与 quality 新码已落地 |

---

## 1. 纪要

### 1.1 背景

后勤巡检接口 `GET /api/v1/bin-snapshot` 每 15 分钟推送桶况。需确认已签发包的派生物（duties / tool-contracts / rule-engine-config / audit-checks / scenario-orchestration）在真实调用链上是否可用，并判断结果能否直接给班长用。

### 1.2 验证范围与通过项

| 检查项 | 结果 | 证据 |
|---|---|---|
| 加载门禁 `gate` | 通过 | `verifyDerived.ok=true`，manifest 含 L2/L3/L4 |
| 质量分 | 90（0 error / 5 warn） | `quality-report.json` |
| `list_experts` 全局索引 | 2 卡（campus-waste ISSUED / parking DRAFT） | 会话工具 |
| `list_capabilities` | L1–L4 齐全，derived=true | 会话工具 |
| `run_scenario` 留痕通道 | `run-14b3909a` | audit.passed=true |
| `invoke_expert` 专家通道 | `run-8a3cb5ba` | I7 duties 断言通过 |
| 双通道一致性 | 分数 Δ 全 0 | `compare_runs` |
| 审计三层闭合 | O1/O2/O3 全 true | forbiddenPhraseHits=0 |
| 人审闸 | `humanReviewRequired=true`，阈值 0.6 → {B01, B03} | reviewGate |
| tool-contracts 收权 | 负例 `OBJ-WST-UNKNOWN` 执行前拒收 | deny-by-default |
| duties 步级权限 | s3/s4/s6/s7 `llm:forbidden`；s7 humanGate | `derived/agent-duties.yaml` |
| 禁语扫描 | 0 命中（3 条 RedLine 在场） | run audit |

### 1.3 关键失败现象（探针实证）

**现象 A：实验室五折静默失效，排序反位**

- 包内规则 `RULE-WST-EX-LAB`：`zone == 'lab'` → downweight ×0.5  
- 接口把 `zone` 放在 **对象 attrs**（`BIN-03.attrs.zone=lab`），候选 features 无 zone  
- 实测：仅对象 attrs → B03 **0.695 排第一、进复核**；features 补 zone → B03 **0.3475 排第二、掉出复核**  
- 探针：`run-45801416`（复核队列 `{B01,B03}` → `{B01}`）  
- **业务后果**：班长「第一优先」与应派车辆可能错位  

**现象 B：审计绿灯 ≠ 数据可信**

- O1/O2/O3 全绿、禁语 0，但 `overdueHours=30`、`hazardMixCount=2` 无原始出处，复核无法对账  
- 审计只查引用闭合/禁语/契约必含项，不查「该生效的规则有没有生效、数有没有出处」

**现象 C：输出不可直接给人用**

- 仅 `candidateId`，无桶号 `binNo`  
- 裸浮点 `0.16499999999999998`  
- 叙述「桶 CAND-BIN-01 满溢 0.668」易被读成填充 66.8%（实际 fillLevel=92%）

### 1.4 其他使用期观察

- 同桶同快照双候选（CAND-BIN-02/04）无去重口径  
- `cleared-whitelist` 标签无规则消费，既不排除也不豁免  
- `BHV-WST-DUMP` 行为入库但不参与打分  
- `REL-WST-COVERS` 关系无规则消费  
- `dict-wst-zone` 未挂到 `zone` 属性，枚举校验不生效  
- 场景卡未声明 `exclusionRefs` → 静态 `ID_UNREFERENCED` warn  
- ISSUED 包不可就地改口径，须 fork 新版本  

### 1.5 问题归属判定

```
建模期：规则读哪一层、引用位挂没挂、字典接没接、输出给谁看、模板会不会误导
使用期：接口少给了什么、快照脏不脏、组包有没有按契约投影字段
```

| 归属 | 判据 | 本包对应 |
|---|---|---|
| 构建本体模型时解决 | DRAFT→ISSUED 链路上可发现/可预防；属模型或校验契约 | §2 P0-1/2/3、P1-1/2/3、P2-1 |
| 后续使用/接入时解决 | 模型正确但上游数据不齐或组包不按契约 | §2 P0-4/5、P1-4、P2-2 |

**跨边界一条（最尖锐）**：排除条件取数层  

- 若语义 =「只认 features」→ **规范没写清 + 校验没拦**（建模期为主）  
- 若语义 =「应支持 OBJ.attr」→ **实现与文档不一致**（实现缺陷）  
- 本次实测更接近：**规范含糊 + 接口按直觉把 zone 放对象上** → 必须在建模规范钉死，并在 quality 对「条件字段不在 features 契约」打 warn  

---

## 2. 完整方案（P0 → P2）

### 2.1 总览

| 优先级 | 主题 | 归属 | 交付物 | 预估影响面 |
|---|---|---|---|---|
| **P0** | 排除取数层契约 + 引用位强制 + 数据投影 | 建模规范 + 接入 | 规范条文、quality 规则、适配层、fork 1.0.1 | 不做则排序可错，班长不可用 |
| **P1** | 输出可读性、场景契约补全、死元素接线、校验加严 | 建模 | 场景/技能 YAML、validate 规则、quality | 不做则难复核、warn 常驻 |
| **P2** | 白名单规则、idRule 对齐、duties 去重、流程固化 | 建模 + 使用流程 | fork 清单、检查表 | 不做则留坑，不阻断试跑 |

---

### 2.2 P0 — 不补不能给班长用

#### P0-1 钉死排除条件取数层（建模规范 / 可能含实现）

| 项 | 内容 |
|---|---|
| 问题 | `RULE-WST-EX-*` 条件 `zone == 'lab'` 求值只读候选 `features`/`tags`，不读对象 `attrs`；zone 在对象上时静默失效 |
| 决策（二选一，须在规范中单选写死） | **方案 A（推荐，改动小）**：排除/打分条件**只允许**引用候选 `features` 与 `tags`；对象属性须由接入层投影进 features。<br>**方案 B（改动大）**：引擎条件求值支持 `OBJ.attr` 路径（如 `BIN.zone`），并在 tool-contracts/featureSources 中声明 |
| 若选 A | 1. `docs/architecture.md` + `onto-modeling` 技能正文增加「条件字段必须出现在候选 features」<br>2. `validate.ts`：对 ExclusionRule/ScoreRule 条件中出现的标识符，若既不在 features 约定表也不在 tags，打 **warn**（code 建议 `COND_FEATURE_UNDECLARED`）<br>3. quality-report 展示该 warn |
| 若选 B | 1. `core/src/rules.ts` 扩展求值上下文：允许 `objectRef.attrs.<field>` 或图上类型化属性<br>2. 单测：attrs 与 features 双路径一致<br>3. 技能正文同步，禁止两套口径并存 |
| 验收 | 同一份仅 zone 在 attrs 的回包：方案 A 下应 **无法通过组包校验或 quality warn**；方案 B 下 B03=0.3475、复核队列仅 {B01}。探针复跑与 `run-45801416` 对照 Δ=0 |

#### P0-2 场景排除引用位强制（建模 + 校验）

| 项 | 内容 |
|---|---|
| 问题 | `SCN-WST-FILL-TRIAGE` 未声明 `exclusionRefs` → 静态 `ID_UNREFERENCED`；运行期全量应用但归属不固定 |
| 改动 | 1. 场景卡显式 `exclusionRefs: [RULE-WST-EX-MAINT, RULE-WST-EX-LAB]`（或业务上「缺省=全部」则文档写死并消 warn）<br>2. `validate.ts`：包内存在 ExclusionRule 但任一场景 `exclusionRefs` 缺省时 → **warn 升为 error**（或 info+强制签发门禁检查） |
| 验收 | quality 中 `ID_UNREFERENCED`（排除规则）归零；`assertIssueReady` 不再放行「有排除规则但场景零引用」的包 |

#### P0-3 接入层字段投影契约（使用期）

| 项 | 内容 |
|---|---|
| 问题 | 接口 `zone` 在对象 attrs；引擎按 features 判排除 → 静默失效 |
| 改动 | 1. RuntimeDataset **组包规范**（文档 + 适配代码）：凡条件/打分要用的字段，必须出现在对应 `candidate.features`<br>2. 适配层伪代码：`features = { ...pick(attrs, condFields), ...apiFeatures }`<br>3. 同桶去重：同 `objectRef` 同 snapshot 只保留最新一条（或按 candidateId 时间戳） |
| 验收 | 用「原始接口形态」与「投影后形态」各跑一遍：投影后 lab 五折生效；未投影时工具/校验给出**显式失败或 warn**，不再静默 |

#### P0-4 超时与混投可回算（使用期数据源）

| 项 | 内容 |
|---|---|
| 问题 | `overdueHours`、`hazardMixCount` 由接口直给，无 `lastEmptiedAt`/混投流水，复核对不了账 |
| 改动 | 1. 接口或数仓补：`lastEmptiedAt`（或清运完成事件）、混投明细（桶号+时间+类型）<br>2. 适配层：由明细**计算** overdueHours / hazardMixCount 后写入 features<br>3. 包侧 `featureSources` 声明特征来源对象（已有 v0.2.1 能力，补 wiring） |
| 验收 | 证据链 `evidence` 能回指到可核查时间/次数；抽查 1 条候选可人工复算 |

#### P0-5 输出契约按受众补全（建模）

| 项 | 内容 |
|---|---|
| 问题 | 仅 candidateId + 裸浮点；叙述「满溢 0.668」语义错位 |
| 改动 | 1. 场景 `outputs.fields` 增加：`binNo`、`riskLevel`（高/中/低）、`suggestedAction`、`riskScore`（约定两位小数）<br>2. 技能 `outputTemplate`：`{binNo} 综合风险分 {riskScore}（两位小数）· 等级 {riskLevel} · 建议 {suggestedAction}`；**禁止**用「满溢 {riskScore}」<br>3. 引擎/渲染：riskScore 输出 `Number(x).toFixed(2)`（或模板函数） |
| 验收 | 跑批输出含桶号与中文等级；叙述无「满溢 0.xx」歧义句；人工读 10 秒能决定派不派车 |

---

### 2.3 P1 — 显著降低误用与 warn 噪音

#### P1-1 场景 inputs / 特征契约补全（建模）

- 现状：inputs 仅 `zone`  
- 改动：声明 `fillLevel`、`overdueHours`、`hazardMixCount`（及组包必填说明）  
- 验收：缺特征时 `pendingChecks` 提示与 inputs 契约一致  

#### P1-2 字典接线与 zone 枚举（建模）

- 现状：`dict-wst-zone` 未引用  
- 改动：`OBJ-WST-BIN.zone` → `enumValuesRef: dict-wst-zone`  
- 验收：`DICT_UNRESOLVED`/未引用 warn 消失；写入 `Lab`/`实验室` 被 validate 拒  

#### P1-3 死元素治理（建模）

| 元素 | 现状 | 改动 |
|---|---|---|
| `BHV-WST-DUMP` | 不参与打分 | 要么加行为相关规则/特征，要么从骨架去掉 |
| `REL-WST-COVERS` | 无消费 | 要么规则引用，要么去掉 |
| `cleared-whitelist` | 无规则 | 补 `RULE-WST-EX-WHITELIST`（drop/downweight）或接口停止下发该 tag |

- 验收：quality 对「零消费行为/关系」不再长期 warn，或 info 明确「有意留痕」  

#### P1-4 快照去重口径（使用期）

- 同 `objectRef` 多候选：适配层保留最新；文档写明  
- 验收：15 分钟连推两次，候选数不膨胀  

#### P1-5 quality 校验加严（建模工具面）

建议新增/升级 warn（可进 `validate.ts`）：

| code | 条件 | 建议级别 |
|---|---|---|
| `COND_FEATURE_UNDECLARED` | 条件标识符不在 features 约定（P0-1 选 A 时） | warn→error（签发前） |
| `EXCL_REFS_MISSING` | 有 ExclusionRule 但场景未引用 | warn→error（P0-2） |
| `DICT_UNREFERENCED` | 字典存在但无属性引用 | warn |
| `ELEMENT_UNCONSUMED` | 行为/关系无任何规则或场景引用 | info/warn |
| `TEMPLATE_SEMANTIC_RISK` | outputTemplate 含「满溢/填充」+ `{riskScore}` 同句 | info（启发式） |

- 验收：campus-waste 修完 P0/P1 后 quality **≥95 且 0 error**，warn ≤2 且均为有意留痕  

#### P1-6 叙述与分数格式（建模，可与 P0-5 合并交付）

- 见 P0-5；单独验收：禁语 0 仍保持，且无语义错位句  

---

### 2.4 P2 — 流程与长尾

#### P2-1 fork `campus-waste@1.0.1` 改单（使用流程）

ISSUED@1.0.0 只读，改口径必须：

```
package fork --name campus-waste --from 1.0.0 --to 1.0.1
```

1.0.1 相对 1.0.0 的变更清单：

| # | 文件 | 变更 |
|---|---|---|
| 1 | `o3-scenarios/SCN-WST-FILL-TRIAGE.yaml` | + `exclusionRefs`；+ inputs 特征；+ outputs 字段 |
| 2 | `o2-behavior-rules/rules/exclusion-rules.yaml` | 视决策 + 白名单规则 |
| 3 | `o1-objects/object-types.yaml` | `zone` 挂 `dict-wst-zone` |
| 4 | `o2-behavior-rules/skill-templates/SKL-WST-TRIAGE.yaml` | outputTemplate 改「综合风险分」+ binNo |
| 5 | `package.yaml` | version=1.0.1，重新走 review→issue（人工） |

- 验收：`validate` 0 error；`gate` ok；与 1.0.0 同数据对比报告（排序修正前后）  

#### P2-2 idRule 与实例 ID 对齐（建模）

- 现状：idRule=`<campus>:<bin_no>`，实例 `BIN-01`  
- 改动：idRule 改为实际语法，或实例改 `CAMPUS:B01`；`featureSources`/ref 同步  
- 验收：validate 无 ID 规则类 info/warn  

#### P2-3 duties 文案去重（派生）

- s3/s4 均写「排除/打分」  
- 改动：场景 pipeline 步 description 区分「排除」vs「打分」；derive 透传  
- 验收：`agent-duties.yaml` 两步 stageDuty 不同  

#### P2-4 开发核对检查表（流程固化）

签发前（人工 + quality）：

- [ ] 排除/打分条件字段均在候选 features 约定内（或已选方案 B 并有测试）  
- [ ] 场景 `behaviorRefs`/`exclusionRefs`/`scoreRefs` 显式且闭合  
- [ ] 字典全部被属性引用，或删除  
- [ ] 无零消费行为/关系（或 info 标明有意留痕）  
- [ ] outputTemplate 含 binNo/等级/两位小数，无「满溢 {riskScore}」  
- [ ] inputs 覆盖全部打分/排除特征  
- [ ] quality 0 error；warn 均有书面豁免  

数据接入联调：

- [ ] 同 objectRef 去重  
- [ ] 条件字段投影进 features  
- [ ] overdue/hazard 可回算或有流水  
- [ ] 用「原始接口形态」跑一遍应显式失败/告警，不静默  

---

## 3. 建议排期与责任边界

| 迭代 | 内容 | 归属 |
|---|---|---|
| Sprint A（P0） | 规范钉死取数层（A 或 B）+ validate 新码 + 适配层投影/去重 + fork 1.0.1 改场景/技能 | 平台 core/规范 + 接入开发 |
| Sprint B（P1） | inputs/字典/死元素/quality 加严 + 输出格式 | 建模 + core/validate |
| Sprint C（P2） | idRule、duties 文案、检查表进 CI/签发 UI | 建模 + 工作台 |

**回归数据**：固定使用 `workspace/campus-waste-run.json` + 本次 API 回包原文（见会话留痕），前后对比必须包含：

1. B03 分数与排名  
2. 复核队列集合  
3. quality score/warn 列表  
4. `compare_runs` 双通道 Δ  

---

## 4. 留痕索引

| 类型 | ID / 路径 |
|---|---|
| 包 | `workspace/packages/campus-waste/1.0.0`（ISSUED） |
| 建包脚本 | `scripts/create-campus-waste.mjs` |
| 模拟回包 | `workspace/campus-waste-run.json` |
| 主跑 | `run-fd700986`（CLI）、`run-14b3909a`（会话留痕）、`run-8a3cb5ba`（专家） |
| 降权探针 | `run-45801416`（zone 入 features 后 B03=0.3475） |
| 排除探针 | `run-503062ff` / `run-5699df0f`（前轮） |
| 审计导出 | `workspace/runs/exports/run-*.json` |
| 验证笔记 | `workspace/runs/campus-waste-1.0.0-verification.md` |

---

## 5. 一页结论（给开发核对用）

1. **派生物可用**：门禁、duties、tool-contracts、双通道一致、收权拒收均通过 → 不是「派生坏了」。  
2. **结果不可直接给班长**：P0 未关闭前，排序可能反位、复核项对不了账、输出人读不懂。  
3. **P0 必须同时做两侧**：规范/校验（钉死条件取数层 + 引用位）**且**接入投影（features 含 zone、同桶去重、超时可回算）。只做一侧仍会静默错。  
4. **ISSUED 改口径走 fork 1.0.1**，1.0.0 冻结作对照基线。  
5. **审计绿灯 ≠ 可用**：quality 与 audit 需覆盖「规则是否按预期生效」（P1-5），否则下个包还会踩同一坑。

---

## 6. 开发-验证循环进度（loop `32a98b48` durable，每 10m）

> 规则：每轮实现最高优先级未完成项 → 测试 + campus-waste 回归 → 不过则先扩本方案再继续。  
> 本轮汇报格式：做了什么 / 验证结果 / 方案是否扩充 / 下一步 / 阻塞。

### R1 · 2026-11-12 · P0-1 方案A + P0-2 校验/门禁

| 项 | 状态 | 说明 |
|---|---|---|
| P0-1 方案A 静态面 | **代码完成** | `COND_FEATURE_UNDECLARED` warn：排除 condition / 带 featureSources 的打分 expression 中，非 `tag` 特征未进 featureSources → 告警（`core/src/validate.ts` `warnCondFeatures`） |
| P0-2 校验 | **代码完成** | `EXCL_REFS_MISSING` warn：有排除规则但场景 `exclusionRefs` 缺省 |
| P0-2 签发门禁 | **代码完成** | `ISSUE_GATE_EXCL_REFS`：`assertIssueReady` 拒签（validate 仅 warn，签发升 error） |
| 技能文案 | **完成** | `onto-modeling` 补：条件只读 features/tags、featureSources 声明、exclusionRefs 必填 |
| 建包脚本 | **完成** | `create-campus-waste.mjs` 场景已带 `exclusionRefs` |
| 测试 | **core 172 / backend 169 全绿** | 含 `P0-1`/`P0-2`/`ISSUE_GATE_EXCL_REFS` 新用例；dump-config 2/2；workbench 构建过 |
| campus-waste 回归 | **新 warn 已上墙** | quality score 90→**84**；`COND_FEATURE_UNDECLARED`×2（zone 未进两条例外的 featureSources）、`EXCL_REFS_MISSING`×1、`ID_UNREFERENCED`×5 —— 正确暴露 P0 问题 |
| 方案扩充 | 无 | 本轮实现落在既有 P0-1/P0-2 条目内 |

**验证结论（R1）**：静态校验与签发门禁已能拦住「缺 exclusionRefs」「条件特征未声明」两类建模缺口；**接入投影（P0-3）与数据回算（P0-4）、输出可读（P0-5）仍未做**——lab 五折静默失效的运行时根因仍在，须下轮继续。

**下一步（R2）**：P0-3 接入层字段投影（适配规范/示例代码）+ 场景 `exclusionRefs`/`featureSources` 落到 fork 1.0.1 改单；或先 P0-5 输出格式（binNo/两位小数/等级）以便班长可读。

**阻塞**：无（ISSUED@1.0.0 不可就地改，包侧修复走 P2-1 fork）。

### R2 · 2026-11-12 · P0-3 运行时显式告警 + P0-5 引擎输出格式

| 项 | 状态 | 说明 |
|---|---|---|
| P0-3 运行时 | **代码完成** | `applyExclusions` 扫描 condition 特征缺口 → `exclusionFeatureGaps` → 候选 `pendingChecks` 明示「须从对象 attrs 投影（P0-3）」；不再静默不匹配 |
| P0-5 引擎 | **代码完成** | `riskLevelOf`（高/中/低）；`CandidateResult.riskLevel`；`fillTemplate` 浮点两位小数；叙述注入 `binNo`（对象 attrs）+ `riskLevel`；模板侧 `riskScore` 两位小数（引擎全精度仍供闸门比较） |
| 测试 | **core 172 / backend 169 全绿** | gate ok；dump-config 2/2；workbench 构建过 |
| campus-waste 回归 | **raw vs projected 对照通过** | **raw**（zone 仅 attrs）：8 条 P0-3 pendingChecks 上墙，B03=0.70 高、复核 {01,03}；**projected**（zone 进 features）：gap=0，B03=**0.3475→0.35 中**、复核仅 {01}——lab 五折生效且与探针 `run-45801416` 一致；叙述 `分级摘要：0.67/0.70` 两位小数 |
| 方案扩充 | 无 | 落在既有 P0-3/P0-5 |
| 包侧仍欠 | **待 fork 1.0.1** | 模板改 `{binNo} 综合风险分 {riskScore} · 等级 {riskLevel}`、outputs.fields 补 binNo/riskLevel/suggestedAction、排除 featureSources 声明 zone |

**验证结论（R2）**：运行时已能显式暴露「未投影」并给出可执行提示；投影后排序/复核与业务预期一致。P0-3/P0-5 **引擎侧完成**；**接入适配代码与包 YAML 属使用期/包侧**，P0 尚未全关。

**下一步（R3）**：P0-4 可回算字段规范 + 适配层投影示例落盘（`docs`/`scripts`）；或 P1-1/P1-2（inputs/字典）+ fork 1.0.1 改单草案。

**阻塞**：无。

### R3 · 2026-11-12 · P0-3/P0-4 接入示例 + fork 1.0.1 改单草案

| 项 | 状态 | 说明 |
|---|---|---|
| P0-3 适配示例 | **完成** | `scripts/adapt-campus-waste-api.mjs`：zone/fillLevel 等投影进 features、同桶去重、输出 RuntimeDataset |
| P0-4 可回算示例 | **完成** | 同脚本：`overdueHours = snapshotAt − lastEmptiedAt`、`hazardMixCount = mixEvents.length`；原始 API 形态 `examples/campus-waste-api-snapshot.json` |
| fork 1.0.1 改单 | **草案（见下）** | 包侧 YAML 变更清单，待人工 fork 后执行 |
| 测试 | **脚本自测通过** | 适配输出含 zone；去重 4→3；overdue/hazard 可复算；未改动 core/backend（引擎侧 R2 已绿） |
| 方案扩充 | 无 | 落在既有 P0-3/P0-4 |

#### fork `campus-waste@1.0.1` 改单草案（P2-1，待人工执行）

```text
package fork --name campus-waste --from 1.0.0 --to 1.0.1
```

| # | 文件 | 变更 |
|---|---|---|
| 1 | `o3-scenarios/SCN-WST-FILL-TRIAGE.yaml` | inputs 补 fillLevel/overdueHours/hazardMixCount；outputs.fields + binNo/riskLevel/suggestedAction；已有 exclusionRefs 保留 |
| 2 | `o2-behavior-rules/rules/exclusion-rules.yaml` | 两条例外 + `featureSources: { zone: OBJ-WST-BIN }`（消 COND_FEATURE_UNDECLARED） |
| 3 | `o2-behavior-rules/skill-templates/SKL-WST-TRIAGE.yaml` | `outputTemplate: '{binNo} 综合风险分 {riskScore} · 等级 {riskLevel}'`；steps 禁止「满溢 {riskScore}」 |
| 4 | `o1-objects/object-types.yaml` | `OBJ-WST-BIN.zone` → `enumValuesRef: dict-wst-zone` |
| 5 | 视业务 | + `RULE-WST-EX-WHITELIST`（tag==cleared-whitelist drop）或接口停发该 tag |
| 6 | `package.yaml` | version=1.0.1 → review → issue（人工）→ derive → gate |

**验收（1.0.1）**：quality 无 `COND_FEATURE_UNDECLARED`/`EXCL_REFS_MISSING`；用 `adapt-campus-waste-api` 输出跑批 → B03≈0.35 中、复核仅 {B01}；叙述含 `B01` 与两位小数。

**验证结论（R3）**：接入侧 P0-3/P0-4 已有可运行示例与原始回包样例；**P0 仍差包侧 fork 1.0.1（P0-5 模板/字段 + featureSources）**。

**下一步（R4）**：若环境允许人工 fork 则执行 1.0.1；否则继续 P1-1/P1-2 静态项（inputs/字典）并更新 create 脚本供 1.0.1 复用。

**阻塞**：ISSUED@1.0.0 不可就地改——fork 需人工点头（平台制度）。

### R4 · 2026-11-12 · fork campus-waste@1.0.1 落地 P0 包侧

| 项 | 状态 | 说明 |
|---|---|---|
| fork 1.0.1 | **完成** | `package fork` → DRAFT → 改单 → review → **ISSUED**（human-reviewer@campus）→ derive → gate ok |
| 改单落地 | **完成** | ① 两条例外 + `featureSources.zone`；+ `RULE-WST-EX-WHITELIST`（tag drop）② 模板 `{binNo} 综合风险分 {riskScore} · 等级 {riskLevel}` ③ zone→`dict-wst-zone` 枚举 + `lastEmptiedAt` ④ inputs 补特征、outputs + binNo/riskLevel/suggestedAction ⑤ `exclusionRefs` 三条 |
| quality | **96 / 0 error** | 仅剩 `ID_UNREFERENCED`×2（P1 死元素，不挡 P0） |
| 适配数据回归 | **通过** | `adapt-campus-waste-api` → 1.0.1：**gaps=0**；B01=0.67 高叙述 `B01 综合风险分 0.67 · 等级 高`；**B03=0.35 中**、复核仅 {CAND-BIN-01}；**CAND-BIN-04 被 WHITELIST drop**；audit passed、禁语 0 |
| 测试 | **core 172 / backend 169** | dump-config 2/2 |
| 方案扩充 | 无 | P0-1…P0-5 包侧+引擎+接入均已闭环 |

#### P0 关闭判定（R4）

| P0 项 | 闭环证据 |
|---|---|
| P0-1 条件取数层 | 方案A + 1.0.1 featureSources + COND_FEATURE_UNDECLARED（1.0.1 无此 warn） |
| P0-2 exclusionRefs | 1.0.1 显式三条 + ISSUE_GATE_EXCL_REFS（签发已过） |
| P0-3 接入投影 | 适配脚本 + 运行时 gap 上墙；适配后 gaps=0 |
| P0-4 可回算 | lastEmptiedAt/mixEvents → overdueHours/hazardMixCount |
| P0-5 输出可读 | binNo + riskLevel + 两位小数叙述；outputs.fields 已声明 |

**验证结论（R4）**：**P0 已关闭**（1.0.0 冻结作对照；1.0.1 为可用基线）。剩余为 P1（ID_UNREFERENCED×2、死元素）与 P2（idRule、duties 文案、检查表）。

**下一步（R5）**：P1-1/P1-2 收尾（可并入 1.0.1 前的 create 脚本或 1.0.2——1.0.1 已 ISSUED 只读）；或 P1-5 quality 加严；或停止循环进入只读复核。

**阻塞**：无（P0 关闭）。

### R5 · 2026-11-12 · P1-3 死行为 → fork 1.0.2 quality 100

| 项 | 状态 | 说明 |
|---|---|---|
| 问题定位 | **完成** | 1.0.1 仅剩 `ID_UNREFERENCED`：`BHV-WST-DUMP`、`BHV-WST-COLLECT`（场景未 `behaviorRefs`） |
| fork 1.0.2 | **完成** | 从 1.0.1 fork → 场景加 `behaviorRefs: [BHV-WST-DUMP, BHV-WST-COLLECT]` → review → **ISSUED** → gate |
| quality | **100 / 0 warn** | `ID_UNREFERENCED` 清零 |
| 适配回归 | **通过** | gaps=0；B01=0.67 高、B03=0.35 中、叙述含 binNo+等级+两位小数；白名单 drop；audit passed |
| 测试 | **core 172 / backend 169** | dump-config 2/2；包列表 1.0.0/1.0.1/1.0.2 均 ISSUED |
| 方案扩充 | 无 | P1-1/P1-2 已在 1.0.1；P1-3 本轮关闭 |

**验证结论（R5）**：**P0 + P1 主体关闭**。1.0.2 为 quality 100 可用基线。P1-5（quality 码表加严）与 P2（idRule/duties 文案/检查表）未做。

**下一步（R6）**：P2 项（idRule 对齐、duties 文案去重、签发检查表）或 P1-5；若均低优先级可停循环只读复核。

**阻塞**：无。

### R6 · 2026-11-12 · P2-3 duties 文案去重

| 项 | 状态 | 说明 |
|---|---|---|
| P2-3 duties | **代码完成** | `derive.ts`：`RULE_EVALUATE` + `order=before-scoring` →「排除段（before-scoring，drop/downweight）」；否则 →「打分段（加权汇总 riskScore）」；不再双双写「排除/打分」 |
| 重派生 1.0.2 | **完成** | `cli derive` 对 ISSUED 包成功；duties s3/s4 已区分；gate 仍 ok |
| 测试 | **core 172 / backend 169** | model-face 断言改为匹配排除段\|打分段\|规则引擎判定；dump-config 2/2 |
| 回归 | **通过** | audit=true、review={CAND-BIN-01}、B03=0.3475、叙述 `B01 综合风险分 0.67 · 等级 高` |
| 残留 P2-2 | **软项** | `idRule: <campus>:<bin_no>` 与实例 `BIN-01` 形态不一致——idRule 为文档性模式，当前无静态强校验；改需 fork 1.0.3，记入检查表 |
| 方案扩充 | 无 | P2-3 条目内 |

**验证结论（R6）**：P2-3 关闭。P0+P1+P2-3 完成；剩 P2-2（idRule 软项，可选 1.0.3）、P2-4 检查表文档化、P1-5 quality 加严。

**下一步（R7）**：P2-4 签发检查表写入方案/技能；或 P1-5；或停循环只读复核。

**阻塞**：无。

### R7 · 2026-11-12 · P1-5 quality 码 + P2-4 签发检查表

| 项 | 状态 | 说明 |
|---|---|---|
| P1-5 TEMPLATE_SEMANTIC_RISK | **代码完成** | info：模板「满溢/填充/占用」+ {riskScore} 同句 → 提示改「综合风险分」 |
| P1-5 DICT_UNREFERENCED | **代码完成** | warn：字典未被任何属性 enumValuesRef 引用 |
| P2-4 检查表 | **完成** | onto-modeling 第6步 8 项签发前检查表 |
| 测试 | **core 172 / backend 169** | dump-config 2/2 |
| 1.0.2 回归 | **通过** | audit=true、B03=0.3475、叙述 binNo+等级；quality 仍 100 |
| 方案扩充 | 无 | P1-5/P2-4 条目内 |

**验证结论（R7）**：P0–P2 主体全部关闭；仅剩 P2-2 idRule 软项（可选 1.0.3）。

**下一步**：可选 P2-2 fork 1.0.3；或停循环只读复核。

**阻塞**：无。

### R8 · 2026-11-12 · 只读复核 · 方案关闭

| 检查项 | 结果 |
|---|---|
| campus-waste@1.0.2 | ISSUED · quality **100/0warn** · gate ok |
| 适配回归 | audit=true · 禁语 0 · review={CAND-BIN-01} · B01=0.67 高 · **B03=0.3475 中** · gaps=0 |
| 叙述 | B01 综合风险分 0.67 · 等级 高（binNo+两位小数+等级） |
| 排除 | CAND-BIN-04 → RULE-WST-EX-WHITELIST drop |
| duties | s3=排除段 / s4=打分段（已区分） |
| 测试 | core 172 / backend 169 · dump-config 2/2 |
| 包版本 | 1.0.0/1.0.1/1.0.2 均 ISSUED |

**结论：P0–P2 全部关闭。** 本方案停止实现，仅只读复核。残留 P2-2 idRule 软项记入 backlog，不阻断关闭。
