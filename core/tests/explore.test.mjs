/**
 * T1 机器辅助构建入口验收（explore）：
 * probeRows / suggestSourceMaps / exploreSourceRows / draftsFromExploration + 草案闸闭环
 *（addDraft pending+forcedReview → approve → materialize → sourceMaps 增项且静态校验 0 error）+ CLI 冒烟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KnowledgeStore,
  checkSourceMapsStatic,
  draftsFromExploration,
  exploreSourceRows,
  isConclusionLike,
  loadPackage,
  probeRows,
  savePackage,
  suggestSourceMaps,
  validateDraftItem,
} from '../dist/index.js'
import { minimalPkg, mkWorkspaceWithPkg, rmWorkspace, REPO_ROOT } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')

test('probeRows：类型去重 / nonNull / samples ≤3 去重保序 / 确定性', () => {
  const rows = {
    bins: [
      { binId: 'B1', fillLevel: 0.5, note: null },
      { binId: 'B2', fillLevel: 0.8, note: 'x' },
      { binId: 'B3', fillLevel: 1, note: 'y' },
      { binId: 'B4', fillLevel: 0.2, note: 'z' },
      { binId: 'B5', fillLevel: 0.3, note: 'w' },
    ],
    mix: [
      { v: 1, dup: 'a' },
      { v: 'str', dup: 'a' },
      { v: 1, dup: null },
      { v: true, dup: 'b' },
    ],
  }
  const p = probeRows(rows)
  assert.equal(p.bins.rows, 5)
  assert.deepEqual(p.bins.fields.binId, { types: ['string'], nonNull: 5, samples: ['B1', 'B2', 'B3'] })
  assert.deepEqual(p.bins.fields.fillLevel.types, ['number'])
  assert.equal(p.bins.fields.fillLevel.nonNull, 5)
  assert.equal(p.bins.fields.fillLevel.samples.length, 3, 'samples 上限 3')
  assert.deepEqual(p.bins.fields.note, { types: ['string'], nonNull: 4, samples: ['x', 'y', 'z'] })
  assert.deepEqual(p.mix.fields.v.types, ['number', 'string', 'boolean'], '类型去重保插入序')
  assert.deepEqual(p.mix.fields.dup.samples, ['a', 'b'], 'samples 去重')
  assert.deepEqual(probeRows(rows), p, '确定性（同输入同输出）')
})

test('suggestSourceMaps：集合↔objectType 名匹配 / idField / timeField / 未匹配单列 / 无 objects 不炸', () => {
  const pkg = {
    ...minimalPkg(),
    objects: [
      { id: 'OBJ-TST-BIN', name: '桶', idRule: '<binId>', attributes: [{ name: 'binId', type: 'string' }] },
      { id: 'OBJ-TST-ROUTE', name: '路线', attributes: [{ name: 'routeId', type: 'string' }] },
      { id: 'OBJ-TST-UNUSED', name: '闲置', attributes: [] },
    ],
  }
  const rows = {
    bins: [{ binId: 'B1', fillLevel: 0.5, updatedAt: '2026-01-01T00:00:00Z' }],
    routes: [{ routeId: 'R1', routeNo: 'R01' }],
    alerts: [{ alertId: 'A1' }],
  }
  const res = suggestSourceMaps(pkg, rows)
  assert.equal(res.suggestions.length, 2)
  const bins = res.suggestions.find((s) => s.collection === 'bins')
  assert.equal(bins.objectType, 'OBJ-TST-BIN')
  assert.equal(bins.rows, 1)
  assert.equal(bins.idField, 'binId')
  assert.deepEqual(bins.map, {
    collection: 'bins',
    objectType: 'OBJ-TST-BIN',
    idTemplate: '<binId>',
    timeField: 'updatedAt',
  })
  assert.equal('id' in bins.map, false, '建议 map 无 id（物化时 pickId 分配）')
  assert.equal(bins.confidence, 0.6)
  assert.ok(Array.isArray(bins.basis) && bins.basis.length >= 2)
  const routes = res.suggestions.find((s) => s.collection === 'routes')
  assert.equal(routes.idField, 'routeId')
  assert.equal(routes.map.timeField, undefined)
  assert.deepEqual(res.unmatchedCollections, ['alerts'])
  assert.deepEqual(res.unmatchedObjectTypes, ['OBJ-TST-UNUSED'])
  assert.deepEqual(res.alreadyMappedCollections, [])
  assert.deepEqual(res.emptyCollections, [])

  // 无 objects 不炸：全部集合未匹配
  const empty = suggestSourceMaps({ ...pkg, objects: [] }, rows)
  assert.deepEqual(empty.suggestions, [])
  assert.deepEqual(empty.alreadyMappedCollections, [])
  assert.deepEqual(empty.emptyCollections, [])
  assert.deepEqual(empty.unmatchedCollections, ['bins', 'routes', 'alerts'])
  assert.deepEqual(empty.unmatchedObjectTypes, [])
})

test('已有对象源映射的集合不重复建议：alreadyMappedCollections / preview 不双计 / 草案仅新建议', () => {
  const pkg = {
    ...minimalPkg(),
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [
          { name: 'binId', type: 'string', required: true },
          { name: 'fillLevel', type: 'float' },
        ],
      },
      { id: 'OBJ-TST-ROUTE', name: '路线', idRule: '<routeId>', attributes: [{ name: 'routeId', type: 'string', required: true }] },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [
      {
        id: 'SM-EXIST-BIN',
        collection: 'bins',
        objectType: 'OBJ-TST-BIN',
        idTemplate: '<binId>',
        fields: [
          { source: 'binId', target: 'binId' },
          { source: 'fillLevel', target: 'fillLevel' },
        ],
      },
    ],
  }
  const rows = {
    bins: [{ binId: 'B1', fillLevel: 0.5 }],
    routes: [{ routeId: 'R1' }],
  }
  const res = suggestSourceMaps(pkg, rows)
  assert.deepEqual(res.alreadyMappedCollections, ['bins'])
  assert.equal(res.suggestions.length, 1)
  assert.equal(res.suggestions[0].collection, 'routes')
  assert.equal(res.suggestions[0].objectType, 'OBJ-TST-ROUTE')
  assert.deepEqual(res.unmatchedCollections, [])
  assert.deepEqual(res.unmatchedObjectTypes, [])

  const report = exploreSourceRows(pkg, rows)
  assert.deepEqual(report.alreadyMappedCollections, ['bins'])
  assert.deepEqual(report.emptyCollections, [])
  assert.ok(
    report.gaps.some((g) => g.includes('已由既有对象源映射覆盖的集合（未重复建议）：bins')),
    JSON.stringify(report.gaps),
  )
  assert.equal(report.preview.counts.objects, 2, '既有 bins 映射 1 + routes 新建议 1，无双计')
  assert.equal(report.preview.counts.byCollection.bins, 1)
  assert.equal(report.preview.counts.byCollection.routes, 1)
  const drafts = draftsFromExploration(report)
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].name, '源映射建议：routes→OBJ-TST-ROUTE')
})

test('空样本集合不出 <> 假建议/草案：emptyCollections 单列、不产 SM_IDRULE_MISMATCH、0 行纯函数不抛', () => {
  const pkg = {
    ...minimalPkg(),
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [{ name: 'binId', type: 'string', required: true }],
      },
      {
        id: 'OBJ-TST-ROUTE',
        name: '路线',
        idRule: '<routeNo>:<seq>',
        attributes: [{ name: 'routeNo', type: 'string', required: true }],
      },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [],
  }
  const rows = { bins: [{ binId: 'B1' }], routes: [] }
  const res = suggestSourceMaps(pkg, rows)
  assert.deepEqual(res.suggestions.map((s) => s.collection), ['bins'])
  assert.ok(res.suggestions.every((s) => s.map.idTemplate !== '<>'))
  assert.deepEqual(res.emptyCollections, ['routes'])
  assert.deepEqual(res.unmatchedCollections, [])
  assert.deepEqual(res.unmatchedObjectTypes, [])

  const report = exploreSourceRows(pkg, rows)
  assert.deepEqual(report.emptyCollections, ['routes'])
  assert.ok(
    report.gaps.some((g) => g.includes('空样本集合（无样本行或行内无字段，未出建议）：routes')),
    JSON.stringify(report.gaps),
  )
  assert.equal(report.preview.diagnostics.some((d) => d.code === 'SM_IDRULE_MISMATCH'), false)
  assert.equal(report.preview.counts.byCollection.routes, 0)
  assert.equal(report.preview.counts.objects, 1)
  assert.deepEqual(report.coverage.find((c) => c.objectType === 'OBJ-TST-ROUTE').requiredMissing, ['routeNo'])
  const drafts = draftsFromExploration(report)
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].payload.collection, 'bins')

  // 防御性跳过 rows=0 / idField='' / idTemplate='<>' 建议
  const base = report.suggestions[0]
  const fake = {
    ...report,
    suggestions: [
      { ...base, collection: 'empty1', rows: 0, idField: '', map: { collection: 'empty1', objectType: 'OBJ-TST-ROUTE', idTemplate: '<>' } },
      { ...base, collection: 'empty2', rows: 1, idField: '', map: { collection: 'empty2', objectType: 'OBJ-TST-ROUTE', idTemplate: '<>' } },
      { ...base, collection: 'empty3', rows: 1, idField: 'x', map: { collection: 'empty3', objectType: 'OBJ-TST-ROUTE', idTemplate: '<>' } },
    ],
  }
  assert.deepEqual(draftsFromExploration(fake), [])

  // 0 行纯函数不抛：返回空建议 + emptyCollections/gaps（入口准入闸在 CLI/agent/wire）
  const zero = exploreSourceRows(pkg, { bins: [], routes: [] })
  assert.deepEqual(zero.suggestions, [])
  assert.deepEqual(zero.emptyCollections, ['bins', 'routes'])
  assert.ok(zero.gaps.some((g) => g.includes('空样本集合')))
})

test('字段并集：首行空对象不产 <> 假建议；无字段行归 emptyCollections；跨行并集推导 id/time', () => {
  const pkg = {
    ...minimalPkg(),
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [
          { name: 'binId', type: 'string', required: true },
          { name: 'fillLevel', type: 'float' },
        ],
      },
      {
        id: 'OBJ-TST-ROUTE',
        name: '路线',
        idRule: '<routeId>',
        attributes: [{ name: 'routeId', type: 'string', required: true }],
      },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [],
  }
  // 有行但行内无字段（如 [{}]）→ 视同无字段样本，不出建议，归 emptyCollections
  const resEmpty = suggestSourceMaps(pkg, { bins: [{}] })
  assert.deepEqual(resEmpty.suggestions, [])
  assert.deepEqual(resEmpty.emptyCollections, ['bins'])
  assert.equal(resEmpty.unmatchedCollections.includes('bins'), false)
  assert.equal(resEmpty.unmatchedObjectTypes.includes('OBJ-TST-BIN'), false)
  const onlyEmpty = exploreSourceRows(pkg, { bins: [{}] })
  assert.deepEqual(onlyEmpty.suggestions, [])
  assert.deepEqual(onlyEmpty.emptyCollections, ['bins'])
  assert.equal(onlyEmpty.preview.diagnostics.some((d) => d.code === 'SM_IDRULE_MISMATCH'), false)
  assert.ok(
    onlyEmpty.gaps.some((g) => g.includes('空样本集合（无样本行或行内无字段，未出建议）：bins')),
    JSON.stringify(onlyEmpty.gaps),
  )
  assert.deepEqual(draftsFromExploration(onlyEmpty), [])

  // 首行空对象 + 后续行有字段 → 字段并集（首见顺序去重）推导建议
  const rows = { bins: [{}, { binId: 'B1', fillLevel: 0.5, updatedAt: '2026-01-01T00:00:00Z' }] }
  const res = suggestSourceMaps(pkg, rows)
  assert.equal(res.suggestions.length, 1)
  const bins = res.suggestions[0]
  assert.equal(bins.collection, 'bins')
  assert.equal(bins.idField, 'binId')
  assert.equal(bins.map.idTemplate, '<binId>')
  assert.equal(bins.map.timeField, 'updatedAt')
  assert.equal(bins.rows, 2)
  const report = exploreSourceRows(pkg, rows)
  assert.deepEqual(report.emptyCollections, [])
  assert.deepEqual(report.suggestions.map((s) => s.collection), ['bins'])
  assert.equal(report.suggestions[0].map.idTemplate, '<binId>')
  assert.equal(report.preview.diagnostics.some((d) => d.code === 'SM_IDRULE_MISMATCH'), false)
  const drafts = draftsFromExploration(report)
  assert.equal(drafts.length, 1)
  assert.deepEqual(drafts[0].payload, {
    collection: 'bins',
    objectType: 'OBJ-TST-BIN',
    idTemplate: '<binId>',
    timeField: 'updatedAt',
  })
})

test('exploreSourceRows：preview 诊断可出 SM_TYPE_MISMATCH / SM_REQUIRED_UNMAPPED / SM_IDRULE_MISMATCH；coverage.requiredMissing', () => {
  const pkg = {
    ...minimalPkg(),
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [
          { name: 'binId', type: 'string', required: true },
          { name: 'binNo', type: 'string' },
          { name: 'fillLevel', type: 'float' },
          { name: 'missingReq', type: 'string', required: true },
        ],
      },
      {
        id: 'OBJ-TST-ROUTE',
        name: '路线',
        idRule: '<routeNo>:<seq>',
        attributes: [{ name: 'routeId', type: 'string', required: true }],
      },
      {
        id: 'OBJ-TST-XYZ',
        name: '既有映射对象',
        idRule: '<id>',
        attributes: [
          { name: 'id', type: 'string', required: true },
          { name: 'mustHave', type: 'string', required: true },
        ],
      },
    ],
    // 既有显式 fields 映射缺必填 attr → preview 可出 SM_REQUIRED_UNMAPPED（collection 与对象名不匹配避免重复建议）
    sourceMaps: [
      {
        id: 'SM-EXIST',
        collection: 'extra',
        objectType: 'OBJ-TST-XYZ',
        idTemplate: '<id>',
        fields: [{ source: 'id', target: 'id' }],
      },
    ],
  }
  const rows = {
    bins: [{ binId: 'B1', binNo: 'B01', fillLevel: 'not-a-number' }],
    routes: [{ routeId: 'R1', routeNo: 'R01' }],
    extra: [{ id: 'E1' }],
  }
  const report = exploreSourceRows(pkg, rows)
  assert.equal(report.shapeVersion, 1)
  assert.ok(report.probe.bins !== undefined)
  assert.ok(report.alreadyMappedCollections.includes('extra'))
  assert.deepEqual(report.emptyCollections, [])
  assert.equal(report.suggestions.length, 2)
  const codes = report.preview.diagnostics.map((d) => d.code)
  assert.ok(codes.includes('SM_TYPE_MISMATCH'), `类型不符：${JSON.stringify(report.preview.diagnostics)}`)
  assert.ok(codes.includes('SM_REQUIRED_UNMAPPED'), `必填未覆盖：${JSON.stringify(report.preview.diagnostics)}`)
  assert.ok(codes.includes('SM_IDRULE_MISMATCH'), `idRule 不一致：${JSON.stringify(report.preview.diagnostics)}`)
  assert.equal(report.preview.counts.objects >= 0, true)

  // coverage：逐 objectType；requiredMissing 如实上报
  const cov = (id) => report.coverage.find((c) => c.objectType === id)
  assert.ok(cov('OBJ-TST-BIN').requiredMissing.includes('missingReq'))
  assert.equal(cov('OBJ-TST-BIN').total, 4)
  assert.equal(cov('OBJ-TST-BIN').mapped, 3)
  assert.equal(cov('OBJ-TST-BIN').unmapped, 1)
  assert.deepEqual(cov('OBJ-TST-XYZ'), { objectType: 'OBJ-TST-XYZ', total: 2, mapped: 1, unmapped: 1, requiredMissing: ['mustHave'] })
  assert.deepEqual(cov('OBJ-TST-ROUTE').requiredMissing, [])
  assert.ok(Array.isArray(report.gaps) && report.gaps.some((g) => g.includes('object 映射')))
  assert.ok(report.gaps.some((g) => g.includes('requiredMissing') || g.includes('必填属性未覆盖')))
})

test('draftsFromExploration：SourceMap 草案（validateDraftItem null / confidence 0.6 / 非结论性）→ addDraft pending+forcedReview → approve+materialize → sourceMaps 增项且静态校验 0 error', () => {
  const base = minimalPkg()
  const pkg = {
    ...base,
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [
          { name: 'binId', type: 'string', required: true },
          { name: 'fillLevel', type: 'float' },
        ],
      },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [],
  }
  const { dir, root } = mkWorkspaceWithPkg(pkg)
  try {
    const loaded = loadPackage(dir)
    const rows = { bins: [{ binId: 'B1', fillLevel: 0.5, updatedAt: '2026-01-01T00:00:00Z' }] }
    const report = exploreSourceRows(loaded, rows)
    const drafts = draftsFromExploration(report)
    assert.equal(drafts.length, 1)
    const d = drafts[0]
    assert.equal(d.layer, 'O1')
    assert.equal(d.targetKind, 'SourceMap')
    assert.equal(validateDraftItem(d), null)
    assert.equal(d.confidence, 0.6)
    assert.ok(d.confidence < 0.75)
    assert.equal(isConclusionLike(d), false)
    assert.equal(d.name, '源映射建议：bins→OBJ-TST-BIN')
    assert.deepEqual(d.payload, {
      collection: 'bins',
      objectType: 'OBJ-TST-BIN',
      idTemplate: '<binId>',
      timeField: 'updatedAt',
    })
    assert.match(d.rationale, /数据探查自动建议/)
    assert.match(d.rationale, /待人工确认/)

    // 只入 pending 队列，不直写包
    const ks = new KnowledgeStore(join(root, 'data'))
    const c = ks.addDraft({ packageId: 'test-pkg@1.0.0', item: d, provenance: { sourceId: 'SRC-EXPLORE' } })
    assert.equal(c.status, 'pending')
    assert.equal(c.forcedReview, true, 'confidence 0.6 < 0.75 → forcedReview')
    assert.equal(c.conclusionLike, false)
    assert.equal(c.provenance.sourceId, 'SRC-EXPLORE')
    assert.deepEqual(loadPackage(dir).sourceMaps, [], 'approve 前不得写包')

    ks.reviewCandidate(c.id, 'approve', { reviewedBy: 'tester' })
    const mat = ks.materialize(dir, [c.id])
    assert.deepEqual(mat.applied, [c.id])
    const after = loadPackage(dir)
    assert.equal(after.sourceMaps.length, 1)
    const sm = after.sourceMaps[0]
    assert.equal(sm.collection, 'bins')
    assert.equal(sm.objectType, 'OBJ-TST-BIN')
    assert.equal(sm.idTemplate, '<binId>')
    assert.equal(sm.timeField, 'updatedAt')
    assert.equal(typeof sm.id, 'string')
    assert.deepEqual(checkSourceMapsStatic(after).filter((i) => i.level === 'error'), [])
  } finally {
    rmWorkspace(root)
  }
})

test('CLI source explore --json / --queue：只读打印报告；--queue 入原料库 + SourceMap 草案 pending（forcedReview=true）不写包', () => {
  const base = minimalPkg()
  const pkg = {
    ...base,
    meta: { ...base.meta, name: 'explore-pkg' },
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [
          { name: 'binId', type: 'string', required: true },
          { name: 'fillLevel', type: 'float' },
        ],
      },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [],
    apiSources: [
      {
        id: 'SRC-EXP-1',
        name: '样本源',
        sourceType: 'SCHEMA_API',
        shape: {
          mode: 'snapshot',
          path: '/api/v1/bins',
          collectionPaths: { bins: 'bins' },
          pagination: { mode: 'none' },
        },
      },
    ],
  }
  const { dir, root } = mkWorkspaceWithPkg(pkg)
  const work = mkdtempSync(join(tmpdir(), 'nt-explore-cli-'))
  try {
    const dataFile = join(work, 'sample.json')
    writeFileSync(dataFile, JSON.stringify({ bins: [{ binId: 'B1', fillLevel: 0.5, updatedAt: '2026-01-01T00:00:00Z' }] }), 'utf8')
    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })

    const r1 = run(['source', 'explore', '--dir', dir, '--data', dataFile, '--json'])
    assert.equal(r1.status, 0, r1.stderr)
    const out = JSON.parse(r1.stdout)
    assert.equal(out.shapeVersion, 1)
    assert.equal(out.origin, `file:${dataFile}`)
    assert.equal(out.suggestions.length, 1)
    assert.equal(out.suggestions[0].collection, 'bins')
    assert.equal(out.suggestions[0].objectType, 'OBJ-TST-BIN')
    assert.deepEqual(out.alreadyMappedCollections, [])
    assert.deepEqual(out.emptyCollections, [])
    assert.ok(out.preview !== undefined && Array.isArray(out.preview.diagnostics))
    assert.ok(Array.isArray(out.coverage) && out.coverage.length === 1)
    assert.ok(Array.isArray(out.gaps))

    // 0 行样本准入闸：exit 1 清晰报错；不打印报告、不写 --out、不建 queue 目录
    const emptyFile = join(work, 'empty.json')
    writeFileSync(emptyFile, JSON.stringify({ bins: [] }), 'utf8')
    const emptyOut = join(work, 'empty-report.json')
    const emptyRoot = join(work, 'empty-root')
    const rEmpty = run(['source', 'explore', '--dir', dir, '--data', emptyFile, '--json', '--out', emptyOut, '--queue', '--root', emptyRoot])
    assert.equal(rEmpty.status, 1)
    assert.match(rEmpty.stderr, /样本为空/)
    assert.match(rEmpty.stderr, /0 行/)
    assert.equal(rEmpty.stdout.trim(), '')
    assert.equal(existsSync(emptyOut), false, '0 行不写 --out')
    assert.equal(existsSync(emptyRoot), false, '0 行不构造 KnowledgeStore')

    const r2 = run(['source', 'explore', '--dir', dir, '--data', dataFile, '--json', '--queue', '--root', root])
    assert.equal(r2.status, 0, r2.stderr)
    const out2 = JSON.parse(r2.stdout)
    assert.equal(out2.queued.length, 1)
    assert.equal(out2.queued[0].kind, 'SourceMap')
    assert.equal(out2.queued[0].forcedReview, true)
    assert.equal(out2.queued[0].confidence, 0.6)
    assert.equal(typeof out2.sourceId, 'string')
    assert.deepEqual(loadPackage(dir).sourceMaps, [], '--queue 也绝不直写包')
    // knowledge queue 可见 pending SourceMap 草案（默认 dataDir=root，与 CLI knowledge 命令同口径）
    const q = run(['knowledge', 'queue', '--root', root])
    assert.equal(q.status, 0, q.stderr)
    const queued = JSON.parse(q.stdout)
    assert.equal(queued.length, 1)
    assert.equal(queued[0].targetKind, 'SourceMap')
    assert.equal(queued[0].status, 'pending')
    assert.equal(queued[0].forcedReview, true)
    assert.equal(queued[0].packageId, 'explore-pkg')
  } finally {
    rmWorkspace(work)
    rmWorkspace(root)
  }
})

test('CLI source explore：既有对象映射集合不重复建议；--queue 产生 0 草案时不写原料库、不构造 KnowledgeStore', () => {
  const base = minimalPkg()
  const pkg = {
    ...base,
    meta: { ...base.meta, name: 'explore-mapped' },
    objects: [
      {
        id: 'OBJ-TST-BIN',
        name: '桶',
        idRule: '<binId>',
        attributes: [{ name: 'binId', type: 'string', required: true }],
      },
    ],
    relations: [],
    behaviors: [],
    dictionaries: [],
    sourceMaps: [
      {
        id: 'SM-TST-BIN',
        collection: 'bins',
        objectType: 'OBJ-TST-BIN',
        idTemplate: '<binId>',
        fields: [{ source: 'binId', target: 'binId' }],
      },
    ],
    apiSources: [
      {
        id: 'SRC-EXP-2',
        name: '样本源',
        sourceType: 'SCHEMA_API',
        shape: {
          mode: 'snapshot',
          path: '/api/v1/bins',
          collectionPaths: { bins: 'bins' },
          pagination: { mode: 'none' },
        },
      },
    ],
  }
  const { dir, root } = mkWorkspaceWithPkg(pkg)
  const work = mkdtempSync(join(tmpdir(), 'nt-explore-cli-mapped-'))
  try {
    const dataFile = join(work, 'sample.json')
    writeFileSync(dataFile, JSON.stringify({ bins: [{ binId: 'B1' }] }), 'utf8')
    const queueRoot = join(work, 'queue-root')
    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
    const before = loadPackage(dir).sourceMaps.length
    const r = run(['source', 'explore', '--dir', dir, '--data', dataFile, '--json', '--queue', '--root', queueRoot])
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.suggestions.length, 0)
    assert.deepEqual(out.alreadyMappedCollections, ['bins'])
    assert.deepEqual(out.queued, [])
    assert.equal('sourceId' in out, false, '无有效草案不写原料库')
    assert.ok(out.gaps.some((g) => g.includes('已由既有对象源映射覆盖的集合（未重复建议）：bins')))
    assert.equal(existsSync(queueRoot), false, '无有效草案不构造 KnowledgeStore')
    assert.equal(loadPackage(dir).sourceMaps.length, before, '不写包')
  } finally {
    rmWorkspace(work)
    rmWorkspace(root)
  }
})
