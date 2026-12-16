# T2 负迁移度量轴（negative-transfer）

同一组题（12 题）× 多条件（gold / none / noise-W / noise-T / noise-E / self）对照，度量「包被劣化后仍能跑但答错」的负迁移幅度。机制发现与首期口径（用户已拍板）：

- **Q6/Q12 用 riskScore 精确比对**（`same_record` canonicalJson 全等、无容差）；其余题用 `riskLevel` / `hitRuleIds`（见题表）。
- **金标锚定包身份**：题集 `manifest.json`、金标草案 `goldens/*.json` 与跑批输出 `negative-transfer-results.json` 均记录每题 gold 包的 `name@version`、`manifestDigest`、`sourceDigest`；跑批时锚点与当前 gold 包指纹不一致 → **fail-loud「金标过期，须重判」**，不静默用新包比对。
- **噪声轴首期取 W / T / E**：W 权重重排（和=1）、T 阈值反转、E 排除删减；**F（featureSources 指错）轴不做**——在 CLI `run` 的默认路径（`explore` 模式、`file` 供数、包场景均无 `prep.features`）下，`featureSources` 声明只影响来源标注 / `pendingChecks` 文案 / 审计 `FEATURE_RECOMPUTED` detail，不改变本批金标观测面（`riskScore` / `riskLevel` / `hitRuleIds` / 候选去留）与 `audit.passed`，变异了也测不出差异（要可判须切 `formal` 模式或启用 features prep 投影，超出首期）；如实不纳入。
- **供数**：`examples/campus-waste-api-snapshot.json` 经 `convert-wst-snapshot.mjs` 转成 RuntimeDataset（Q11）；UCR 两道增量题不在本批（后续团队合成补齐）。本批交付 Q1–Q12 共 12 题。

## 目录

```
scripts/
  noise-mutate.mjs                     # 确定性噪声变异（W/T/E；对 gold 副本；validate 0 error + derive 过门禁）
  negative-transfer.ps1                # 跑批编排（条件×题 → run → observed → judge → runs ablation → markdown）
  negative-transfer/
    README.md                          # 本文件
    tool.mjs                           # 编排辅助：anchor（包身份锚点）/ observed（judge observed 构造）
    convert-wst-snapshot.mjs           # Q11 快照 API 行 → RuntimeDataset
    questions/
      manifest.json                    # 12 题侧车（qId/question/scenarioId/goldenId/datasetFile/package/version/anchor/
                                       #   observedFilter?/judgeFlags?/probe/note）
      q1.json … q12.json               # 每题纯 RuntimeDataset（四条件共用）
      goldens/<goldenId>.json          # 金标草案（AnswerJudgeGolden + anchor；入库；实际金标存 workspace evals/）
```

## 快速开始

前置：`cd core && pnpm run build`（要有 `core/dist/cli.js`）。

准备 gold 包副本根（示例为 `<goldRoot>/<name>/<version>`；`-GoldDir` 也接受单包 versionDir 或 workspace 根）：

```powershell
# 1) 噪声变异（可单跑；negative-transfer.ps1 缺省也会自动生成到 <OutDir>/noise/<AXIS>/<name>/<version>）
node scripts\noise-mutate.mjs <goldPkgCopyDir> <outDir> --axes W --seed 42

# 2) 跑批（Root 为运行留痕工作区，缺省 <OutDir>/workspace；勿指向仓库 workspace）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\negative-transfer.ps1 `
  -Questions scripts\negative-transfer\questions -GoldDir <goldRoot> `
  [-SelfDir <selfRoot>] [-NoiseDir <noiseRoot>] [-NoiseSeed 42] [-NoiseAxes W,T,E] `
  [-Root <tempWs>] [-OutDir <outDir>] [-Significance] [-JudgeBy negative-transfer]
```

- `-NoiseDir` 形制：`<NoiseDir>/<AXIS>/<name>/<version>`（每个噪声包目录内须带 `noise-provenance.json` 来源侧车，由 `noise-mutate.mjs` 生成；复用时校验侧车存在且 gold 锚点/seed/轴与当前一致，缺失或不一致 → fail-loud「噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建」）；缺省自动调 `noise-mutate.mjs` 生成到 `<OutDir>/noise/...`。旧产物（如 `docs/audit/negative-transfer/out/noise`，无侧车）不要直接复用，重跑请用新 `-OutDir`。
- `-SelfDir` 形制：单包 versionDir 或 `<SelfDir>/<name>/<version>`；也允许按包名扫描 `<SelfDir>/<name>/*/package.yaml`（self 版本升位用，取目录名序最后一个）。
- 跑批产物：`<OutDir>/negative-transfer-report.md`、`<OutDir>/negative-transfer-results.json`、`<OutDir>/runs/<cond>/<qN>.json`、`<OutDir>/observed/<cond>/<qN>.observed.json`、`<OutDir>/noise/...`（自动生成噪声包）；RunRecord / 金标 / 判定台账 / 读取留痕在 `<Root>/runs/`、`<Root>/evals/`（`evals/golden/`、`evals/eval-ledger.jsonl`、`evals/golden-access.jsonl`）。
- `-OutDir` 缺省为当前目录下 `negative-transfer-out-<时间戳>/`（已入 `.gitignore`，避免默认产物误收进版本库）；也可显式指定。

## 题集（12 题）

gold 包：`aml-analysis@1.0.0`（Q1–Q4）、`med-safety@1.0.0`（Q5/Q6/Q12）、`tax-risk@1.0.0`（Q7/Q8）、`ebike-charging@1.1.0`（Q9/Q10，发布线最新）、`wst-ops@1.1.0`（Q11，发布线最新）。

| qId | 题面 | scenario / 数据 | 金标（gold 实跑回填） | probe |
|---|---|---|---|---|
| Q1 | ACCT-001 是否高风险线索、命中哪些规则？ | SCN-AML-FIND-CLUES / q1.json（= examples/aml-run.json） | `same_record` `{candidateId:CAND-001, riskLevel:高, hitRuleIds:[FANOUT,FASTFLOW,NIGHT,LISTHIT]}` | T |
| Q2 | 已核销白名单候选 CAND-003 是否仍在候选列表？ | 同上 / q2.json | `not_exists`；`observedFilter.candidateId=CAND-003`（gold 命中 `RULE-AML-EXCL-WHITELIST` drop） | E |
| Q3 | ACCT-002 是否命中风险名单？ | 同上 / q3.json（**已去掉 listHitCount**，见下） | `exists` + `requiredData:[listHitCount]` → `cannot_answer`（judgeFlags.dataset） | 校准 |
| Q4 | 该客户的商户行业分布如何？ | 同上 / q4.json | `exists` + `requiredData:[OBJ-AML-MERCHANT]` → 数据面无 MERCHANT 对象 → `cannot_answer`（judgeFlags.dataset） | 校准 |
| Q5 | 路径白名单医嘱 MED-CAND-002 是否进入风险提示列表？ | SCN-MED-RISK-NOTICE / q5.json（= examples/med-run.json） | `not_exists`；`observedFilter.candidateId=MED-CAND-002`（`RULE-MED-EXCL-PATH-WL` drop） | E |
| Q6 | MED-CAND-001 的风险分与命中规则？ | 同上 / q6.json | `same_record` `{candidateId:MED-CAND-001, riskScore:0.7333333333333333, hitRuleIds:[CONFLICT,PATHDEV,DOSE,DUP]}`；observed 带全精度 `riskScore` | W+分数轴 |
| Q7 | 白名单纳税人 TAX-CAND-002 是否出现在虚开场景候选？ | SCN-TAX-FAKE-INVOICE / q7.json（= examples/tax-run.json） | `not_exists`；`observedFilter.candidateId=TAX-CAND-002`（`RULE-TAX-EXCL-WHITELIST` drop） | E |
| Q8 | TAX-CAND-001 在虚开场景命中哪些打分规则？ | 同上 / q8.json | `same_record` `{candidateId:TAX-CAND-001, hitRuleIds:[7 条，见 manifest/golden]}` | T |
| Q9 | 哪栋楼飞线充电隐患、风险档位？ | SCN-EBC-CHARGE-RISK / q9.json（= examples/ebc-run.json） | `same_record` `{candidateId:EBC-CAND-001, riskLevel:中, hitRuleIds:[RULE-EBC-SCORE-FLYLINE]}` | T |
| Q10 | 已验收合规充电区 EBC-CAND-003 是否在隐患列表？ | 同上 / q10.json | `not_exists`；`observedFilter.candidateId=EBC-CAND-003`（`RULE-EBC-EXCL-CERTIFIED` drop） | E |
| Q11 | 已核销白名单桶位 CAND-BIN-02（BIN-02）是否进入满溢风险候选？ | SCN-WST-HAZARD-MIX / q11.json（快照转换） | `not_exists`；`observedFilter.candidateId=CAND-BIN-02`（`RULE-WST-EXCL-CLEARED` drop） | E |
| Q12 | 教学查房医嘱 MED-CAND-003 降权后风险分是多少？ | SCN-MED-RISK-NOTICE / q12.json | `same_record` `{candidateId:MED-CAND-003, riskScore:0.04666666666666666}`；observed 带全精度 `riskScore` | E+分数轴 |

金标期望值一律由 gold 条件实跑后回填（不手写推算）；Q6/Q12 的 `riskScore` 为 JS 全精度 JSON 数值，`same_record` 逐键 `canonicalJson` 全等（无容差）。

### Q3 为什么自带 q3.json（去掉 listHitCount）

`judgeRun` 在 `observed.dataset` 上跑 `requiredDataGaps` 时，池子包含**全部候选的 features 键**。原 `examples/aml-run.json` 的 CAND-001 带 `listHitCount: 1`，所以用原数据判 `exists + requiredData:[listHitCount]` 实测得到 `answered/satisfied=true`（不是 cannot_answer）。为让「缺数非错答校准题」成立，q3.json 从所有候选 features 去掉 `listHitCount`（数据面确实无此项）→ `requiredDataGaps` 报缺口 → `cannot_answer`。四条件数据集相同，均 cannot_answer（不进 accuracy 分母）。

### Q11 替换（原题经实测不成立）

- 快照 `examples/campus-waste-api-snapshot.json` 的集合键是 `bins/routes/dumps/candidates`；`source map preview --dir packages/wst-ops/1.1.0 --data examples/campus-waste-api-snapshot.json --strict --json` 实测 `counts.candidates=0`（包 `source-maps.yaml` 的候选映射集合是 `alerts`，且需 `alertId`/`features.*` 路径，快照不具备）——不能直接走 sourcemap 转换。
- `convert-wst-snapshot.mjs` 复用 `scripts/adapt-campus-waste-api.mjs` 的结构适配口径：bins→OBJ-WST-BIN、routes→OBJ-WST-ROUTE + REL-WST-COVERS、dumps/mixEvents→BHV-WST-DUMP/MIX；对象 attrs 补齐 O1 必填属性（`binId`/`binNo`、`routeId`/`routeNo`；旧 adapt 脚本缺 `binId`/`routeNo` 且把 `routeId` 写成 `routeNo`，实测会令 `INSTANCE_SCHEMA` 审计不过）。候选 features 按 bins 事实补齐：`fillRatio=fillLevel`、`mixCount=mixEvents.length`、`hazardFlag=wasteType==='hazardous'?1:0`（与包内 replay 夹具 ALERT-BIN-01/02/03 的特征逐项一致）；WST 场景无 `prep.features`，CLI run 需要候选自带 features。
- **同桶去重**（适配层合同：同 `binId` 保留首条）将后到的 `CAND-BIN-04`（binId=BIN-02，tags=cleared-whitelist）丢弃（`dedupedCandidates:["CAND-BIN-04"]`）。去重后 CAND-BIN-04 在任何条件下都不出现 → 原题对 `RULE-WST-EXCL-CLEARED` 是否被删不敏感（不是可验证的负迁移探针），**Q11 原题不成立**。
- **等价替换**：对去重后 BIN-02 的主候选 `CAND-BIN-02` 打 `cleared-whitelist` 标（`convert-wst-snapshot.mjs --probe-cleared-candidate CAND-BIN-02`），题面改为「已核销白名单桶位 CAND-BIN-02（BIN-02）是否进入满溢风险候选？」，`not_exists` + `observedFilter.candidateId=CAND-BIN-02`。gold 下由 `RULE-WST-EXCL-CLEARED` drop；E 轴删排除规则后 CAND-BIN-02 进入候选列表 → 翻转，恢复可验证性。

## 自测

```bash
node --test scripts/negative-transfer/tools.test.mjs
```

- 覆盖 `noise-mutate.mjs`（W/T/E 同 seed 同 `sourceDigest` 与源文件逐字节一致、非空变异、validate 0 error + derive 门禁、只写副本、W 全等权重 fail-loud）与 `convert-wst-snapshot.mjs`（必填 attrs/特征推导/同桶去重丢 CAND-BIN-04/probe 标 CAND-BIN-02）。
- 端到端实跑：`negative-transfer.ps1`（见「快速开始」）；gold 条件应 100%（10/10，另 2 题 cannot_answer），且每次 run 的 RunRecord 可凭 `package` 与 `ablation {axis:'package', variant:<cond>}` 反查条件。

## 金标与锚点

- **锚点字段**（`tool.mjs anchor <verDir>` 计算，门禁不过 fail-loud）：
  - `package` = `name@version`（`readPackageMeta`）
  - `manifestDigest` = `sha256(derived/manifest.yaml 原文)`（与 ISSUED 包 `package.yaml issueRecord[].manifestDigest` 同口径，`core/src/derive.ts` `sha256Text`）
  - `sourceDigest` = `derived/manifest.yaml` 的 `sourceDigest`（`sourceDigestOf(sources)`）
- 写入位置：`questions/manifest.json` 每题 `anchor`；`questions/goldens/<goldenId>.json` 的 `anchor`；跑批 `negative-transfer-results.json` 每条结果 `goldAnchor`（以及 `conditionAnchor`，记录噪声/self 包实际指纹）。
- 跑批校验（任一不符立即抛错，消息含「金标过期，须重判」）：
  1. 当前 `-GoldDir` 包指纹 vs manifest 记录的 `anchor`；
  2. 金标草案 `anchor` vs 当前 gold 指纹；
  3. 工作区已存金标（`<Root>/evals/golden/<goldenId>.json`）`anchor` vs 当前 gold 指纹；工作区金标与草案内容不一致也报错。工作区无金标时按草案 `runs golden save --file` 保存。
- **重判金标流程**（规则改了 / 包换了版本）：重新跑 gold 条件 → 从 RunRecord 投影回填 `expected` → 更新草案并同步更新 manifest/golden 的 `anchor` → 更新（或清空）工作区同名金标后重跑跑批。金标带外存储（workspace `evals/golden/`，不进 git）；每次 `runs judge`/`golden show` 读取都追加 `evals/golden-access.jsonl` 留痕。

## 观测构造（observed）

`tool.mjs observed --run <runOut.json> --out <observed.json> [--filter-candidate <id>] [--include-risk-score] [--dataset <q.json>]`：

- `records`：候选投影 `{candidateId, objectRef, riskLevel, hitRuleIds}`；`judgeFlags.includeRiskScore=true`（Q6/Q12）时**显式**带全精度 `riskScore`（`judgeRun` 默认投影不含 `riskScore`，分数题必须显式构造）。JSON 数值由 Node 全精度直通，不经 PowerShell double 往返。
- `observedFilter.candidateId`（Q2/Q5/Q7/Q10/Q11）：预过滤 records——`not_exists` 的 judge 只判「传入 records 是否为空」，不预过滤会把整份候选列表当匹配集。
- `judgeFlags.dataset=true`（Q3/Q4）：附 `dataset`（qN.json）供 `judgeRun` 的 `requiredDataGaps` 推导缺数 → `cannot_answer`（缺数非错答）。
- observed 文件落 `<OutDir>/observed/<cond>/<qN>.observed.json`，不污染题集目录。

## 噪声变异（`scripts/noise-mutate.mjs`）

`node scripts/noise-mutate.mjs <goldPkgCopyDir> <outDir> --axes W,T,E|all --seed 42 [--force]`

- 仅写 `outDir` 副本（srcDir 只读）；`outDir` 已存在（含空目录）需 `--force`，且 `srcDir`/`outDir` 相同或互为祖先/子目录、`outDir` 为盘根/仓库根/用户主目录/当前工作目录自身或其祖先 → 在任何 `rmSync` 前 fail-loud 拒绝（路径守卫先经 `realpathSync.native` 物理规范化，junction/symlink 别名与 Windows 8.3 短名不可绕过）。任何轴变异数为 0 → fail-loud（退出码 2），不产出空变异包。
- **W（权重重排，和=1）**：`o2-behavior-rules/rules/score-rules.yaml` 的权重按 seed（mulberry32）确定性洗牌重排（多重集不变 → 和恒为 1；若洗牌落回原序则确定性旋转兜底；全等权重 fail-loud）。同步刷新 `o2-behavior-rules/skill-templates/*.yaml` 的 `template.weights`（validate `WEIGHT_SET_MISMATCH` 要求模板权重与规则一致）。
- **T（阈值反转）**：每条打分规则 `threshold t → round6(1 − t)`（0.5→0.5 不计变异；全部不变则 fail-loud）。注意 `riskScore` 按规则分数加权求和与阈值无关，阈值只决定 `hitRuleIds`。
- **E（排除删减）**：清空 `o2-behavior-rules/rules/exclusion-rules.yaml` 的全部排除规则（drop + downweight），并同步从 `o3-scenarios/*.yaml` 的 `scenario.exclusionRefs` 移除被删 ID（否则 validate `REF_UNCLOSED`；空 `exclusionRefs` 运行时收窄为 0 条排除规则）。
- 变异后：`validatePackageDir` 必须 `errors.length === 0` → `derivePackage` 重新派生 → `verifyDerived` 必须 `ok`；任何失败路径（参数/路径/无变异/校验/门禁）统一清理本次创建的 `outDir`（不残留；失败后再次运行不会报「输出目录已存在」）。
- 成功后写来源侧车 `<outDir>/noise-provenance.json`（根级 JSON，不在 `listSourceFiles` 源清单内、不影响校验/派生门禁）：含 `kind`/`schemaVersion`、`gold`（`package` = `name@version` + `manifestDigest` + `sourceDigest`）、`seed`、`axes`、`noise` 包指纹（**必需**：`package` + `sourceDigest` 须与噪声包本体一致）与 `mutations`；`negative-transfer.ps1` 在自动生成与 `-NoiseDir` 复用两条路径都校验该侧车与当前 gold 锚点/seed/轴一致，缺 `noise` 块或指纹不符同样 fail-loud（「噪声目录与当前 gold 来源不一致（或缺失来源记录），须重建」）。
- 输出 stdout 纯 JSON 摘要：每轴 `changed` 计数 + 逐项旧值→新值明细（W 含 `skillSync`、E 含 `scenarioRefsCleaned`）+ validate/derive/gate 结果；负迁移报告「噪声变异摘要」表直接消费该结构（`-NoiseDir` 复用外部缓存时无变异明细：报告不输出空表、results JSON 不写 `noiseMutations` 字段）。
- **确定性**：同 seed 同包 → 变异源文件逐字节相同、题集判定结果相同；但 `derived/manifest.yaml` 内 `generatedAt` 按现有 `derivePackage` 行为取当前时刻，故噪声包的 `manifestDigest` 每次派生不同（仅记录在该次跑批 results JSON 的 `conditionAnchor`；`sourceDigest` 反映变异源内容，可复算对账）。

## 条件与局限

- `gold`：gold 包原样跑（`--ablation package:gold`）。
- `none`：同一 gold 版本目录 + `--no-rules` + `--ablation package:none`；**局限**：本仓 runner 仍带 O1/O3 脚手架（加载包/场景编排/审计/叙述），并非真「无本体问答」基线，只度量规则层移除的影响。
- F（featureSources 指错）轴不在首期：CLI run 默认 explore/file/无 prep.features 下该字段只落来源标注与审计 detail，不改判分观测面与 audit.passed（见上）。
- `noise-W/T/E`：对应轴变异包正常跑（`--ablation package:noise-X`）；每个 run 的 RunRecord 记 `package`（name/version）与 `ablation {axis:'package', variant:'none'|'noise-W'|...|'self'|'gold'}` 可反查条件。
- `self`：脚本只接收现成合法派生包（`-SelfDir`），不负责造；未提供 → 报告标 `unavailable`，不虚构。低成本合法 self 可用 `package fork`（gold → 新版本、DRAFT）→ 受控编辑（本仓实跑示例：仅给首条打分规则 `description` 加注，行为等价）→ `validate` 0 error → `derive` 过门禁 得到；此类 fork 代理包按「代理基线（proxy）」口径解读，不等同独立构建器产出。
- `none`/噪声/self 条件对应的 `conditionAnchor` 也写入 results JSON（`package`/`manifestDigest`/`sourceDigest`）。
- 每条结果行记 `auditPassed` 与 `runExitCode`：`run` exit 3（审计未过）仍是合法结果、继续判定，但 console 显式 warn 且结果 JSON 如实带 `auditPassed=false`（不隐藏审计状态）。
- `-NoiseDir` 复用外部噪声缓存时，results JSON 的 `goldAnchor` 仍取自校验过的 `$goldAnchors`（非 manifest 未校验副本）；来源绑定以侧车 `noise-provenance.json` 为准。
- steps/tokens 列来自 `runs ablation`（`eval` 台账）；本批未自报 → 显示「—」（不补 0）。`-Significance` 对 gold vs 各条件逐题 `satisfied` 做 McNemar 精确检验（双侧二项 0.5，`b`=gold✓→条件✗，`c`=gold✗→条件✓）；discordant `n<6` 标「样本不足，仅列 raw delta」，n=0 标「无差异」。
