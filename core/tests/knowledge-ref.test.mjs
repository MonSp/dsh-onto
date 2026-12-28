/** 三层本体 P2（B 层引用化）验收：knowledgeRef 双解析兼容 / 双算比对 / 跨层指纹 / 生成插件同分回归。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  KStore,
  PackageWorkspace,
  buildKnowledgeDualReport,
  buildModelGraph,
  buildUiMap,
  checkSourceMapsStatic,
  derivePackage,
  dumpYaml,
  extractSnapshotRows,
  findKnowledgeRoot,
  generatePlugin,
  loadPackage,
  loadPackageDetailed,
  loadYaml,
  packageKnowledgeOf,
  projectFeatures,
  readManifest,
  readPackageMeta,
  resolveKnowledgeBinding,
  runScenario,
  savePackage,
  transformSourceRows,
  validatePackageDir,
  verifyDerived,
} from '../dist/index.js'
import { mkWorkspace, minimalPkg, rmWorkspace, REPO_ROOT } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')
const SCN_WST = 'SCN-WST-HAZARD-MIX'

/** 迁移期双轨：本地 O1 先落盘，再在 package.yaml 写入 knowledgeRef（模拟存量包加绑定）。 */
function setPackageKnowledgeRef(dir, knowledgeRef) {
  const p = join(dir, 'package.yaml')
  const doc = loadYaml(readFileSync(p, 'utf8'))
  doc.knowledgeRef = knowledgeRef
  writeFileSync(p, dumpYaml(doc), 'utf8')
}

function runCli(argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 把一组 O1 元素灌进 K（字典 → 对象 → 关系；经人审批准 + 物化）。 */
function seedKFromO1(root, o1, tag = 'WST') {
  const k = new KStore(root)
  k.registerTag(tag, { description: 'P2 测试域' })
  const items = []
  for (const d of o1.dictionaries ?? []) {
    items.push({ tag, targetKind: 'Dictionary', name: d.name, payload: { ...d }, confidence: 0.99 })
  }
  for (const o of o1.objects ?? []) {
    items.push({ tag, targetKind: 'ObjectType', name: o.name, payload: { ...o }, confidence: 0.99 })
  }
  for (const r of o1.relations ?? []) {
    items.push({ tag, targetKind: 'RelationType', name: r.name, payload: { ...r }, confidence: 0.99 })
  }
  const added = items.map((it) => k.addDraft(it))
  for (const c of added) k.reviewCandidate(c.id, 'approve', { reviewedBy: 'seed' })
  const res = k.materialize(added.map((c) => c.id))
  assert.ok(res.version !== null, `K 物化失败: ${JSON.stringify(res.skipped)}`)
  return { k, kver: res.version.kver, manifest: res.version }
}

const K_O1 = {
  dictionaries: [
    { id: 'dict-k-zone', name: '区域', values: ['canteen', 'dorm'], labels: { canteen: '食堂', dorm: '宿舍' } },
  ],
  objects: [
    {
      id: 'OBJ-WST-KBIN',
      name: '桶',
      idRule: '<binId>',
      attributes: [
        { name: 'binId', type: 'string', required: true },
        { name: 'zone', type: 'enum', enumValuesRef: 'dict-k-zone' },
      ],
    },
    { id: 'OBJ-WST-KEXTRA', name: '未被引用的知识对象', attributes: [{ name: 'x', type: 'string' }] },
  ],
  relations: [{ id: 'REL-WST-KBINREL', name: '桶间相邻', from: 'OBJ-WST-KBIN', to: 'OBJ-WST-KBIN', attributes: [] }],
}

/** 最小 K 绑定业务包（O1 为空；行为/规则/场景/源映射引用 K 对象）。 */
function writeKBoundApp(ws, knowledgeRef, dirName = 'k-app') {
  const dir = ws.createPackage({ name: dirName, version: '1.0.0', domain: 'WST', knowledgeRef })
  const meta = readPackageMeta(dir)
  const pkg = {
    meta,
    objects: [],
    relations: [],
    dictionaries: [],
    behaviors: [{ id: 'BHV-WST-MIX', name: '混投', anchor: 'OBJ-WST-KBIN', relations: ['REL-WST-KBINREL'] }],
    scoreRules: [
      {
        id: 'RULE-WST-S1',
        name: '满溢风险',
        weight: 1,
        expression: 'min(1, fillRatio)',
        threshold: 0.5,
        evidenceTemplate: 'fillRatio={fillRatio}',
        featureSources: { fillRatio: 'OBJ-WST-KBIN' },
      },
    ],
    exclusionRules: [],
    skillTemplates: [{ id: 'SKL-WST-N', name: '叙述', weights: { 'RULE-WST-S1': 1 }, steps: ['候选 {candidateId}'] }],
    scenarios: [
      {
        id: 'SCN-K-1',
        name: 'K 绑定场景',
        goal: '测试',
        boundary: '仅输出候选',
        inputs: [],
        outputs: { fields: ['candidateId', 'riskScore'] },
        pipeline: [
          { stepId: 's1', stepType: 'DATA_INGEST' },
          { stepId: 's2', stepType: 'BEHAVIOR_CALL' },
          { stepId: 's3', stepType: 'RULE_EVALUATE' },
          { stepId: 's4', stepType: 'SKILL_RUN', skillRefs: ['SKL-WST-N'] },
          { stepId: 's5', stepType: 'AUDIT_CHECK' },
          { stepId: 's6', stepType: 'HUMAN_REVIEW' },
        ],
        outputContract: { mustInclude: ['candidateList', 'riskScore'], forbiddenPhrases: ['认定违规'] },
        reviewGate: { required: true, threshold: 0.5 },
        auditChecks: ['O1_CLOSED', 'O2_CLOSED', 'O3_CLOSED'],
      },
    ],
    fieldMaps: [],
    apiSources: [],
    sourceMaps: [
      {
        id: 'SM-K-BIN',
        collection: 'bins',
        objectType: 'OBJ-WST-KBIN',
        idTemplate: '<binId>',
        fields: [
          { source: 'binId', target: 'binId' },
          { source: 'zone', target: 'zone' },
        ],
      },
    ],
  }
  savePackage(dir, pkg)
  return dir
}

/* ── 双解析兼容 + 跨层闭合 + 图/特征/源映射/uimap/derive ─────────────────── */

test('P2：knowledgeRef 双解析合并 O1；validate 跨层闭合；graph/features/sourcemap/uimap/derive 消费 K 元素', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const seeded = seedKFromO1(root, K_O1)
    const dir = writeKBoundApp(ws, { version: 'kver:k-1' })

    // 1) 解析 + 合并（先包内后 K + 引用闭包）：包内为空 → 由 K 补齐**被引用**的元素；
    //    未被包引用的 OBJ-WST-KEXTRA 不进合并视图（多域共享 K 不跨域泄漏）
    const detailed = loadPackageDetailed(dir)
    assert.equal(detailed.resolution.ok, true)
    assert.equal(detailed.resolution.binding.kver, 'k-1')
    assert.equal(detailed.resolution.binding.contentDigest, seeded.manifest.contentDigest)
    assert.deepEqual(detailed.local.objects, [])
    assert.equal(detailed.pkg.objects.length, 1, 'K 引用闭包补齐（仅被引用对象）')
    assert.equal(detailed.pkg.relations.length, 1)
    assert.equal(detailed.pkg.dictionaries.length, 1)
    assert.deepEqual(detailed.dual.local.objects, [])
    assert.deepEqual([...detailed.dual.fromKnowledge.objects].sort(), ['OBJ-WST-KBIN'])
    assert.deepEqual(detailed.dual.conflicts, [])
    assert.equal(detailed.pkg.meta.knowledgeRef.version, 'kver:k-1')
    // 直接 loadPackage 同结果；WeakMap 归属信息可查
    const pkg = loadPackage(dir)
    const info = packageKnowledgeOf(pkg)
    assert.ok(info)
    assert.equal(info.resolution.ok, true)
    assert.equal(info.dual.identical.length, 0)

    // 2) 校验：跨层引用闭合（行为 anchor/relations、规则 featureSources、源映射、属性字典全过）
    const report = validatePackageDir(dir)
    assert.deepEqual(report.errors, [], JSON.stringify(report.errors))
    const kInfo = report.info.find((i) => i.code === 'KNOWLEDGE_REF')
    assert.ok(kInfo, 'info 须含 KNOWLEDGE_REF 双解析摘要')
    assert.match(kInfo.message, /k-1/)
    assert.match(kInfo.message, /K 补齐 3/)
    // K 未被引用的额外对象不记成 B 包的未引用告警
    assert.equal(
      report.warnings.some((w) => w.code === 'ID_UNREFERENCED' && w.where === 'OBJ-WST-KEXTRA'),
      false,
      'K 共享要素不计入 B 包 ID_UNREFERENCED',
    )

    // 3) graph：K 对象/关系/字典成节点；包内行为仍锚定 K 对象
    const graph = buildModelGraph({ pkg, issues: [...report.errors, ...report.warnings, ...report.info] })
    const nodeIds = new Set(graph.nodes.map((n) => n.id))
    assert.ok(nodeIds.has('OBJ-WST-KBIN'))
    assert.ok(nodeIds.has('REL-WST-KBINREL'))
    assert.ok(nodeIds.has('dict-k-zone'))
    assert.ok(nodeIds.has('BHV-WST-MIX'))

    // 4) features：K 对象属性经 featureSources 投影
    const dataset = {
      objects: [{ id: 'BIN-1', type: 'OBJ-WST-KBIN', attrs: { fillRatio: 0.8, zone: 'canteen' } }],
      relations: [],
      candidates: [{ candidateId: 'C1', objectRef: 'BIN-1', features: {}, tags: [] }],
    }
    const projected = projectFeatures(pkg, dataset, dataset.candidates)
    assert.equal(projected.candidates[0].features.fillRatio, 0.8)

    // 5) sourcemap：静态闭合通过（对象映射指向 K 对象 + 属性表来自 K）
    assert.deepEqual(
      checkSourceMapsStatic(pkg).filter((i) => i.level === 'error'),
      [],
    )

    // 6) uimap：K 对象/字典进 UI 契约
    const uiMap = buildUiMap(pkg, 'SCN-K-1')
    assert.ok(Object.keys(uiMap.objects).includes('OBJ-WST-KBIN'))
    assert.ok(Object.keys(uiMap.dicts).includes('dict-k-zone'))
    assert.equal(uiMap.dicts['dict-k-zone'].labels.canteen, '食堂')

    // 7) derive + loadgate：跨层指纹入 manifest；派生工具契约含 K 对象
    const manifest = derivePackage(dir)
    assert.equal(manifest.knowledgeRef.kver, seeded.kver)
    assert.equal(manifest.knowledgeRef.contentDigest, seeded.manifest.contentDigest)
    assert.equal(verifyDerived(dir).ok, true)
    const toolContracts = readFileSync(join(dir, 'derived', 'tool-contracts', 'tool-contracts.yaml'), 'utf8')
    assert.ok(toolContracts.includes('OBJ-WST-KBIN'), '派生工具契约须含 K 对象')
    assert.equal(readManifest(dir).knowledgeRef.kver, 'k-1')

    // 8) savePackage 不把 K 派生元素烘进包源（双解析只读视图）；再加载仍合并 K
    savePackage(dir, pkg)
    const objDoc = loadYaml(readFileSync(join(dir, 'o1-objects', 'object-types.yaml'), 'utf8'))
    assert.deepEqual(objDoc.objects, [], 'K 对象不得写进包内 O1 源文件')
    const relDoc = loadYaml(readFileSync(join(dir, 'o1-objects', 'relation-types.yaml'), 'utf8'))
    assert.deepEqual(relDoc.relations, [])
    assert.equal(existsSync(join(dir, 'o1-objects', 'dictionaries', 'dict-k-zone.yaml')), false)
    assert.equal(loadPackage(dir).objects.length, 1, '再加载仍由 K 引用闭包补齐')
    // wire 往返（JSON 拷贝丢失 WeakMap 归属）：与 K 一致的元素同样不写回包源
    const wirePkg = JSON.parse(JSON.stringify(loadPackage(dir)))
    savePackage(dir, wirePkg)
    assert.deepEqual(
      loadYaml(readFileSync(join(dir, 'o1-objects', 'object-types.yaml'), 'utf8')).objects,
      [],
      'JSON 往返后的合并模型保存也不得把 K 元素烘进包源',
    )

    // 9) CLI：validate 输出含跨层 info（跨层闭合无错误）；package create --knowledge-ref 落盘
    const cliVal = runCli(['validate', dir])
    assert.equal(cliVal.code, 0, cliVal.stderr)
    const cliReport = JSON.parse(cliVal.stdout)
    assert.equal(cliReport.errors.length, 0)
    assert.ok(cliReport.info.some((i) => i.code === 'KNOWLEDGE_REF'))

    const cliCreate = runCli([
      'package', 'create', '--name', 'cli-k', '--version', '1.0.0', '--domain', 'WST',
      '--knowledge-ref', 'kver:k-1', '--knowledge-namespace', 'default', '--root', root,
    ])
    assert.equal(cliCreate.code, 0, cliCreate.stderr)
    const cliMeta = readPackageMeta(join(root, 'packages', 'cli-k', '1.0.0'))
    assert.deepEqual(cliMeta.knowledgeRef, { version: 'kver:k-1', namespace: 'default' })
  } finally {
    rmWorkspace(root)
  }
})

/* ── 双算比对冲突 + 包内优先 + 保存过滤 ─────────────────────────────────── */

test('评审 P2-4：包内两个本地元素 knowledgeRef 指向同一 K 元素 → KNOWLEDGE_REF_DUP_TARGET（local↔K 一对一配对）', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    // K 侧先落一个知识对象（元素级 knowledgeRef 的 KOBJ-* 链接目标）
    const seeded = seedKFromO1(
      root,
      {
        dictionaries: [],
        objects: [{ id: 'KOBJ-TST-X', name: '知识对象', attributes: [{ name: 'x', type: 'string' }] }],
        relations: [],
      },
      'TST',
    )
    assert.equal(seeded.kver, 'k-1')
    const dir = ws.createPackage({ name: 'dup-link', version: '1.0.0', domain: 'TST', knowledgeRef: { version: 'kver:k-1' } })
    const meta = readPackageMeta(dir)
    const pkg = minimalPkg({
      meta,
      objects: [
        { id: 'OBJ-TST-A', name: '甲', idRule: '<c>:<a>', attributes: [{ name: 'a1', type: 'string' }], knowledgeRef: 'KOBJ-TST-X' },
        { id: 'OBJ-TST-B', name: '乙', attributes: [{ name: 'b1', type: 'float' }], knowledgeRef: 'KOBJ-TST-X' },
      ],
    })
    savePackage(dir, pkg)
    const rep = validatePackageDir(dir)
    const dup = rep.errors.filter((e) => e.code === 'KNOWLEDGE_REF_DUP_TARGET')
    assert.equal(dup.length, 1, JSON.stringify(rep.errors))
    assert.match(dup[0].message, /KOBJ-TST-X/)

    // 收敛为一对一（去掉第二个链接）→ 该 error 消失，包仍可校验
    const single = structuredClone(pkg)
    delete single.objects[1].knowledgeRef
    savePackage(dir, single)
    assert.deepEqual(validatePackageDir(dir).errors.filter((e) => e.code === 'KNOWLEDGE_REF_DUP_TARGET'), [])
  } finally {
    rmWorkspace(root)
  }
})

test('P2：双算比对——同 ID 一致/冲突（包内优先，冲突 error）；保存只写包内本地 O1；命名空间不符/缺版本', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const seeded = seedKFromO1(root, K_O1)
    const kSnapObj = {
      id: 'OBJ-WST-KBIN',
      name: '桶',
      idRule: '<binId>',
      attributes: [
        { name: 'binId', type: 'string', required: true },
        { name: 'zone', type: 'enum', enumValuesRef: 'dict-k-zone' },
      ],
    }
    const pkgK = seeded.k.getVersion('k-1').snapshot
    assert.deepEqual(pkgK.objects.find((o) => o.id === 'OBJ-WST-KBIN'), kSnapObj)

    // 1) 一致：包内本地对象与 K 同内容 → identical，无冲突
    const dirSame = ws.createPackage({
      name: 'dual-same',
      version: '1.0.0',
      domain: 'WST',
    })
    const metaSame = readPackageMeta(dirSame)
    const pkgSame = minimalPkg({
      meta: metaSame,
      objects: [structuredClone(kSnapObj)],
      relations: [],
      dictionaries: [structuredClone(pkgK.dicts[0])],
    })
    savePackage(dirSame, pkgSame)
    setPackageKnowledgeRef(dirSame, { version: 'kver:k-1' })
    const detSame = loadPackageDetailed(dirSame)
    assert.deepEqual(detSame.dual.identical.sort(), ['OBJ-WST-KBIN', 'dict-k-zone'])
    assert.deepEqual(detSame.dual.conflicts, [])
    assert.equal(validatePackageDir(dirSame).errors.some((e) => e.code === 'KNOWLEDGE_DUAL_CONFLICT'), false)

    // 2) 冲突：包内同名对象改过内容 → 包内优先 + 校验 error KNOWLEDGE_DUAL_CONFLICT
    const dirDiff = ws.createPackage({
      name: 'dual-diff',
      version: '1.0.0',
      domain: 'WST',
    })
    const metaDiff = readPackageMeta(dirDiff)
    const localObj = structuredClone(kSnapObj)
    localObj.name = '包内桶'
    localObj.attributes.push({ name: 'localOnly', type: 'string' })
    const pkgDiff = minimalPkg({
      meta: metaDiff,
      objects: [localObj],
      relations: [],
      dictionaries: [structuredClone(pkgK.dicts[0])],
    })
    savePackage(dirDiff, pkgDiff)
    setPackageKnowledgeRef(dirDiff, { version: 'kver:k-1' })
    const detDiff = loadPackageDetailed(dirDiff)
    assert.equal(detDiff.resolution.ok, true)
    assert.equal(detDiff.dual.conflicts.length, 1)
    assert.equal(detDiff.dual.conflicts[0].id, 'OBJ-WST-KBIN')
    assert.equal(detDiff.dual.conflicts[0].kind, 'object')
    // 包内优先（先包内后 K）：同 ID 用包内定义；K 独有补齐
    assert.equal(detDiff.pkg.objects.find((o) => o.id === 'OBJ-WST-KBIN').name, '包内桶')
    assert.equal(detDiff.pkg.objects.length, 1, '未被包引用的 K 元素不进合并视图（引用闭包）')
    const diffReport = validatePackageDir(dirDiff)
    const conflict = diffReport.errors.find((e) => e.code === 'KNOWLEDGE_DUAL_CONFLICT')
    assert.ok(conflict, JSON.stringify(diffReport.errors))
    assert.equal(conflict.where, 'OBJ-WST-KBIN')
    assert.ok(diffReport.info.find((i) => i.code === 'KNOWLEDGE_REF').message.includes('冲突 1'))

    // 3) 保存过滤：本地对象修改可落盘；K 独有元素不烘进包源
    const loaded = loadPackage(dirDiff)
    loaded.objects.find((o) => o.id === 'OBJ-WST-KBIN').name = '包内桶改名'
    savePackage(dirDiff, loaded)
    const savedDoc = loadYaml(readFileSync(join(dirDiff, 'o1-objects', 'object-types.yaml'), 'utf8'))
    assert.deepEqual(savedDoc.objects.map((o) => o.id), ['OBJ-WST-KBIN'], '只写本地对象（含人工修改）')
    assert.equal(savedDoc.objects[0].name, '包内桶改名')

    // 4) 命名空间不符 → KNOWLEDGE_REF_INVALID；缺版本 → KNOWLEDGE_REF_UNRESOLVED；回退包内解析
    const dirNs = ws.createPackage({
      name: 'dual-ns',
      version: '1.0.0',
      domain: 'WST',
    })
    savePackage(dirNs, minimalPkg({ meta: readPackageMeta(dirNs), objects: [structuredClone(kSnapObj)], relations: [], dictionaries: [] }))
    setPackageKnowledgeRef(dirNs, { version: 'kver:k-1', namespace: 'other-ns' })
    const detNs = loadPackageDetailed(dirNs)
    assert.equal(detNs.resolution.ok, false)
    assert.equal(detNs.resolution.code, 'KNOWLEDGE_REF_INVALID')
    assert.equal(detNs.pkg.objects.length, 1, '解析失败回退包内 O1')
    assert.ok(validatePackageDir(dirNs).errors.some((e) => e.code === 'KNOWLEDGE_REF_INVALID'))

    const dirMiss = ws.createPackage({
      name: 'dual-miss',
      version: '1.0.0',
      domain: 'WST',
    })
    savePackage(dirMiss, minimalPkg({ meta: readPackageMeta(dirMiss), objects: [structuredClone(kSnapObj)], relations: [], dictionaries: [] }))
    setPackageKnowledgeRef(dirMiss, { version: 'kver:k-99' })
    const detMiss = loadPackageDetailed(dirMiss)
    assert.equal(detMiss.resolution.ok, false)
    assert.equal(detMiss.resolution.code, 'KNOWLEDGE_REF_UNRESOLVED')
    assert.equal(detMiss.pkg.objects.length, 1)
    assert.ok(validatePackageDir(dirMiss).errors.some((e) => e.code === 'KNOWLEDGE_REF_UNRESOLVED'))

    // 5) 内容摘要引用（kver:<digest>）可解析
    const byDigest = resolveKnowledgeBinding(dirSame, {
      knowledgeRef: { version: `kver:${seeded.manifest.contentDigest}` },
    })
    assert.equal(byDigest.ok, true)
    assert.equal(byDigest.binding.kver, 'k-1')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 跨层指纹：K 新版本不影响已绑定 B；K 快照篡改 → DERIVED_DRIFT；回退派生恢复 ── */

test('P2：跨层指纹——K 新版本不触碰已绑定 B；K 快照篡改/缺失 → 门禁拒绝；回退包内派生后再绑定须重派生', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const seeded = seedKFromO1(root, K_O1)
    const dir = writeKBoundApp(ws, { version: 'kver:k-1' })
    const m1 = derivePackage(dir)
    assert.equal(verifyDerived(dir).ok, true)
    assert.equal(m1.knowledgeRef.kver, 'k-1')

    // K 追加新版本 k-2：已绑定 k-1 的 B 派生结果不受影响（快照语义）
    const extra = seeded.k.addDraft({
      tag: 'WST',
      targetKind: 'ObjectType',
      name: '新对象',
      payload: { id: 'OBJ-WST-KNEW', name: '新对象', attributes: [] },
      confidence: 0.9,
    })
    seeded.k.reviewCandidate(extra.id, 'approve')
    const v2 = seeded.k.materialize([extra.id])
    assert.equal(v2.version.kver, 'k-2')
    assert.equal(verifyDerived(dir).ok, true, 'K 新版本不触碰已绑定 B')
    const m2 = derivePackage(dir)
    assert.equal(m2.sourceDigest, m1.sourceDigest, 'K 新版本不改 B 源指纹')
    assert.equal(m2.knowledgeRef.kver, 'k-1', '仍绑定原快照版本')
    assert.equal(verifyDerived(dir).ok, true)
    assert.equal(loadPackage(dir).objects.length, 1, '仍只见 k-1 快照内被引用对象（k-2 新对象不入视图）')

    // K 快照篡改 → 解析报 K_VERSION_DRIFT；门禁拒绝加载；validate 上墙
    const kObjPath = join(root, 'knowledge', 'versions', 'k-1', 'objects.yaml')
    const original = readFileSync(kObjPath, 'utf8')
    writeFileSync(kObjPath, `${original}# tampered\n`, 'utf8')
    const tampered = verifyDerived(dir)
    assert.equal(tampered.ok, false)
    assert.equal(tampered.code, 'DERIVED_DRIFT')
    assert.match(tampered.reason, /knowledge/i)
    const detTampered = loadPackageDetailed(dir)
    assert.equal(detTampered.resolution.ok, false)
    assert.equal(detTampered.resolution.code, 'K_VERSION_DRIFT')
    assert.ok(validatePackageDir(dir).errors.some((e) => e.code === 'K_VERSION_DRIFT'))
    writeFileSync(kObjPath, original, 'utf8')
    assert.equal(verifyDerived(dir).ok, true, '恢复后门禁复绿')

    // K 快照 manifest 源清单重复 path（重算 digest）→ resolveKnowledgeBinding 拒收 K_VERSION_DRIFT（反自证）
    const kManifestPath = join(root, 'knowledge', 'versions', 'k-1', 'manifest.yaml')
    const origManifestText = readFileSync(kManifestPath, 'utf8')
    const mDoc = loadYaml(origManifestText)
    mDoc.sources = [...mDoc.sources, { ...mDoc.sources[0] }]
    mDoc.contentDigest = createHash('sha256')
      .update(mDoc.sources.map((s) => `${s.path}:${s.sha256}`).join('\n'), 'utf8')
      .digest('hex')
    writeFileSync(kManifestPath, dumpYaml(mDoc), 'utf8')
    const dupRes = resolveKnowledgeBinding(dir, readPackageMeta(dir))
    assert.equal(dupRes.ok, false)
    assert.equal(dupRes.code, 'K_VERSION_DRIFT')
    assert.match(dupRes.reason, /重复 path/)
    writeFileSync(kManifestPath, origManifestText, 'utf8')
    assert.equal(verifyDerived(dir).ok, true, '恢复后门禁复绿（manifest）')

    // 回退派生：无 K 时用包内 O1 派生（manifest 无 knowledgeRef）→ 门禁放行；
    // K 出现后须重派生（fail-closed：manifest knowledgeRef missing）
    const ws2 = mkWorkspace()
    try {
      const base = minimalPkg()
      const dir2 = ws2.createPackage({
        name: 'test-pkg',
        version: '1.0.0',
        domain: 'TST',
        knowledgeRef: { version: 'kver:k-1' },
      })
      const meta2 = readPackageMeta(dir2)
      const local = { ...base, meta: { ...meta2 } }
      savePackage(dir2, local)
      const fallbackManifest = derivePackage(dir2)
      assert.equal(fallbackManifest.knowledgeRef, undefined, 'K 缺失时回退包内解析（manifest 不记绑定）')
      assert.equal(verifyDerived(dir2).ok, true)
      assert.ok(validatePackageDir(dir2).errors.some((e) => e.code === 'KNOWLEDGE_REF_UNRESOLVED'))

      // K 出现（k-1 内容 = 包内 O1 的子集口径：字典/对象/关系）
      seedKFromO1(ws2.root, {
        dictionaries: base.dictionaries,
        objects: base.objects,
        relations: base.relations,
      }, 'TST')
      const afterK = verifyDerived(dir2)
      assert.equal(afterK.ok, false, 'K 出现后旧回退派生须拒绝，要求重派生')
      assert.equal(afterK.code, 'DERIVED_DRIFT')
      assert.match(afterK.reason, /knowledge/i)
      const rebound = derivePackage(dir2)
      assert.equal(rebound.knowledgeRef.kver, 'k-1')
      assert.equal(verifyDerived(dir2).ok, true)
      // 包内与 K 一致：无 KNOWLEDGE_DUAL_CONFLICT
      const v = validatePackageDir(dir2)
      assert.equal(v.errors.some((e) => e.code === 'KNOWLEDGE_DUAL_CONFLICT'), false, JSON.stringify(v.errors))
    } finally {
      rmWorkspace(ws2.root)
    }

    // host profile 布局（dataDir/workspace/packages + dataDir/knowledge）：反推 K 根命中父级 knowledge
    const dataDir = join(root, 'profile-host')
    const kStore = new KStore(dataDir)
    kStore.registerTag('WST')
    const c = kStore.addDraft({ tag: 'WST', targetKind: 'ObjectType', name: '桶', payload: { id: 'OBJ-WST-KBIN', name: '桶', attributes: [] }, confidence: 0.9 })
    kStore.reviewCandidate(c.id, 'approve')
    kStore.materialize([c.id])
    const hostWs = new PackageWorkspace(join(dataDir, 'workspace'))
    const hostDir = hostWs.createPackage({ name: 'host-app', version: '1.0.0', domain: 'WST', knowledgeRef: { version: 'kver:k-1' } })
    const hostBase = minimalPkg({
      meta: readPackageMeta(hostDir),
      objects: [],
      relations: [],
      dictionaries: [],
      // 行为锚定 K 对象 → 引用闭包把 OBJ-WST-KBIN 拉进合并视图
      behaviors: [{ id: 'BHV-WST-MIX', name: '混投', anchor: 'OBJ-WST-KBIN', relations: [] }],
    })
    savePackage(hostDir, hostBase)
    assert.equal(findKnowledgeRoot(hostDir), join(dataDir, 'knowledge'))
    const hostRes = resolveKnowledgeBinding(hostDir, { knowledgeRef: { version: 'kver:k-1' } })
    assert.equal(hostRes.ok, true)
    assert.equal(loadPackage(hostDir).objects[0].id, 'OBJ-WST-KBIN', '宿主布局下引用闭包拉入 K 对象')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 生成插件同分回归（K 绑定包 = 去掉包内 O1，O1 来自 K 快照） ───────────── */

function runGeneratedE2E(outDir) {
  const nm = join(outDir, 'node_modules', '@dsh-onto')
  mkdirSync(nm, { recursive: true })
  const coreLink = join(nm, 'core')
  if (!existsSync(coreLink)) symlinkSync(join(REPO_ROOT, 'core'), coreLink, 'junction')
  try {
    execFileSync(process.execPath, ['--test', join(outDir, 'tests', 'run-e2e.test.mjs')], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  } catch (e) {
    assert.fail(`生成物 e2e 失败:\n${e.stdout ?? ''}\n${e.stderr ?? ''}`)
  }
}

test('P2 生成插件同分回归：K 绑定包（包内 O1 清空）生成插件与原始包逐候选同分；生成物 e2e 通过', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const origDir = join(REPO_ROOT, 'packages', 'wst', '1.0.0')
    const origPkg = loadPackage(origDir)
    // 1) K 快照来自原包 O1（字典 → 对象 → 关系）
    const seeded = seedKFromO1(
      root,
      { dictionaries: origPkg.dictionaries, objects: origPkg.objects, relations: origPkg.relations },
      'WST',
    )
    // 2) 拷 WST 包改为 K 绑定：清空包内 O1 源文件、package.yaml 加 knowledgeRef（其余 B 内容原样）
    const dir = ws.versionDir('wst-ops', '1.0.0')
    cpSync(origDir, dir, { recursive: true })
    writeFileSync(join(dir, 'o1-objects', 'object-types.yaml'), 'kind: O1ObjectTypes\nobjects: []\n', 'utf8')
    writeFileSync(join(dir, 'o1-objects', 'relation-types.yaml'), 'kind: O1RelationTypes\nrelations: []\n', 'utf8')
    rmSync(join(dir, 'o1-objects', 'dictionaries'), { recursive: true, force: true })
    const metaPath = join(dir, 'package.yaml')
    const metaDoc = loadYaml(readFileSync(metaPath, 'utf8'))
    metaDoc.knowledgeRef = { version: `kver:${seeded.kver}` }
    metaDoc.status = 'ISSUED'
    metaDoc.issueRecord = [{ version: '1.0.0', issuedAt: '2026-11-22T00:00:00Z', issuedBy: '测试主持人（人工）' }]
    writeFileSync(metaPath, dumpYaml(metaDoc), 'utf8')

    // 3) 跨层派生 + 门禁：O1 来自 K；manifest 记绑定
    const manifest = derivePackage(dir)
    assert.equal(manifest.knowledgeRef.kver, seeded.kver)
    assert.equal(verifyDerived(dir).ok, true)
    const boundPkg = loadPackage(dir)
    assert.equal(boundPkg.objects.length, origPkg.objects.length, 'K 对象补齐')
    assert.equal(boundPkg.relations.length, origPkg.relations.length)
    assert.equal(boundPkg.dictionaries.length, origPkg.dictionaries.length)

    // 4) 同夹具同分：K 绑定包 vs 原始包逐候选同分/同命中
    const snapshot = JSON.parse(readFileSync(join(REPO_ROOT, 'mock-services', 'wst-api', 'data', 'snapshot.json'), 'utf8'))
    const shape = origPkg.apiSources.find((s) => s.id === 'SRC-WST-CORE').shape
    const dataset = transformSourceRows({ rows: extractSnapshotRows(snapshot, shape), maps: origPkg.sourceMaps }).dataset
    const base = runScenario(origDir, SCN_WST, dataset)
    const bound = runScenario(dir, SCN_WST, dataset)
    const proj = (r) =>
      [...r.candidates]
        .map((c) => `${c.candidateId}@${Math.round(c.riskScore * 1e6)}|${[...c.hitRuleIds].sort().join(',')}`)
        .sort()
    assert.deepEqual(proj(bound), proj(base), 'K 绑定包与原始包逐候选同分同命中')
    assert.deepEqual(bound.excluded, base.excluded)
    assert.equal(bound.audit.passed, true)
    assert.equal(bound.humanReviewRequired, true)

    // 5) 生成插件：uimap 冻结 K 对象/字典；生成物 e2e 真跑通过（运行期 loadPackage 解析 K）
    const outDir = join(root, 'gen-k')
    const result = generatePlugin({ versionDir: dir, scenarioId: SCN_WST, sourceId: 'SRC-WST-CORE', outDir })
    assert.equal(result.warnings.length, 0, JSON.stringify(result.warnings))
    const uiMapTs = readFileSync(join(outDir, 'src', 'uimap.ts'), 'utf8')
    const uiMap = JSON.parse(uiMapTs.slice(uiMapTs.indexOf('{', uiMapTs.indexOf('UI_MAP'))))
    assert.ok(Object.keys(uiMap.objects).includes('OBJ-WST-BIN'), 'uimap 冻结来自 K 的对象')
    assert.ok(Object.keys(uiMap.dicts).includes('dict-wst-zone'))
    runGeneratedE2E(outDir)
  } finally {
    rmWorkspace(root)
  }
})

/* ── 收口（PR#55 审阅建议①②）：K 签发态门禁 + 归档随行 K 快照 ────────────── */

test('收口①：包签发前 K 必须 ISSUED——DRAFT K 拒签（KNOWLEDGE_REF_UNISSUED）+ validate warn 同口径；K 签发不触碰已派生 B', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const seeded = seedKFromO1(root, K_O1)
    const dir = writeKBoundApp(ws, { version: `kver:${seeded.kver}` }, 'k-gate')
    derivePackage(dir)
    assert.equal(verifyDerived(dir).ok, true)

    // K 未签发（物化即 DRAFT）：validate warn 上墙（不阻断迁移期），签发硬门拒
    const rep = validatePackageDir(dir)
    assert.ok(
      rep.warnings.some((w) => w.code === 'KNOWLEDGE_REF_UNISSUED'),
      `须有 KNOWLEDGE_REF_UNISSUED warn: ${JSON.stringify(rep.warnings)}`,
    )
    ws.transition('k-gate', '1.0.0', 'IN_REVIEW')
    assert.throws(
      () => ws.transition('k-gate', '1.0.0', 'ISSUED', '张三（人工）'),
      (e) => e.code === 'KNOWLEDGE_REF_UNISSUED',
      'K 未签发时包签发必须被拒',
    )
    assert.equal(readPackageMeta(dir).status, 'IN_REVIEW', '拒签不得写状态')
    // 送审改写 package.yaml → 同事务重派生（与 wire/CLI transition 后重派生同口径）
    derivePackage(dir)
    assert.equal(verifyDerived(dir).ok, true)

    // K 走完治理（送审 → 人工签发）后放行
    seeded.k.transition(seeded.kver, 'IN_REVIEW')
    seeded.k.transition(seeded.kver, 'ISSUED', { issuedBy: '验收主持人' })
    // K 签发态跃迁不记入派生 manifest → 已派生 B 无需重派生、门禁不误报
    const gAfter = verifyDerived(dir); assert.equal(gAfter.ok, true, 'K 签发不触碰已派生 B（manifest 不记签发态）: ' + JSON.stringify(gAfter))
    const rep2 = validatePackageDir(dir)
    assert.ok(!rep2.warnings.some((w) => w.code === 'KNOWLEDGE_REF_UNISSUED'), 'K 已签发后 warn 消失')
    ws.transition('k-gate', '1.0.0', 'ISSUED', '张三（人工）')
    assert.equal(readPackageMeta(dir).status, 'ISSUED')
    assert.equal(readPackageMeta(dir).issueRecord.length, 1, '签发留痕完整')
  } finally {
    rmWorkspace(root)
  }
})

test('收口①b：K 快照缺失时绑定包拒签（fail-closed KNOWLEDGE_REF_UNRESOLVED，不留半写状态）', () => {
  const ws = mkWorkspace()
  const root = ws.root
  try {
    const dir = ws.createPackage({
      name: 'k-miss',
      version: '1.0.0',
      domain: 'WST',
      knowledgeRef: { version: 'kver:k-99' },
    })
    ws.transition('k-miss', '1.0.0', 'IN_REVIEW')
    assert.throws(
      () => ws.transition('k-miss', '1.0.0', 'ISSUED', '张三（人工）'),
      (e) => e.code === 'KNOWLEDGE_REF_UNRESOLVED',
      'K 不可解析时包签发必须被拒',
    )
    assert.equal(readPackageMeta(dir).status, 'IN_REVIEW', '拒签不得写状态')
  } finally {
    rmWorkspace(root)
  }
})

test('收口②：绑定包 JSON 归档随行 K 快照——导出自包含、导入新工作区即解析（跨部署搬运）+ 恶意形状拒收不留半写', () => {
  const src = mkWorkspace()
  try {
    const seeded = seedKFromO1(src.root, K_O1)
    const dir = writeKBoundApp(src, { version: `kver:${seeded.kver}` }, 'k-ship')
    derivePackage(dir)

    const archive = src.exportVersion('k-ship', '1.0.0')
    assert.ok(archive.knowledge, '绑定包归档须随行 K 快照')
    assert.deepEqual(Object.keys(archive.knowledge.versions), [seeded.kver])
    assert.equal(Object.keys(archive.knowledge.versions[seeded.kver]).length, 8, 'manifest + 七源文件（批 1）')
    assert.equal(typeof archive.knowledge.index, 'string', 'K 索引随行')
    const wire = JSON.parse(JSON.stringify(archive)) // wire JSON 往返同形

    // 新工作区（原本无 K）导入 → K 落盘 → 解析成功、无 UNRESOLVED、派生/门禁绿
    const dst = mkWorkspace()
    try {
      const dir2 = dst.importVersion(wire)
      assert.ok(
        existsSync(join(dst.root, 'knowledge', 'versions', seeded.kver, 'manifest.yaml')),
        '导入须把随行 K 快照落到目标工作区',
      )
      const kres = resolveKnowledgeBinding(dir2, readPackageMeta(dir2))
      assert.equal(kres.ok, true, kres.ok === false ? kres.reason : '')
      const rep = validatePackageDir(dir2)
      assert.ok(
        !rep.errors.some((e) => e.code === 'KNOWLEDGE_REF_UNRESOLVED'),
        `导入后不得再报 K 缺失: ${JSON.stringify(rep.errors)}`,
      )
      const m = derivePackage(dir2)
      assert.equal(m.knowledgeRef.kver, seeded.kver)
      assert.equal(verifyDerived(dir2).ok, true)
      const idx = loadYaml(readFileSync(join(dst.root, 'knowledge', 'index.yaml'), 'utf8'))
      assert.equal(idx.namespace, 'default', '索引随行')
      // 幂等：同名同版本再导入拒绝
      assert.throws(() => dst.importVersion(wire), (e) => e.code === 'PACKAGE_EXISTS')
    } finally {
      rmWorkspace(dst.root)
    }

    // 恶意随行形状（非法 kver）：先校验后落盘——整体拒收、不留半写状态
    const bad = JSON.parse(JSON.stringify(archive))
    bad.knowledge.versions = { '../../evil': { 'manifest.yaml': 'x' } }
    const dst2 = mkWorkspace()
    try {
      assert.throws(() => dst2.importVersion(bad), (e) => e.code === 'PACKAGE_MALFORMED')
      assert.ok(!existsSync(join(dst2.root, 'packages', 'k-ship')), '形状拒收不得留半写包')
    } finally {
      rmWorkspace(dst2.root)
    }
  } finally {
    rmWorkspace(src.root)
  }
})
