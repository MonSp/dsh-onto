/**
 * P4（存量迁移）验收：migrate-k 工具（包内 O1 → K 提案，走 K 队列人审、幂等/dry-run/对齐提案）、
 * 存量包迁移锁定（aml/med/tax-fork/wst-ops-fork 绑定 k-1 双算零冲突、ISSUED 原版未动）、
 * externalRefs 兼容开关（绑定 K 后只读兼容告警）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  KStore,
  loadPackage,
  loadPackageDetailed,
  readPackageMeta,
  savePackage,
  validatePackageDir,
  verifyDerived,
} from '../dist/index.js'
import { minimalPkg, mkWorkspace, REPO_ROOT, rmWorkspace } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')

function runCli(argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 最小可迁移包（ID 用 MIG 域标签；migrate-k 缺省 tag = 包 domain）。 */
function writeMigratablePkg(ws) {
  const dir = ws.createPackage({ name: 'mig-pkg', version: '1.0.0', domain: 'MIG' })
  const meta = readPackageMeta(dir)
  const pkg = {
    ...minimalPkg(),
    meta,
    objects: [
      { id: 'OBJ-MIG-A', name: '甲', idRule: '<a>', attributes: [{ name: 'a1', type: 'string' }] },
      { id: 'OBJ-MIG-B', name: '乙', attributes: [] },
    ],
    relations: [{ id: 'REL-MIG-AB', name: '关联', from: 'OBJ-MIG-A', to: 'OBJ-MIG-B', attributes: [] }],
    dictionaries: [{ id: 'dict-mig-k', name: '字典K', values: ['x', 'y'] }],
    behaviors: [{ id: 'BHV-MIG-X', name: '行为X', anchor: 'OBJ-MIG-A', relations: ['REL-MIG-AB'] }],
    scenarios: [],
    skillTemplates: [],
    scoreRules: [{ id: 'RULE-MIG-S1', name: '规则一', weight: 1, expression: '1' }],
    exclusionRules: [],
    fieldMaps: [],
    apiSources: [],
    sourceMaps: [],
  }
  savePackage(dir, pkg)
  return { dir, pkg }
}

/* ── migrate-k 工具 ─────────────────────────────────────────────────────── */

test('P4 migrate-k：包内 O1 → K 提案入队；dry-run 零写入；幂等；一致跳过、不一致出 update 对齐提案', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const { dir } = writeMigratablePkg(ws)

    // 1) dry-run：不登记 TAG、不写队列（1 字典 + 2 对象 + 1 关系 = 4 条提案）
    const dry = runCli(['migrate-k', '--dir', dir, '--root', root, '--dry-run'])
    assert.equal(dry.code, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.tag, 'MIG')
    assert.equal(dryOut.dryRun, true)
    assert.deepEqual(dryOut.counts, { creates: 4, updates: 0, identical: 0 })
    assert.equal(dryOut.kver, null)
    const kDry = new KStore(root)
    assert.deepEqual(kDry.listCandidates(), [], 'dry-run 不得写 K 队列')
    assert.deepEqual(kDry.listTags(), [], 'dry-run 不得登记 TAG')

    // 2) 真实执行：入队 3 条 create 提案 + 登记 TAG（幂等：再跑不产生重复）
    const run1 = runCli(['migrate-k', '--dir', dir, '--root', root])
    assert.equal(run1.code, 0, run1.stderr)
    const out1 = JSON.parse(run1.stdout)
    assert.equal(out1.tagRegistered, true)
    assert.equal(out1.counts.creates, 4)
    const k = new KStore(root)
    assert.deepEqual(k.listTags().map((t) => t.tag), ['MIG'])
    assert.equal(k.listCandidates({ status: 'pending' }).length, 4)
    const run2 = runCli(['migrate-k', '--dir', dir, '--root', root])
    assert.equal(JSON.parse(run2.stdout).counts.creates, 4, '幂等：重跑仍是同 4 条提案')
    assert.equal(k.listCandidates({ status: 'pending' }).length, 4, '幂等：队列不翻倍')

    // 3) 人审批准 + 物化 → k-1，快照与包内 O1 一致
    const ids = k.listCandidates({ status: 'pending' }).map((c) => c.id)
    for (const id of ids) k.reviewCandidate(id, 'approve', { reviewedBy: '测试主持人（人工）' })
    const made = k.materialize(ids, { createdBy: '测试主持人（人工）' })
    assert.equal(made.version.kver, 'k-1')
    assert.deepEqual(made.skipped, [])
    const snap = k.getVersion('k-1').snapshot
    assert.equal(snap.objects.length, 2)
    assert.equal(snap.relations.length, 1)
    assert.equal(snap.dicts.length, 1)

    // 4) 重跑 → 全部一致（create/update 均 0），无新提案
    const run3 = JSON.parse(runCli(['migrate-k', '--dir', dir, '--root', root]).stdout)
    assert.deepEqual(run3.counts, { creates: 0, updates: 0, identical: 4 })
    assert.equal(k.listCandidates({ status: 'pending' }).length, 0)

    // 5) 包内改一条 → 重跑出 update 对齐提案（op=update + targetId）
    const loaded = loadPackage(dir)
    loaded.objects.find((o) => o.id === 'OBJ-MIG-A').name = '甲改名'
    savePackage(dir, loaded)
    const run4 = JSON.parse(runCli(['migrate-k', '--dir', dir, '--root', root]).stdout)
    assert.deepEqual(run4.counts, { creates: 0, updates: 1, identical: 3 })
    const upd = k.listCandidates({ status: 'pending' }).find((c) => c.op === 'update')
    assert.ok(upd, '不一致须出 update 提案')
    assert.equal(upd.targetId, 'OBJ-MIG-A')
    assert.equal(upd.tag, 'MIG')
    // 批准 + 物化 → k-2 落改名
    k.reviewCandidate(upd.id, 'approve', { reviewedBy: '测试主持人（人工）' })
    const made2 = k.materialize([upd.id], { createdBy: '测试主持人（人工）' })
    assert.equal(made2.version.kver, 'k-2')
    assert.equal(made2.version.parent, 'k-1')
    assert.equal(k.getVersion('k-2').snapshot.objects.find((o) => o.id === 'OBJ-MIG-A').name, '甲改名')
    // 对齐后再跑 → 一致
    const run5 = JSON.parse(runCli(['migrate-k', '--dir', dir, '--root', root]).stdout)
    assert.deepEqual(run5.counts, { creates: 0, updates: 0, identical: 4 })
  } finally {
    rmWorkspace(root)
  }
})

/* ── 存量包迁移锁定 ─────────────────────────────────────────────────────── */

test('P4 存量迁移锁定：aml/med/tax-fork/wst-ops-fork 绑定 k-2（批 5 KOBJ/R 链接配对）双算零冲突、0 error、门禁绿；ISSUED 原版未动', () => {
  const bound = [
    ['aml', '1.0.0'],
    ['med', '1.0.0'],
    ['tax', '1.1.0'],
    ['wst-ops', '1.3.0'],
  ]
  // K 层产物在仓库根（k-1 = 4 源已签发；批 5 迁移产出 k-2 = 7 源 + KOBJ/R + 锚点，DRAFT）
  assert.ok(
    existsSync(join(REPO_ROOT, 'knowledge', 'versions', 'k-1', 'manifest.yaml')),
    '仓库根须有 knowledge/versions/k-1（P4 迁移产物，入库）',
  )
  assert.ok(
    existsSync(join(REPO_ROOT, 'knowledge', 'versions', 'k-2', 'manifest.yaml')),
    '仓库根须有 knowledge/versions/k-2（批 5 ID 全量统一迁移产物）',
  )
  for (const [dirName, version] of bound) {
    const dir = join(REPO_ROOT, 'packages', dirName, version)
    const d = loadPackageDetailed(dir)
    assert.equal(d.resolution?.ok, true, `${dirName}@${version} 须解析 k-2`)
    assert.equal(d.resolution.binding.kver, 'k-2')
    assert.ok(d.local.objects.length > 0, '包内本地 O1 保留（迁移期双轨）')
    assert.ok((d.dual.linked ?? []).length > 0, `${dirName}@${version} 须有元素级 knowledgeRef 链接`)
    assert.deepEqual(d.dual.conflicts, [], `${dirName}@${version} 双算零冲突`)
    const rep = validatePackageDir(dir)
    assert.deepEqual(rep.errors, [], `${dirName}@${version} 校验 0 error: ${JSON.stringify(rep.errors)}`)
    assert.ok(rep.info.some((i) => i.code === 'KNOWLEDGE_REF'), 'info 须含 KNOWLEDGE_REF')
    assert.ok(
      rep.warnings.some((w) => w.code === 'KNOWLEDGE_REF_UNISSUED'),
      'k-2 未签发须上墙 KNOWLEDGE_REF_UNISSUED（签发留人工）',
    )
    assert.equal(verifyDerived(dir).ok, true, `${dirName}@${version} 加载门禁绿`)
  }

  // 红线：ISSUED 原版未被迁移改动（改须 fork——tax@1.0.0 / wst-ops@1.2.0 保持原状）
  assert.equal(readPackageMeta(join(REPO_ROOT, 'packages', 'tax', '1.0.0')).knowledgeRef, undefined)
  assert.equal(readPackageMeta(join(REPO_ROOT, 'packages', 'wst-ops', '1.2.0')).knowledgeRef, undefined)
  // fork 版本为 DRAFT（迁移候选，签发是独立人工步骤）
  assert.equal(readPackageMeta(join(REPO_ROOT, 'packages', 'tax', '1.1.0')).status, 'DRAFT')
  assert.equal(readPackageMeta(join(REPO_ROOT, 'packages', 'wst-ops', '1.3.0')).status, 'DRAFT')
  // k-1（已签发）保持 4 源原状可校验——旧版本不可变且持续可用
  const k1 = JSON.parse(runCli(['k', 'show', '--version', 'k-1', '--root', REPO_ROOT]).stdout)
  assert.equal(k1.manifest.status, 'ISSUED')
  assert.equal(k1.manifest.sources.length, 4)
})

/* ── externalRefs 兼容开关 ──────────────────────────────────────────────── */

test('P4 externalRefs 兼容开关：绑定 K 后 externalRefs 只读兼容告警；未绑定包不告警', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    // K 基底（供 knowledgeRef 解析）
    const k = new KStore(root)
    k.registerTag('EXT')
    const c = k.addDraft({
      tag: 'EXT',
      targetKind: 'ObjectType',
      name: '外部对象',
      payload: { id: 'OBJ-EXT-K', name: '外部对象', attributes: [] },
      confidence: 0.9,
    })
    k.reviewCandidate(c.id, 'approve')
    k.materialize([c.id])

    const base = minimalPkg()
    // A：绑定 K + 有 externalRefs → 兼容期告警
    const dirA = ws.createPackage({
      name: 'ext-bound',
      version: '1.0.0',
      domain: 'TST',
      knowledgeRef: { version: 'kver:k-1' },
    })
    savePackage(dirA, {
      ...base,
      meta: { ...readPackageMeta(dirA), externalRefs: ['OBJ-EXT-ELSEWHERE'] },
    })
    const repA = validatePackageDir(dirA)
    assert.ok(
      repA.warnings.some((w) => w.code === 'EXTERNAL_REFS_DEPRECATED'),
      '绑定 K + externalRefs 须出只读兼容告警',
    )

    // B：未绑定 K 的存量包 → 不告警（兼容期开关只在绑定后生效）
    const dirB = ws.createPackage({ name: 'ext-legacy', version: '1.0.0', domain: 'TST' })
    savePackage(dirB, {
      ...base,
      meta: { ...readPackageMeta(dirB), externalRefs: ['OBJ-EXT-ELSEWHERE'] },
    })
    const repB = validatePackageDir(dirB)
    assert.equal(
      repB.warnings.some((w) => w.code === 'EXTERNAL_REFS_DEPRECATED'),
      false,
      '未绑定包保持现状（不告警）',
    )
  } finally {
    rmWorkspace(root)
  }
})
