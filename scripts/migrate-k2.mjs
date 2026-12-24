/**
 * 批 5 ID 全量统一：k-1 → k-2 迁移（类型判定指引）。
 * - OBJ-* → KOBJ-*、REL-* → R-*（含 from/to/refObject 与字符串内 ID token）
 * - 登记 5 个来源锚点（取自各绑定包 bindings/api-sources.yaml 真实登记）
 * - 回填对象/属性/关系 sourceRef（属性继承对象级锚点，待人审细化）
 * 产出 DRAFT 版本；ISSUED 签发走人工（CLI k transition / 工作台治理面）。
 * 用法：node scripts/migrate-k2.mjs
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KStore, renameKSnapshotIds, applyKSourceAnchors } from '../core/dist/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const ANCHORS = [
  { id: 'SRC-AML-CORE', name: '核心银行系统', sourceKind: 'API', location: 'legacy://core-banking', note: '账户、交易流水、客户视图' },
  { id: 'SRC-AML-RISKLIST', name: '风险名单库', sourceKind: 'API', location: 'legacy://risk-lists', note: '名单命中记录' },
  { id: 'SRC-MED-HIS', name: 'HIS 医嘱与药品库', sourceKind: 'API', location: 'legacy://his', note: '患者、医嘱、药品主数据' },
  { id: 'SRC-TAX-CORE', name: '税务风险查询服务', sourceKind: 'API', location: 'api://tax-query', note: '纳税人、发票、银行流水、申报表与行业税负基准' },
  { id: 'SRC-WST-CORE', name: '校园废弃物快照服务', sourceKind: 'API', location: 'api://wst-snapshot', note: '垃圾桶、清运路线与上游告警快照' },
]

// 对象 → 锚点（按 api-sources.description 覆盖面裁定；关系取 from 端对象锚点）
const OBJECT_ANCHORS = {
  'OBJ-AML-CUSTOMER': 'SRC-AML-CORE',
  'OBJ-AML-ACCOUNT': 'SRC-AML-CORE',
  'OBJ-AML-TXN': 'SRC-AML-CORE',
  'OBJ-AML-MERCHANT': 'SRC-AML-CORE',
  'OBJ-AML-BENEFICIARY': 'SRC-AML-CORE',
  'OBJ-AML-LIST-HIT': 'SRC-AML-RISKLIST',
  'OBJ-MED-PATIENT': 'SRC-MED-HIS',
  'OBJ-MED-DRUG': 'SRC-MED-HIS',
  'OBJ-MED-ORDER': 'SRC-MED-HIS',
  'OBJ-MED-DEPT': 'SRC-MED-HIS',
  'OBJ-TAX-TAXPAYER': 'SRC-TAX-CORE',
  'OBJ-TAX-INVOICE': 'SRC-TAX-CORE',
  'OBJ-TAX-INVOICE-LINE': 'SRC-TAX-CORE',
  'OBJ-TAX-GOODS': 'SRC-TAX-CORE',
  'OBJ-TAX-TAX-RETURN': 'SRC-TAX-CORE',
  'OBJ-TAX-BANK-ACCOUNT': 'SRC-TAX-CORE',
  'OBJ-TAX-BANK-FLOW': 'SRC-TAX-CORE',
  'OBJ-TAX-EXPORT-DOC': 'SRC-TAX-CORE',
  'OBJ-TAX-FX-RECEIPT': 'SRC-TAX-CORE',
  'OBJ-TAX-INDUSTRY-BENCHMARK': 'SRC-TAX-CORE',
  'OBJ-WST-BIN': 'SRC-WST-CORE',
  'OBJ-WST-ROUTE': 'SRC-WST-CORE',
}

const k = new KStore(ROOT)
if (k.listVersions().some((v) => v.kver === 'k-2')) {
  console.error('[migrate-k2] k-2 已存在——先人工核验，勿重复迁移')
  process.exit(1)
}
const v = k.getVersion('k-1')
let snap = renameKSnapshotIds(v.snapshot)
snap = applyKSourceAnchors(snap, ANCHORS, OBJECT_ANCHORS)
const m = k.createVersionFromSnapshot(snap, {
  createdBy: 'migrate-k2（批 5 迁移脚本）',
  note:
    '批 5 ID 全量统一：OBJ→KOBJ、REL→R；登记 5 个来源锚点并回填对象/属性/关系 sourceRef'
    + '（属性继承对象/关系级锚点，待人审细化）。DRAFT——ISSUED 签发留人工。',
})
console.log(
  `[migrate-k2] created ${m.kver} (seq ${m.seq}, status ${m.status}, sources ${m.sources.length}, `
  + `objects ${snap.objects.length}, relations ${snap.relations.length}, anchors ${snap.sources.length})`,
)
