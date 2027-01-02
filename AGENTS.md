# AGENTS.md

dsh-onto 是**业务本体建模平台**（架构与规则见 [docs/architecture.md](docs/architecture.md)，自包含），
以 dsh plugin bundle 形态承载：`backend/`（@dsh-onto/backend 统一后端 wire 服务）、
`workbench/`（@dsh-onto/workbench Web UI）、`core/`（@dsh-onto/core 纯引擎库 + CLI，零 harness 依赖）、
业务插件 `apps/aml`（@dsh-aml/app 治理工作台）、`apps/tax`（@dsh-tax/app 第二域只读运行）、
只读 mock `mock-services/tax-api`、`mock-services/wst-api`（自助接入验收 API）。
示例业务本体包在 `packages/`（aml/1.0.0、med/1.0.0、tax/1.0.0、wst/1.0.0），场景样例在 `examples/`。
插件自助装配（配置只读 API → 映射预览 → 回放 → 生成插件）见 [docs/plugin-authoring.zh.md](docs/plugin-authoring.zh.md)。

## 不可违背

- **deepseek-harness 只读**：不改 `../deepseek-harness` 一行代码。harness 依赖用 **`link:`**
  指向物理路径（共享 cordis 模块实例；`file:` 会破坏 Service 身份）。
- **判定在规则引擎，认定在人工**：打分只在 `core/src/rules.ts`；输出恒 `humanReviewRequired=true`；
  知识库原料永不直写包，approved 后才物化；结论性表述只落红线禁语。
- **ISSUED 只读**：签发端点仅人工（issuedBy 不得为 agent/llm）；改须 fork 新版本。
- **派生防漂移**：manifest 指纹 + sourceDigest；手改派生物 → `DERIVED_DRIFT` 拒绝加载。
- **bundle 纪律（同 Investigator）**：全部 TypeScript + tsc 构建（`dist/` 不入库）；
  backend 只 named `apply`（禁止 default export 混用）；client 零 runtime import/export
  （classic script，React 经 factory `require`）；client `inject` 列全 `remote:dsh-onto*` 命名空间（associate 服务键冒号风格）；
  跨 bundle 只走 cordis 服务注入；文案双语内联 `ctx.locale.register`（zh/en 字典在 client.ts）。
- **新版本目录解析**：workspace `packages/<name>/<version>/`；目录键与 meta.name 不一致时
  `PackageWorkspace.versionDir` 按 meta.name 扫描回退。
- **同宿主仅一个生成插件（单 RUN 面）**：一个宿主只装一个生成业务插件；多装在 `claim()`/
  `$mount` 两层失败且**连坐整个 web boot**（先装插件也不可用——实测 boot 页「Failed to load
  plugins」）。装配不变量，非 toolview 冲突。

## 验证阶梯（改动后必跑）

> 一键串行验证（P3 批五）：根目录 `node scripts/verify-serial.mjs` 按下列顺序串行跑构建/测试/静态门禁
> （`--install` 先逐包 `pnpm install --frozen-lockfile`，`--only core` 裁剪前缀匹配步骤并含 `core:install`，
> 空值或未匹配 token 退出码 2，`--list` 列步骤）；
> 全程持有 `.build-lock` 互斥锁（`scripts/build-guard.mjs`，含 pid/host/命令；陈旧锁需人工核验后手动删除，
> 不自动清理），单包受保护构建：`node scripts/build-guard.mjs <pkg> build`。静态门禁可单跑：
> `node scripts/lint.mjs [--typecheck]`（红线/规范扫描 + 逐包 `tsc --noEmit`；硬编码中文棘轮基线
> `scripts/lint-baseline.json`）与
> `node scripts/format-check.mjs`（.editorconfig 棘轮，基线 `scripts/format-baseline.json`）。
> CI 见 `.github/workflows/ci.yml`：GitHub 托管 runner 无仓外 `../deepseek-harness`，默认只跑
> lint/core/workbench/mocks，full-matrix 检测不到 harness 会打印 notice 并跳过（不失败）；
> 启用全量矩阵（切到带 harness 的自托管 runner）：设仓库变量 `FULL_MATRIX_RUNNER`（JSON 标签数组，
> 如 `["self-hosted","linux"]`）或手动触发 workflow_dispatch 时填 `full_matrix_runner` 输入；
> 浏览器 E2E 不入 CI，按第 9 步本地执行。

1. `core`：`pnpm run build` + `node --test tests/*.test.mjs`（540 项验收测试全绿）。
2. `backend` / `workbench`：`pnpm install`（依赖变化时）+ `pnpm run build` +
   `node --check dist/index.js dist/client.js`；backend 另跑 `pnpm run test`
   （agent 工具/技能纯函数，420 项全绿，含 attack-surface 不变量表与声明漂移对账
   ——防线改动必须全表重放）。`runtime` 另跑 `node --test tests/*.test.mjs`（142 项全绿）。
3. `scripts/dump-config.ps1` — 硬断言 `@dsh-onto/backend`、`@dsh-onto/workbench` 均在组合结果中。
4. `scripts/dev-web.ps1` 启动 → 浏览器冒烟（可 Tabbit）：侧栏「dsh-onto」→ 五段任务流
   （概览/建模/验证与签发/运行与复核/知识与经验；左轨底部「专家视图」开关可切回原九个 tab：
   包管理/建模/知识库/校验派生/审核计量/场景运行/审计复核/接入/经验）；选中 aml-analysis@1.0.0 →「运行与复核」子页签「场景运行」
   用 `examples/aml-run.json` 跑 SCN-AML-FIND-CLUES，候选/证据链/审计/人审字段齐全。
   再开一个会话让 agent 调 `run_scenario` 工具（数据同上），工具结果含 ruleId/证据链/
   humanReviewRequired=true、禁语扫描零命中。
   重启前先杀 3080 旧监听；Tabbit 用 `localhost:3808`/`localhost:3080`（勿用 127.0.0.1）。
5. 运行历史与审计留痕冒烟（run-insight）：`examples/aml-run.json` 两轮运行（第二轮 fork
   改权重）→ `compare_runs`（或 CLI `runs compare`）出命中增删与分数 delta →
   `export_audit` 落盘 `runs/exports/` 且人审面含 ruleId/证据链/审计项 → 工具 content +
   render 禁语零命中 → `run_scenarios` 批量 aml+med+tax 全场景过装配断言 → workbench
   运行与复核 → 场景运行（专家视图「场景运行」tab）运行记录过滤分页（当前包/全部 + 场景 + runId 搜索）/
   独立对比视图 Card（diff-eval）/详情抽屉（摘要 · 导出审计 locator · 治理链 · 金标判定）可见。
6. 第二业务插件（`apps/tax` / `mock-services/tax-api`）：`node --test mock-services/tax-api/tax-api.test.mjs`
   + `cd apps/tax && pnpm run build && node --test tests/*.test.mjs`（含 connector→场景 e2e）；
   `scripts/dump-tax-config.ps1` 断言 TAX 在、backend/workbench 不在（TAX 手写连接器保持零改动）。
7. 自助接入链（api-to-plugin）：`node --test mock-services/wst-api/wst-api.test.mjs` +
   `node core/dist/cli.js source map preview --dir packages/wst/1.0.0 --data <样本> --strict` +
   `replay --check` + `plugin generate` 生成插件 `pnpm run build && node --test tests/*.test.mjs`
   （夹具→场景 e2e 同分幂等）；工作台「知识与经验」→「接入」子页签（专家视图「接入」tab）面板转发 wire 可见。
8. 对话报表与报表页（chat-run-report）：`cd core && node --test tests/report.test.mjs
   tests/surface.test.mjs tests/reportpage.test.mjs` + `cd backend && pnpm run test`
   （含 chat-run-report：工具面/meta 无值无短语/回退文本/surface 闸/wire 同源/strict 越权/
   沙箱 onto 归类/沉淀与报表页 wire）+ 生成插件重跑 `pnpm run build && node --test
   tests/*.test.mjs`（报表投影同分、toolview/报表页注册断言）。
9. 浏览器 E2E（真实用户自然语言旅程，page-system）：`node tests/browser-e2e/run.mjs`
   全绿（报告 `tests/browser-e2e/.out/report.md`）——七旅程：生成业务页五面（运行/复核/
   动作/对象/报表）+ Agent 自然语言对话全链 + workbench 治理面（详情抽屉内金标判定/元素盖章/
   两轮对比评测槽，dsh-onto@3082 第二宿主）；含红线回归（humanReviewRequired 上墙、
   批准卡回显上下文摘要、演练/模拟如实标注、禁语零命中、truncated/缺失种子显式）与
   新面断言（决定三路径、派生控件五控件/审批双按钮、diff-eval/证据态列、盖章署名必填、
   运行记录过滤分页 + 独立对比视图 + 详情抽屉开合）。
   生成源跟发布线（wst-ops@1.1.0 + seed-release 跟版激活），勿退回 packages/wst/1.0.0。
   跑法与运维口径见 `tests/browser-e2e/README.md`。

## 核心模块地图（core/src/）

> 类型判定与分层边界见 `docs/design/ontology-modeling-type-guide.md`（本地 only 不入库）：
> K 知识层六要素 + 业务包 O1–O6；批 0–5 已落地（ID 双轨 KOBJ/R/BEHAVIOR/PLAN/QUERY、
> O4 计划 load 期解析、O6 行为模型、O5 查询、DERATE/feature-scaling、K k-2 迁移 + 元素级 knowledgeRef 链接配对）。

| 文件 | 职责 |
|---|---|
| `types.ts` | O1/O2/O3/O4/O5/O6 模型类型（O4AnalysisPlan/O5Query/O6Behavior/O2DerateRule/FeatureScaling）、K 三新要素（KnowledgeSource/KnowledgeRule/KnowledgeBehavior）、运行时、知识库草案 |
| `ids.ts` | ID 语法 `<TYPE>-<TAG>-<NAME>` / `dict-<slug>` / `OBJ.attr`；新前缀 KOBJ/R/BEHAVIOR/PLAN/QUERY 与旧 OBJ/REL/BHV 双轨（ISSUED 旧版本须持续可加载） |
| `store.ts` | 包存储 + 签发状态机（DRAFT→IN_REVIEW→ISSUED；绑定包签发前 K 须已签发，否则 `KNOWLEDGE_REF_UNISSUED`/`KNOWLEDGE_REF_UNRESOLVED` 拒签）+ 导入导出（绑定包归档随行 K 快照 `archive.knowledge`，导入缺则落盘、已存在不覆盖）+ O4/O5/O6 新层目录读写（`o4-analysis-plans/`、`o5-queries/`、`o6-behaviors/`、`derate-rules.yaml`、`feature-scaling.yaml` 非空才写保存量指纹零漂移）+ 场景卡 flowRefs 命中计划时 load 期以计划步骤覆盖内存 pipeline、保存不回写卡；步骤编辑一律走场景 pipeline，计划侧 steps 单改会被保存回写覆盖（当前无活编辑面，勿新增计划侧步骤编辑入口） |
| `validate.ts` | 校验全规则（引用闭合/权重/字典/事件/属性）+ 质量分 + 元素级认证（P0-3：certifyElement/CERT_STALE/ISSUE_GATE_CERT）+ 认证三态聚合（certificationRollup：certified/partial/pending，可见性感知徽章）+ O4（sceneRef 唯一/步骤 DAG 无环 ≤20/QUERY 步）/O5（来源与结果列闭合/关联白名单/一对多显式 aggregation）/O6（失败语义/补偿禁上联动链/跨对象联动）/DERATE（0<f≤1）/feature-scaling（0≤review<high≤1，缺失 warn）/元素级 knowledgeRef 语法与 K 命中 |
| `derive.ts` / `loadgate.ts` | 派生链 + manifest 指纹 + DERIVED_DRIFT 门禁 |
| `rules.ts` | 表达式求值（无 eval）+ 排除→打分 |
| `scenario.ts` / `audit.ts` | 六槽位派发 + 三层闭合审计 + 禁语扫描；答前可答性闸 / 消融轴覆盖 / 草稿元素声明 / 六证据态口径（吸收清单 P0 + P2） |
| `answerability.ts` | 答前可答性判定 `checkAnswerable`（吸收清单 P0-1）：inputs/featureSources/O1 覆盖度 coverage（值级覆盖）+ 缺口候选清单回显 + NEEDS_CLARIFICATION 准入闸；就绪度三探针 `checkReadiness`（connector/data/derive，blockers 与 unverified 分列） |
| `normalize.ts` | 归一口径（吸收清单 P1-5）：三时间分列（发生/采集/入库）不互相冒充、地点 PlaceRef 显式未知、业务键三级归一、实体解析（同键合并/跨型拆分/置信度/人工确认队列） |
| `runstore.ts` | RunRecord 运行留痕（runs/ 落盘 + phrase 持久后端）+ 两轮对比 + 审计归档 + 消融标记/消融表（P0-2：steps/tokens/evalMetaDigest 列）+ 评测数据面（EvalMetrics/Golden 金标带外留痕/judgeAnswer 缺数非错答）+ 三层实例绑定 instanceBind（P3：buildRunRecord(versionDir) 落 B/K/数据绑定，审计包 manifest 随行声明） |
| `experience.ts` | TaskSignature/ExperienceNote 结构检索 + 差异表 + 人审回填 + 抽象巩固/压缩（经验闭环）+ 经验裁决（supersedes/contradicts/refines/unrelated，contradicts 严格限互斥对恒 needsHuman）+ instanceBind 归层声明（P3：经验卡随 RunRecord 携带三层绑定） |
| `knowledge.ts` / `llm.ts` | 七类原料解析（含 DOCUMENT 文档类、CONVERSATION 对话轮次）、人审队列、物化（含修改/接线与权重归一）、对话草案与骨架门（I6）；HeuristicLlm / DeepSeekLlm |
| `kstore.ts` | 知识本体层（K，ontology-three-layer P1）：`knowledge/versions/k-<seq>/` 时间线不可变快照（manifest 指纹防篡改 `K_VERSION_DRIFT`）、TAG 注册（`index.yaml`）、K 治理状态机（DRAFT→IN_REVIEW→ISSUED 人工签发 + `activeVersion` 指针）、K 草案队列与物化（`TAG+targetKind+name` 幂等、结论拦截、TERM 术语要素、快照闭合校验）；批 1 扩七源（sources/rules/behaviors）+ 三新要素草案与 sourceRef 命中校验（新要素必填、存量 hit-only）+ 声明式 verifyVersion（4 源 k-1 与 7 源 k-2 兼容，磁盘未声明源文件 = 漂移）；批 5 迁移工具 `renameKSnapshotIds`/`applyKSourceAnchors`/`createVersionFromSnapshot`（k-1→k-2：OBJ→KOBJ、REL→R、5 锚点回填 sourceRef，DRAFT 签发留人工）；CLI `k*` |
| `knowledge-ref.ts` | B→K 绑定双解析（ontology-three-layer P2）：`package.yaml` `knowledgeRef` 解析与快照指纹校验（`findKnowledgeRoot` 兼容 workspace/知识与 host profile dataDir/knowledge；回执带 K 签发态 `status`，不进派生 manifest）、先包内后 K 合并 O1（P4 引用闭包：包只消费它引用的 K 元素，防多域 K 跨域泄漏）、双算比对（identical/conflicts → validate `KNOWLEDGE_DUAL_CONFLICT`；批 5 元素级 `knowledgeRef` 链接配对进 `linked[]` 不做全文比对、合并时链接目标不注入防双对象）、跨层指纹（derive manifest.knowledgeRef + loadgate `DERIVED_DRIFT`）、保存过滤（savePackage 不把 K 派生元素烘进包源）、归档随行读取（`readKVersionTexts`/`readKIndexText` 按 manifest.sources 声明读，4/7 源均覆盖）；解析失败回退包内解析 |
| `graph.ts` | 图谱构建（画布数据源）、issue 节点定位（I3）、场景 refs 全链路边（v0.2.1） |
| `subgraph.ts` | 子图扩展 `expandEntity`：种子 BFS 邻域闭包 / 诱导子图 / truncated（subgraph-expansion S3） |
| `features.ts` | 特征投影 `projectFeatures` + 派生 `deriveFeatures`（since/count/sum/ratio，now 注入确定性，S4）+ 变更影响面 `changeImpact`（featureSources 反向索引→引用规则+已签发/未签发包分流，P2） |
| `sourcemap.ts` | 源映射纯转换（api-to-plugin）：shape 取样/行→RuntimeDataset/预览诊断/证据就绪度 + 惰性按需取数 `materializeLazy`（不整包入库，P1-5） |
| `replay.ts` | 发布前回放（api-to-plugin）：随包夹具→映射→场景→基线对照/缺数/越权/版本切换 |
| `scaffold.ts` | 插件脚手架（api-to-plugin）：已签发包→最小 DSH 插件（模板树 `core/templates/plugin/`） |
| `report.ts` | RunReport 投影（chat-run-report）：runRef+稳定字段引用，固定页/对话报表共用同一投影 |
| `review.ts` | 审计包导入/复核投影（raas 信号②）：`runs/imports/<runId>/` 纯落盘纯读包 + 对账/验签检查行（独立性三条件） |
| `diffview.ts` | RunDiffView 跨 run 对比投影（report-export-compare）：缺席侧 null 不补 0，buildRunDiffView 下沉 runstore 保客户端纯度；版本 diff 配对 `pairVersionElements`（id→显式 lineage 声明→按名 fallback，无声明不猜——TYPE-TAG 同构非同源证据，P2） |
| `surface.ts` | A2UI 1.0 子集 surface 契约（chat-run-report）：白名单组件、数值槽位只准绑定、配额、默认模板 |
| `reportpage.ts` | 报表页存储（chat-run-report）：`reports/` 工作区工件、surface 过闸、单段 pageId 围栏 |
| `review-metrics.ts` | 审核计量聚合（review-metrics 批次一/消费面）：签发 IssueRecord/元素认证三态+stale/草案人审通过率/质量报告四路已记录字段 → 稳定 JSON 形状（`shapeVersion`+`summary`+`gaps` 口径缺口如实上墙，纯函数 `buildReviewMetrics` 零 IO）；`collectReviewMetrics(ws,opts)` 工作区 IO 装配（只读、不 mkdir；CLI 与 backend wire `ontoWorkspace.reviewMetrics` 同源，workbench 审核计量面板消费（验证与签发 → 审核计量 / 专家视图审核计量 tab）） |
| `explore.ts` | T1 机器辅助构建入口（数据探查）：`probeRows`（CLI/wire probe 单点）、`suggestSourceMaps`（collection↔objectType 名匹配建议；字段跨行并集，无行/行内无字段入 `emptyCollections` 不出建议；既有对象映射集合入 `alreadyMappedCollections` 不重复建议；`includeMapped:true` 仅供旧 `source map init` 恢复整文件重写口径）、`exploreSourceRows`（probe+suggestions+preview+coverage+gaps 纯函数；既有映射不双计）、`draftsFromExploration`（SourceMap 草案 confidence 0.6 → forcedReview，只入 pending；防御跳过空样本）；0 行样本准入闸在 CLI/agent/wire 入口 |
| `cli.ts` | `dsh-onto package/validate/derive/gate/run/runs/source/replay/plugin/knowledge/k/migrate-k/exp/review-metrics` |

## 常见故障

- **wire 调用 404**：backend 同时有 default export + named `apply` → loader 丢弃 apply。
- **新 agent 工具被 guard 静默跳过**：工具名未登记 `ONTOOL_NAMES`（`runtime/src/agent-grants.ts`）
  ——新工具必须同步补进此表（与 allDescriptors 同族教训）。
- **wire 新方法 `api.X is not a function`**：`backend/src/client.ts` 的 `allDescriptors`
  是手工描述符表，新增 `@Remote` 方法必须同步登记（并重启 dsh host），否则客户端命名空间不可见。
- **`cannot get property without inject`**：client `inject` 缺 `remote:ontoXxx`。
- **后端找不到数据目录**：`profileContext.dir` 不可用（不在 dsh profile 里跑）。
- **pnpm overrides 位置**：`pnpm-workspace.yaml`（不读 package.json `pnpm.overrides`）。
