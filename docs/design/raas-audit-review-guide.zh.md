# 复核指南（审计包 · 脱离平台 UI 独立复核）

- 状态：草案（2026-11-30，外部信号②配套件）
- 性质：客户审计员操作手册——仅凭包内容复核一次判定，不依赖平台界面
- 关联：`raas-responsibility-clause.zh.md`（可验/不可验边界）、`raas-trust-root.zh.md`（信任根与验签）、`raas-review-receipt-template.zh.md`（回执）

---

## 0. 复核范围

一次复核 = **一个 runId 的一次判定**。你收到一个导出目录（下称「包」）与三份带外文件
（本指南、分层责任条款、`trust-root.json`）。复核对象是过程，不是结论——
包内只含候选 + 证据链 + 人审提示，定性结论由人审方作出（见条款 §1.2）。

## 1. 收到什么

| 文件 | 内容 |
|---|---|
| `<runId>.json` | 运行归档（RunRecord）：候选、证据链、ruleHitLog、审计项、指纹、映射校验回执 |
| `<runId>-report.json` | 报表投影：与 run 同源数值的复核视图 |
| `<runId>-chain.json` | 治理链：人审决定 → 动作提案 → 动作台账 |
| `<runId>-manifest.json` | 包清单：逐文件 sha256、关键指纹、责任映射、可验边界 |
| `<runId>-manifest.sig.json` | 平台 Ed25519 签名块（仅 P1b 签发包） |
| trust-root.json（带外） | 平台公钥 + keyId + 轮换/吊销状态 |

## 2. 怎么复核（双轨：工作台为主，离线抽验为保底）

> 「脱离平台」的本义 = 不依赖**平台服务与厂商配合**，而不是不用工具。
> 全量复核在复核工作台完成；但至少一项须在平台外抽验，证明工具不可用时仍可验。

- **路线 0（主路径）——平台复核工作台**：把包导入复核工作台，证据链/审计/对账视图 +
  验签与指纹检查行。工作台是「验证器」不是「裁判」，三条独立性条件缺一不可：
  1. **导入 = 纯读包**：只读包内文件，不补服务端数据——包里缺什么显示「缺失」，绝不回填；
  2. **每行检查可复现**：验签、指纹、ruleHitLog 复算均为确定性计算，检查行展示依据
     （字段路径/命令），任一项可在平台外重做；
  3. **信任根带外**：验签公钥来自随包带外的 `trust-root.json`，平台不自带公钥。
- **路线 A（CLI，平台外）**：`dsh-onto runs verify <runId> --dir <包目录> --trust trust-root.json`
  ——输出逐步检查行（manifest-present → signature-present → sig-meta-consistent →
  signed-sha256 → key-trusted → signature-valid → members-intact → no-unlisted-members →
  human-decision-covered → rule-fingerprint-recompute）。工具独立运行，不连平台。
- **路线 B（纯手工，平台外）**：任意文本编辑器 + sha256 工具（`certutil -hashfile <文件> SHA256`
  或 `sha256sum`）+ 可选 OpenSSL 3.x（验签用）。

**离线抽验（验收项，必做）**：至少一项——建议签名验签或包完整性指纹——在路线 A/B 完成且结果
与工作台一致，记入回执 B 栏。

## 3. 验签（P1b 签发包必做；P1a 未签包跳过）

工作台内为检查行自动执行；离线抽验建议优先选本项。

1. **签名块对账**：`manifest.sig.json` 的 `signedFile` 应为 `<runId>-manifest.json`，
   `signedSha256` 对照该文件字节的 sha256；
2. **信任根对照**：`keyId` 在 `trust-root.json` 中，`status` 不是 `revoked`、不在
   `revoked` 列表（吊销即拒，fail-closed）；
3. **Ed25519 验签**（路线 A 自动；路线 B 用 OpenSSL）：
   从 trust-root.json 取 `publicKeyPem` 存为 `pubkey.pem`，从 sig.json 取 `sig`
   字段 base64 解码为 `sig.bin`，然后
   `openssl pkeyutl -verify -pubin -inkey pubkey.pem -rawin -infile <runId>-manifest.json -sigfile sig.bin`
4. **无游离成员**：包内以 runId 打头的文件，除 manifest 与 sig 外都应登记在
   `manifest.json#/files` 里。

> 已知边界：`createdAt` 为签发方自报，无权威时间戳——验签证明「谁签的、内容未改」，
> 不证明「何时签的」。

## 4. 六项复核清单（P1a 可复核口径，逐项打勾）

### ① 包完整性
- 看哪：`manifest.json#/files`
- 怎么做：逐文件重算 sha256 与清单对照；`manifest.json#/fingerprints/datasetDigest` 对照
  `run.json` 中数据摘要。
- 通过：全部一致，无缺文件、无多文件。

### ② 计算过程（判定怎么算出来的）
- 看哪：`run.json#/result/ruleHitLog`（逐条计分流水）+ `run.json#/result/candidates[].weightFactor`（降权因子）
  + `manifest.json#/fingerprints/ruleFingerprint`
- 怎么做：选 1–2 个候选，按 ruleHitLog 逐条复算：**clamp(ΣruleHitLog.score × weightFactor) = `riskScore`**
  （排除段 drop/downweight 在打分段之前生效；`weightFactor` 为降权连乘系数，1=未降权，
  命中的降权排除规则见 `candidates[].exclusionHits`；clamp=截断到 [0,1]）；对照 `<runId>-report.json` 同名数值。
  复核工作台的 `score-recompute` 检查行已自动做此复算，并对账 `exclusionHits` 因子连乘 = `weightFactor`
   （两处降权记录互相矛盾即判缺陷）。
- 通过：复算结果与报告一致；ruleFingerprint 可由规则基准重算得出（路线 A 自动核）。
  若候选缺 `weightFactor` 且求和与 riskScore 不符——**不可复算**（旧版运行未记录降权因子），记入回执 D 栏。

### ③ 证据链
- 看哪：`run.json#/result/candidates[].evidenceChains`
- 怎么做：至少抽 1 条候选的全链：每条证据的来源字段 → 指向的运行数据 →
  支撑的规则命中，链条首尾闭合、无悬空引用。
- 通过：证据真实存在于 run 数据、与 ruleHitLog 对应。

### ④ 人审认定与运行的绑定
- 看哪：`chain.json#/decisions[]`
- 怎么做：每条决定须有非空 `reviewer`；`snapshotDigest`/`ruleFingerprint` 与
  `manifest.json#/fingerprints` 一致（换数据/换规则后旧决定不得套用）。
- 通过：决定与本次运行、本次规则一一绑定；无绑定缺失的决定。

### ⑤ 数据映射校验
- 看哪：`run.json#/mappingReceipt`
- 怎么做：`provenance`（connector/inline/file）与 `sourceAnchor`（快照 ID/查询摘要/
  文件指纹）是否可指认到具体数据来源；诊断汇总与计数有无未处理错误。
- 通过：来源可指认、无静默错误（警告项须逐条过目）。

### ⑥ 责任映射一致性
- 看哪：`manifest.json#/responsibility` + `verifiability`
- 怎么做：对照分层责任条款——过程层证据五项在包内均可指认（对应 ①–⑤）。
- 通过：条款承诺的每项证据在包内找得到对应字段。

## 5. 不可验（不得据本包主张，如遇争议以此为准）

1. 签名时刻的**权威时间戳**（`createdAt` 自报，时间戳服务在路线图外）；
2. 输入数据本身的**真实性与及时性**（数据层责任归数据提供方）；
3. **定性结论**（认定层责任归人审方；本包只有候选 + 证据链 + 人审提示）。

## 6. 支持口径（我们怎么配合）

- 只回答「包怎么读、字段什么含义」；**不代复核、不引导结论、不解释「为什么应该这样判」**；
- 所有问答留档并随回执存档——你的问题本身就是我们改进交付物的一手材料。

## 7. 收尾

填 `raas-review-receipt-template.zh.md` 并签署（B 栏须注明离线抽验项、所用路线与结果）。
结论三选一：
**可复核**（仅凭包内容完成复核）/ **不可复核**（缺证或无法对账，附原因）/ **保留意见**（部分完成，附卡点）。
