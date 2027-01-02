/**
 * T1 机器辅助构建入口 · agent 工具执行体纯函数验收：
 * exploreSourceForTool（已有对象映射不重复建议/空集合跳过/0 行 INVALID_ARGS/数组入参归一/
 * 诊断去值不回显原始单元格值/draft 只入 pending/不写包）
 * parseKnowledgeForTool（heuristic 解析/幂等/缺参 INVALID_ARGS/原料不存在 NOT_FOUND）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KnowledgeStore, PackageWorkspace, loadPackage } from '@dsh-onto/core'
import { exploreSourceForTool, parseKnowledgeForTool } from '../dist/agent-tools.js'

const REPO = fileURLToPath(new URL('../../', import.meta.url))

/** 去掉 wst-ops 副本中的对象级源映射（SM-WST-BIN / SM-WST-ROUTE），保留 relation/candidate/behavior 映射。 */
function stripObjectMaps(pkgDir) {
  const p = join(pkgDir, 'bindings', 'source-maps.yaml')
  const lines = readFileSync(p, 'utf8').split(/\r?\n/)
  const out = []
  let skip = false
  for (const line of lines) {
    if (/^  - id:/.test(line)) skip = /^  - id: SM-WST-(BIN|ROUTE)\s*$/.test(line)
    if (!skip) out.push(line)
  }
  writeFileSync(p, out.join('\n'), 'utf8')
}

/** 把 wst-ops 副本的 shape 改为 page-mode（collections），可选附带 collectionPaths 单一集合键。 */
function setCollectionsMode(pkgDir, collectionPaths) {
  const p = join(pkgDir, 'bindings', 'api-sources.yaml')
  const lines = readFileSync(p, 'utf8').split(/\r?\n/)
  const idx = lines.findIndex((l) => /^\s+shape:\s*$/.test(l))
  assert.ok(idx > 0, 'fixture api-sources.yaml 应有 shape 块')
  const block = [
    '    shape:',
    '      mode: collections',
    "      collectionPath: '/api/v1/{collection}'",
  ]
  if (collectionPaths !== undefined) {
    block.push('      collectionPaths:')
    for (const [k, v] of Object.entries(collectionPaths)) block.push(`        ${k}: ${v}`)
  }
  block.push('      pagination: { mode: none }')
  writeFileSync(p, [...lines.slice(0, idx), ...block, ''].join('\n'), 'utf8')
}

function mkFixture(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'onto-explore-tools-'))
  const wsRoot = join(root, 'workspace')
  const dir = join(wsRoot, 'packages', 'wst-ops', '1.1.0')
  mkdirSync(join(wsRoot, 'packages', 'wst-ops'), { recursive: true })
  cpSync(join(REPO, 'packages', 'wst-ops', '1.1.0'), dir, { recursive: true })
  if (opts.stripMaps === true) stripObjectMaps(dir)
  if (opts.pageMode === true) setCollectionsMode(dir, opts.collectionPaths)
  const ws = new PackageWorkspace(wsRoot)
  const knowledge = new KnowledgeStore(root)
  return { root, ws, knowledge, dir, dispose: () => rmSync(root, { recursive: true, force: true }) }
}

const SAMPLE = {
  bins: [
    {
      binId: 'B1',
      binNo: 'B01',
      zone: 'canteen',
      wasteType: 'kitchen',
      fillLevel: 0.5,
      lastEmptiedAt: '2026-11-11T10:00:00+08:00',
      secret: 'SENSITIVE_ROW_VALUE',
    },
  ],
  routes: [
    { routeId: 'R1', routeNo: 'R01', stopCount: 1, plannedMinutes: 5, covers: ['B1'], secret: 'SENSITIVE_ROW_VALUE' },
  ],
}

test('exploreSourceForTool：原样 wst-ops（已有对象映射）不重复建议/草案；空集合单列；不写包', () => {
  const f = mkFixture()
  try {
    const before = loadPackage(f.dir).sourceMaps.length
    const out = exploreSourceForTool({
      ws: f.ws,
      knowledge: f.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: SAMPLE,
      collections: ['bins', 'routes'],
      draft: true,
    })
    assert.equal(out.origin, 'data:inline')
    assert.deepEqual(out.collections, ['bins', 'routes', 'dumps', 'alerts'], 'snapshot shape 的集合键')
    assert.equal(out.humanReviewRequired, true)
    assert.deepEqual(out.suggestions, [], '既有对象源映射覆盖 bins/routes → 不重复建议')
    assert.deepEqual(out.alreadyMappedCollections, ['bins', 'routes'])
    assert.deepEqual(out.emptyCollections, ['dumps', 'alerts'], '空样本集合不出建议')
    assert.ok(Array.isArray(out.diagnostics))
    assert.ok(Array.isArray(out.coverage) && out.coverage.some((c) => c.objectType === 'OBJ-WST-BIN'))
    assert.ok(
      out.gaps.some((g) => g.includes('已由既有对象源映射覆盖的集合（未重复建议）：bins, routes')),
      JSON.stringify(out.gaps),
    )
    assert.ok(
      out.gaps.some((g) => g.includes('空样本集合（无样本行或行内无字段，未出建议）：dumps, alerts')),
      JSON.stringify(out.gaps),
    )
    assert.deepEqual(out.drafts, [], '不产重复草案')
    assert.equal(f.knowledge.listCandidates({ packageId: 'wst-ops' }).length, 0, '未入队')
    assert.equal(f.knowledge.listSources('wst-ops').length, 0, '无有效草案不写原料库')
    assert.equal(JSON.stringify(out).includes('SENSITIVE_ROW_VALUE'), false, '不回显原始行正文')
    assert.equal(loadPackage(f.dir).sourceMaps.length, before, '不写包')
  } finally {
    f.dispose()
  }
})

test('exploreSourceForTool：去掉对象映射的副本 → 正常建议/草案 pending+forcedReview（幂等、不写包、不回显行正文）', () => {
  const f = mkFixture({ stripMaps: true })
  try {
    const before = loadPackage(f.dir).sourceMaps.length
    const out = exploreSourceForTool({
      ws: f.ws,
      knowledge: f.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: SAMPLE,
      collections: ['bins', 'routes'],
    })
    assert.equal(out.origin, 'data:inline')
    assert.deepEqual(out.collections, ['bins', 'routes', 'dumps', 'alerts'], 'snapshot shape 的集合键')
    assert.equal(out.humanReviewRequired, true)
    assert.equal(out.suggestions.length, 2)
    const bins = out.suggestions.find((s) => s.collection === 'bins')
    assert.ok(bins, 'bins 集合应出映射建议')
    assert.equal(bins.objectType, 'OBJ-WST-BIN')
    assert.equal(bins.map.idTemplate, '<binId>')
    assert.equal(bins.confidence, 0.6)
    const routes = out.suggestions.find((s) => s.collection === 'routes')
    assert.ok(routes, 'routes 集合应出映射建议')
    assert.equal(routes.objectType, 'OBJ-WST-ROUTE')
    assert.equal(routes.map.idTemplate, '<routeId>')
    assert.deepEqual(out.alreadyMappedCollections, [])
    assert.deepEqual(out.emptyCollections, ['dumps', 'alerts'])
    assert.ok(Array.isArray(out.diagnostics))
    assert.ok(Array.isArray(out.coverage) && out.coverage.some((c) => c.objectType === 'OBJ-WST-BIN'))
    assert.equal('drafts' in out, false, 'draft 缺省 false 不入队')
    assert.equal(JSON.stringify(out).includes('SENSITIVE_ROW_VALUE'), false, '不回显原始行正文')
    assert.equal(f.knowledge.listCandidates({ packageId: 'wst-ops' }).length, 0, '未入队')
    assert.equal(loadPackage(f.dir).sourceMaps.length, before, '不写包')

    const withDraft = exploreSourceForTool({
      ws: f.ws,
      knowledge: f.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: SAMPLE,
      collections: ['bins', 'routes'],
      draft: true,
    })
    const drafts = withDraft.drafts
    assert.ok(Array.isArray(drafts) && drafts.length === 2)
    assert.ok(drafts.length === withDraft.suggestions.length)
    for (const d of drafts) {
      assert.equal(typeof d.id, 'string')
      assert.equal(typeof d.name, 'string')
    }
    const cands = f.knowledge.listCandidates({ packageId: 'wst-ops' })
    assert.equal(cands.length, drafts.length)
    assert.ok(cands.every((c) => c.targetKind === 'SourceMap'))
    assert.ok(cands.every((c) => c.status === 'pending'))
    assert.ok(cands.every((c) => c.forcedReview === true), 'confidence 0.6 < 0.75 → forcedReview')
    assert.ok(cands.every((c) => c.conclusionLike === false))
    assert.ok(cands.every((c) => typeof c.provenance?.sourceId === 'string' && c.provenance.sourceId !== ''))
    const sources = f.knowledge.listSources('wst-ops')
    assert.equal(sources.length, 1)
    assert.equal(sources[0].sourceType, 'SCHEMA_API')
    assert.equal(loadPackage(f.dir).sourceMaps.length, before, '草案只入 pending，不直写包')

    // 二次同输入：原料 sha256 幂等、草案同 key 就地更新（不重复新增）
    const again = exploreSourceForTool({
      ws: f.ws,
      knowledge: f.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: SAMPLE,
      collections: ['bins', 'routes'],
      draft: true,
    })
    assert.equal(f.knowledge.listSources('wst-ops').length, 1, 'SCHEMA_API 原料 sha256 幂等')
    assert.equal(f.knowledge.listCandidates({ packageId: 'wst-ops' }).length, drafts.length, '草案不重复')
    assert.deepEqual(again.drafts.map((d) => d.id).sort(), drafts.map((d) => d.id).sort())
  } finally {
    f.dispose()
  }
})

test('exploreSourceForTool：诊断去值——不回显原始单元格值（date/enum/extra），保留 code/字段名/期望类型/dictId', () => {
  const f = mkFixture()
  try {
    const dirty = {
      bins: [
        {
          binId: 'B1',
          binNo: 'B01',
          zone: 'SENSITIVE_ZONE_CELL',
          wasteType: 'kitchen',
          fillLevel: 0.5,
          lastEmptiedAt: 'SENSITIVE_TIME_CELL',
          secret: 'SENSITIVE_ROW_VALUE',
        },
      ],
      routes: [],
    }
    const out = exploreSourceForTool({
      ws: f.ws,
      knowledge: f.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: dirty,
    })
    const json = JSON.stringify(out)
    for (const sentinel of ['SENSITIVE_TIME_CELL', 'SENSITIVE_ZONE_CELL', 'SENSITIVE_ROW_VALUE']) {
      assert.equal(json.includes(sentinel), false, `摘要泄露原始值：${sentinel}`)
    }
    const typeDiags = out.diagnostics.filter((d) => d.code === 'SM_TYPE_MISMATCH')
    const dateDiag = typeDiags.find((d) => d.message.includes('lastEmptiedAt'))
    assert.ok(dateDiag, `缺日期类型诊断：${JSON.stringify(out.diagnostics)}`)
    assert.match(dateDiag.message, /期望 date/)
    assert.equal(dateDiag.message.includes('SENSITIVE_TIME_CELL'), false)
    const enumDiag = typeDiags.find((d) => d.message.includes('zone'))
    assert.ok(enumDiag, `缺枚举类型诊断：${JSON.stringify(out.diagnostics)}`)
    assert.match(enumDiag.message, /dict-wst-zone/)
    assert.equal(enumDiag.message.includes('SENSITIVE_ZONE_CELL'), false)
  } finally {
    f.dispose()
  }
})

test('exploreSourceForTool：数组入参归一（page-mode 单集合）；snapshot 数组 / 多键无法归属 → INVALID_ARGS', () => {
  const arr = [
    {
      binId: 'B1',
      binNo: 'B01',
      zone: 'canteen',
      wasteType: 'kitchen',
      fillLevel: 0.5,
      lastEmptiedAt: '2026-11-11T10:00:00+08:00',
      secret: 'SENSITIVE_ROW_VALUE',
    },
  ]
  // snapshot shape 数组：无法归属 → INVALID_ARGS
  const snap = mkFixture()
  try {
    assert.throws(
      () => exploreSourceForTool({ ws: snap.ws, knowledge: snap.knowledge, name: 'wst-ops', version: '1.1.0', data: arr }),
      (e) => e.code === 'INVALID_ARGS' && /snapshot|无法归属|单集合/.test(e.message),
    )
  } finally {
    snap.dispose()
  }
  // page-mode 显式单一 collection：正常建议/摘要，不回显原始值
  const page = mkFixture({ stripMaps: true, pageMode: true })
  try {
    const out = exploreSourceForTool({
      ws: page.ws,
      knowledge: page.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: arr,
      collections: ['bins'],
    })
    assert.equal(out.origin, 'data:inline')
    assert.deepEqual(out.collections, ['bins'])
    assert.equal(out.suggestions.length, 1)
    assert.equal(out.suggestions[0].collection, 'bins')
    assert.equal(out.suggestions[0].objectType, 'OBJ-WST-BIN')
    assert.equal(JSON.stringify(out).includes('SENSITIVE_ROW_VALUE'), false)
    assert.throws(
      () => exploreSourceForTool({
        ws: page.ws,
        knowledge: page.knowledge,
        name: 'wst-ops',
        version: '1.1.0',
        data: [],
        collections: ['bins'],
      }),
      (e) => e.code === 'INVALID_ARGS' && /0 行|未匹配到集合/.test(e.message),
    )
  } finally {
    page.dispose()
  }
  // page-mode 不给 collections：shape 唯一集合键 → 自动归属
  const shapeKey = mkFixture({ stripMaps: true, pageMode: true, collectionPaths: { bins: 'bins' } })
  try {
    const out = exploreSourceForTool({
      ws: shapeKey.ws,
      knowledge: shapeKey.knowledge,
      name: 'wst-ops',
      version: '1.1.0',
      data: arr,
    })
    assert.deepEqual(out.collections, ['bins'])
    assert.equal(out.suggestions.length, 1)
    assert.equal(out.suggestions[0].collection, 'bins')
  } finally {
    shapeKey.dispose()
  }
})

test('exploreSourceForTool：缺参/错型/0 行 → INVALID_ARGS；包不存在 → NOT_FOUND', () => {
  const f = mkFixture()
  try {
    const base = { ws: f.ws, knowledge: f.knowledge, name: 'wst-ops', version: '1.1.0', data: SAMPLE }
    const cases = [
      [{ ...base, name: '' }, 'INVALID_ARGS'],
      [{ ...base, version: undefined }, 'INVALID_ARGS'],
      [{ ...base, data: undefined }, 'INVALID_ARGS'],
      [{ ...base, data: 'path/to/file.json' }, 'INVALID_ARGS'],
      [{ ...base, data: null }, 'INVALID_ARGS'],
      [{ ...base, collections: 'bins' }, 'INVALID_ARGS'],
      [{ ...base, collections: [] }, 'INVALID_ARGS'],
      [{ ...base, collections: [123] }, 'INVALID_ARGS'],
      [{ ...base, draft: 'yes' }, 'INVALID_ARGS'],
      [{ ...base, sourceId: 42 }, 'INVALID_ARGS'],
      [{ ...base, sourceId: 'SRC-NOPE' }, 'INVALID_ARGS'],
      [{ ...base, name: 'no-such-pkg', version: '9.9.9' }, 'NOT_FOUND'],
      [{ ...base, data: {} }, 'INVALID_ARGS'],
      [{ ...base, data: { bins: [], routes: [] } }, 'INVALID_ARGS'],
      [{ ...base, data: [] }, 'INVALID_ARGS'],
    ]
    for (const [input, code] of cases) {
      assert.throws(
        () => exploreSourceForTool(input),
        (e) => e.code === code,
        `期望 ${code}: ${JSON.stringify({ ...input, data: typeof input.data })}`,
      )
    }
    assert.throws(
      () => exploreSourceForTool({ ...base, data: {} }),
      (e) => e.code === 'INVALID_ARGS' && /0 行/.test(e.message) && /未匹配到集合/.test(e.message),
    )
  } finally {
    f.dispose()
  }
})

test('parseKnowledgeForTool：heuristic 解析产出 added 摘要；幂等；缺参 INVALID_ARGS；原料不存在 NOT_FOUND', async () => {
  const f = mkFixture()
  try {
    const src = f.knowledge.uploadSource({
      packageId: 'wst-ops',
      sourceType: 'SCHEMA_API',
      name: 'schema',
      content: 'bin_id: string\nzone: string\nPOST /api/v1/bins',
    })
    const out = await parseKnowledgeForTool(f.knowledge, { sourceId: src.id })
    assert.equal(out.engine, 'heuristic')
    assert.ok(out.report.received > 0)
    assert.ok(Array.isArray(out.added) && out.added.length > 0)
    for (const a of out.added) {
      assert.equal(typeof a.id, 'string')
      assert.ok(['O1', 'O2', 'O3'].includes(a.layer))
      assert.equal(typeof a.kind, 'string')
      assert.equal(typeof a.name, 'string')
      assert.equal(typeof a.confidence, 'number')
      assert.equal(typeof a.forcedReview, 'boolean')
    }
    // 只产 pending 草案
    const cands = f.knowledge.listCandidates({ packageId: 'wst-ops' })
    assert.equal(cands.length, out.added.length)
    assert.ok(cands.every((c) => c.status === 'pending'))

    // 二次解析幂等（同源同项跳过）
    const again = await parseKnowledgeForTool(f.knowledge, { sourceId: src.id })
    assert.equal(again.added.length, 0)
    assert.ok(again.report.idempotentSkipped > 0)

    await assert.rejects(() => parseKnowledgeForTool(f.knowledge, {}), (e) => e.code === 'INVALID_ARGS')
    await assert.rejects(() => parseKnowledgeForTool(f.knowledge, { sourceId: '   ' }), (e) => e.code === 'INVALID_ARGS')
    await assert.rejects(() => parseKnowledgeForTool(f.knowledge, { sourceId: src.id, useApi: 'true' }), (e) => e.code === 'INVALID_ARGS')
    await assert.rejects(
      () => parseKnowledgeForTool(f.knowledge, { sourceId: 'SRC-NOT-EXIST' }),
      (e) => e.code === 'NOT_FOUND',
    )
  } finally {
    f.dispose()
  }
})

// A2 收敛：useApi=true 不再 new core DeepSeekLlm（自研 fetch），改走注入的宿主 harness LLM。
test('parseKnowledgeForTool：useApi=true 走注入的宿主 LLM（engine=deepseek）；未注入回落词面启发', async () => {
  const f = mkFixture()
  try {
    const src = f.knowledge.uploadSource({
      packageId: 'wst-ops',
      sourceType: 'SCHEMA_API',
      name: 'hosted',
      content: 'customer_id: string\nlimit: float',
    })
    // 注入宿主 LLM（成功路径）：engine 自报 deepseek、草案照常入 pending 队列
    const out = await parseKnowledgeForTool(
      f.knowledge,
      { sourceId: src.id, useApi: true },
      {
        apiLlm: () => ({
          engine: 'deepseek',
          async parseSource() {
            return {
              items: [{
                layer: 'O1',
                targetKind: 'ObjectType',
                name: 'HostedObj',
                payload: { attrs: {} },
                confidence: 0.9,
                rationale: '宿主 LLM 起草',
              }],
            }
          },
        }),
      },
    )
    assert.equal(out.engine, 'deepseek')
    assert.equal(out.report.engine, 'deepseek')
    assert.equal(out.added.length, 1)
    assert.equal(out.added[0].name, 'HostedObj')
    assert.equal(typeof out.added[0].forcedReview, 'boolean')
    assert.ok(f.knowledge.listCandidates({ packageId: 'wst-ops' }).some((c) => c.name === 'HostedObj'))

    // 未注入（纯函数 / 非宿主进程）→ 抛错端口交 parseWithFallback 回落，engine=heuristic 且不清空
    const src2 = f.knowledge.uploadSource({
      packageId: 'wst-ops',
      sourceType: 'SCHEMA_API',
      name: 'uninjected',
      content: 'order_no: string\nstatus: string',
    })
    const fb = await parseKnowledgeForTool(f.knowledge, { sourceId: src2.id, useApi: true })
    assert.equal(fb.engine, 'heuristic')
    assert.equal(fb.report.engine, 'heuristic')
    assert.ok(fb.added.length > 0, '降级不清空结果')
  } finally {
    f.dispose()
  }
})
