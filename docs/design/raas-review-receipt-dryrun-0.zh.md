# 复核回执（信号②第 0 步 · 内部干跑已填）

- 状态：干跑记录（2026-12-01；外部信号②第 0 步内部干跑——**演练，非真实外部复核**）
- 性质：按 `raas-review-receipt-template.zh.md` 实填的内部干跑回执，用于在请真实客户审计员之前
  摧一遍双轨复核流程（指南→包→回执），暴露交付物/指南缺口
- 关联：`raas-audit-review-guide.zh.md`（方法）、`raas-trust-root.zh.md`（信任根）、
  `raas-review-receipt-template.zh.md`（空白模板）

---

*以下按模板栏位实填。**全部内容为内部演练记录**：复核人为演练角色，包内人审决定
DEC-7bfea11f0b76 系演练决定（reason 已标注「非真实认定」），不构成任何真实认定。*

## A. 基本信息

| 项 | 填写 |
|---|---|
| 复核人（姓名/岗位） | 内部干跑·演练角色（dryrun-0，非真实审计员） |
| 所在单位 | 平台方（自查） |
| 复核日期 | 2026-12-01 |
| 复核范围（runId + 场景/判定名称） | run-67493ea0 · SCN-AML-FIND-CLUES（aml-analysis@1.0.0，examples/aml-run.json 供数） |
| 收到的包形态 | P1b 签发包（可验签口径；key-drill-b 演练密钥，随包带外 trust-root.json） |

## B. 复核方法

- [x] 路线 0：平台复核工作台（导入包，主路径）——以 `importAuditPackageFiles` + `buildAuditReviewView` 同源投影走通（纯读包，不回填）
- [x] 路线 A：`dsh-onto runs verify` 一键工具（逐步检查行，平台外）
- [ ] 路线 B：纯手工（sha256 对账 + JSON 对账 + OpenSSL 验签，平台外）——未做（干跑以 0+A 达标）

**离线抽验（验收项）**：至少一项在平台外完成、结果与工作台一致：

| 抽验项 | 用的路线（A/B） | 结果（一致/不一致） | 备注 |
|---|---|---|---|
| Ed25519 签名验签（signed-sha256 / key-trusted / signature-valid） | A | 一致 | 路线 0 验签检查行 11 项与 CLI 逐项同结论 |
| 包完整性指纹（manifest.json#/files 逐文件 sha256） | A + 自写 sha256 脚本 | 一致 | 另用独立脚本重算 3 成员 sha256 全对、无游离成员 |

实际完成的复核项（对照指南 §4 清单）：

| 清单项 | 完成 | 结论（一致/不一致/未做） | 备注 |
|---|---|---|---|
| ① 包完整性 | ☑ | 一致 | 3 成员 sha256 逐字节一致、无游离成员；datasetDigest（run↔manifest）一致 |
| ② 计算过程复算 | ☑ | **部分不一致** | CAND-001/004 复算=ΣruleHitLog 与 riskScore、报表三方一致；**CAND-002 复算对不上**（见 D1） |
| ③ 证据链抽查 | ☑ | 一致 | 3 候选 8 条链全闭合：ruleId↔ruleHitLog 对应、evidence 非空、无悬空引用 |
| ④ 人审认定绑定 | ☑ | 一致 | 1 条决定：reviewer 非空、snapshotDigest/ruleFingerprint 与运行台账一致、随签名覆盖；负向抽验（换 snapshotDigest 立决定）被 `REVIEW_SNAPSHOT_MISMATCH` 拒 |
| ⑤ 数据映射校验 | ☑ | 一致 | provenance=file 如实标注；sourceAnchor.fileSha256 与交付数据实测一致；诊断计数无错误项 |
| ⑥ 责任映射一致性 | ☑ | 基本一致 | 9 个证据指针 8 个可落包内字段；1 个含可选键失配（见 D3） |
| （P1b）签名验签 | ☑ | 一致 | 11 检查行全过（含 rule-fingerprint 重算、人审决定随签） |

## C. 结论（三选一，勾选并说明）

- [ ] **可复核**——仅凭包内容完成了对本次判定过程的独立复核
- [ ] **不可复核**——缺证或无法对账，原因：
- [x] **保留意见**——部分完成，卡点：② 降权（downweight）候选的 riskScore 无法从包内容复算

结论说明：包完整性、证据链、人审绑定、数据映射、责任映射、验签六面均可独立对账，
双轨（工作台复核面 + CLI 离线抽验）结论一致；唯 ② 计算过程对**被排除规则降权过的候选**
不闭合——ruleHitLog 记录的是降权**前**加权分，降权因子未随包记录，按指南 §4 公式复算得
0.07315，而 riskScore=0.021945（=Σ×0.3），因子 0.3 在包内无出处。该缺口不涉造假风险
（报表与 run 同源、分数内部自洽），但「可复算」承诺对降权候选打折。修复后可升「可复核」。

## D. 问题与建议

| # | 问题/卡点 | 出现在哪一步 | 建议 |
|---|---|---|---|
| 1 | **降权因子未随包**：CAND-002 riskScore=ΣruleHitLog×0.3，factor 无记录（`excluded[]` 只记 drop 不记 downweight），审计员无法复算降权候选 | §4② 计算过程复算 | 候选或 ruleHitLog 记录降权事件（factor + 命中的排除规则 ID），或 `excluded[]` 扩展 downweight 类目；同步指南 §4② 公式写明「ΣruleHitLog×降权因子」 |
| 2 | **hitRuleIds 口径未说明**：hitRuleIds 为过阈值「命中」，ruleHitLog/evidenceChains 为全部计分贡献——低分/降权候选出现「命中 0 条规则」但计分流水、证据链各有条目（narrative 写「命中规则：无」） | §4②/§4③ 之间 | 指南注明两口径差异（threshold 门），或包内 pendingChecks/threshold 上墙；避免审计员误判「证据链与命中矛盾」 |
| 3 | 责任指针 `run.json#/datasetDigest + inputDigest` 的 `inputDigest` 为可选键，file 供数运行缺省落键，指针失配 | §4⑥ 责任映射 | 指针注明可选（如 `inputDigest（可选）`）或缺省也落键 |
| 4 | manifest 责任指针带中文注释后缀（`run.json#/path（说明）`），机器可读性弱 | 工具化复核 | 指针拆成 `locator` + `note` 两字段（人读/机读分离） |
| 5 | CLI `runs export` 不读 `DSH_ONTO_SIGN_KEY_*` env（自动带签只在 wire 出口），与信任根文档「CLI 等价」表述有歧义 | 部署文档 | 文档明确：env 自动带签=wire/Agent 出口；CLI 用 `--sign-key` 显式传 |

## E. 边界确认

本人已知悉：本包不可验「权威时间戳 / 输入数据真实性与及时性 / 定性结论」
（详见分层责任条款 §2），复核意见不涉及上述三项。

- [x] 确认

## F. 签署

| 项 | 填写 |
|---|---|
| 签字 | （内部干跑，不签署；真实复核由客户审计员手签/电子签） |
| 日期 | 2026-12-01 |

---

*附：过程记录——总耗时约 40 分钟（含演练环境搭建）；路线 0/A 各走通一次；
包内人审决定 DEC-7bfea11f0b76 为**演练决定**（reviewer=host:dryrun-0-drill，
reason 标注「非真实认定」）；演练密钥 key-drill-a/b 为临时密钥，用后即弃。
干跑环境（scratch）：`d:\trunk\Inv\.dsh-drill\`（密钥/工作区/核对脚本，不入仓）。*
