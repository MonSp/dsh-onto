/**
 * T1 机器辅助构建入口 · backend wire `ontoSource.explore`（只读）+ workbench 源断言：
 * 已有对象源映射的集合不重复建议/preview 不双计；去掉对象映射副本正常建议；0 行样本 INVALID_ARGS；
 * 返回 {origin, shapeVersion, probe, suggestions, alreadyMappedCollections, emptyCollections, preview, coverage, gaps}；
 * dir 越围栏 → INVALID_ARGS（origCode）；不写包、不构造 KnowledgeStore；
 * panels/source.ts 调 ontoSource.explore、locale zh/en 齐备。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { runtimeContextForHost } from '@dsh-onto/runtime'
import { loadPackage } from '@dsh-onto/core'
import { OntoSource } from '../dist/services.js'

const REPO = fileURLToPath(new URL('../../', import.meta.url))

const SAMPLE = {
  bins: [
    {
      binId: 'B1',
      binNo: 'B01',
      zone: 'canteen',
      wasteType: 'kitchen',
      fillLevel: 0.5,
      lastEmptiedAt: '2026-11-11T10:00:00+08:00',
    },
  ],
  routes: [{ routeId: 'R1', routeNo: 'R01', stopCount: 1, plannedMinutes: 5, covers: ['B1'] }],
}

/** 去掉 wst-ops 副本中的对象级源映射（SM-WST-BIN / SM-WST-ROUTE），保留其余映射。 */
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

function fixture(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'onto-explore-wire-'))
  const fence = join(dir, 'dsh-onto')
  const wsRoot = join(fence, 'workspace')
  const pkgDir = join(wsRoot, 'packages', 'wst-ops', '1.1.0')
  mkdirSync(join(wsRoot, 'packages', 'wst-ops'), { recursive: true })
  cpSync(join(REPO, 'packages', 'wst-ops', '1.1.0'), pkgDir, { recursive: true })
  if (opts.stripMaps === true) stripObjectMaps(pkgDir)
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  const service = new OntoSource(ctx)
  return {
    dir,
    fence,
    wsRoot,
    pkgDir,
    service,
    dispose() {
      runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('ontoSource.explore：原样 wst-ops（已有对象映射）不重复建议、preview 不双计；空集合单列；只读不写包', async () => {
  const f = fixture()
  try {
    const before = loadPackage(f.pkgDir).sourceMaps.length
    const out = await f.service.remoteExportExplore({
      dir: 'workspace/packages/wst-ops/1.1.0',
      data: SAMPLE,
    })
    assert.equal(out.origin, 'data:inline')
    assert.equal(out.shapeVersion, 1)
    assert.ok(out.probe && out.probe.bins !== undefined)
    assert.deepEqual(out.suggestions, [], '既有对象源映射覆盖 bins/routes → 不重复建议')
    assert.deepEqual(out.alreadyMappedCollections, ['bins', 'routes'])
    assert.deepEqual(out.emptyCollections, ['dumps', 'alerts'])
    assert.ok(
      out.gaps.some((g) => g.includes('已由既有对象源映射覆盖的集合（未重复建议）：bins, routes')),
      JSON.stringify(out.gaps),
    )
    assert.ok(
      out.gaps.some((g) => g.includes('空样本集合（无样本行或行内无字段，未出建议）：dumps, alerts')),
      JSON.stringify(out.gaps),
    )
    assert.equal(out.preview.counts.objects, 2, '既有 bins/routes 对象映射各 1，无双计')
    assert.equal(out.preview.counts.byCollection.bins, 1)
    assert.equal(out.preview.counts.byCollection.routes, 1)
    assert.ok(out.preview !== undefined && Array.isArray(out.preview.diagnostics))
    assert.ok(Array.isArray(out.coverage) && out.coverage.some((c) => c.objectType === 'OBJ-WST-BIN'))
    assert.equal(loadPackage(f.pkgDir).sourceMaps.length, before, 'wire explore 只读，不写包')
    assert.equal(existsSync(join(f.fence, 'knowledge')), false, 'wire explore 不构造 KnowledgeStore')
  } finally {
    f.dispose()
  }
})

test('ontoSource.explore：去掉对象映射的副本正常出建议；preview 计数不双计；只读', async () => {
  const f = fixture({ stripMaps: true })
  try {
    const before = loadPackage(f.pkgDir).sourceMaps.length
    const out = await f.service.remoteExportExplore({
      dir: 'workspace/packages/wst-ops/1.1.0',
      data: SAMPLE,
    })
    assert.equal(out.suggestions.length, 2)
    const bins = out.suggestions.find((s) => s.collection === 'bins')
    assert.ok(bins, 'bins 建议存在')
    assert.equal(bins.objectType, 'OBJ-WST-BIN')
    assert.equal(bins.map.idTemplate, '<binId>')
    assert.equal(bins.confidence, 0.6)
    const routes = out.suggestions.find((s) => s.collection === 'routes')
    assert.ok(routes, 'routes 建议存在')
    assert.equal(routes.objectType, 'OBJ-WST-ROUTE')
    assert.equal(routes.map.idTemplate, '<routeId>')
    assert.deepEqual(out.alreadyMappedCollections, [])
    assert.deepEqual(out.emptyCollections, ['dumps', 'alerts'])
    assert.equal(out.preview.counts.objects, 2)
    assert.equal(out.preview.counts.byCollection.bins, 1)
    assert.equal(out.preview.counts.byCollection.routes, 1)
    assert.ok(Array.isArray(out.coverage) && out.coverage.some((c) => c.objectType === 'OBJ-WST-BIN'))
    assert.equal(loadPackage(f.pkgDir).sourceMaps.length, before, 'wire explore 只读，不写包')
  } finally {
    f.dispose()
  }
})

test('ontoSource.explore：dir 越围栏 / 缺 dir → INVALID_ARGS（origCode）', async () => {
  const f = fixture()
  try {
    const check = (e) => {
      assert.equal(e.details?.origCode ?? e.code, 'INVALID_ARGS')
      return true
    }
    await assert.rejects(
      () => f.service.remoteExportExplore({ dir: '../outside', data: SAMPLE }),
      check,
    )
    await assert.rejects(
      () => f.service.remoteExportExplore({ dir: join(tmpdir(), 'not-in-fence'), data: SAMPLE }),
      check,
    )
    await assert.rejects(
      () => f.service.remoteExportExplore({ data: SAMPLE }),
      check,
    )
  } finally {
    f.dispose()
  }
})

test('ontoSource.explore：0 行样本（空对象/空数组/snapshot 数组）→ INVALID_ARGS 清晰报错', async () => {
  const f = fixture()
  try {
    const check = (e) => {
      assert.equal(e.details?.origCode ?? e.code, 'INVALID_ARGS')
      assert.match(e.message, /0 行/)
      assert.match(e.message, /未匹配到任何集合行|样本为空/)
      return true
    }
    await assert.rejects(
      () => f.service.remoteExportExplore({ dir: 'workspace/packages/wst-ops/1.1.0', data: {} }),
      check,
    )
    await assert.rejects(
      () => f.service.remoteExportExplore({
        dir: 'workspace/packages/wst-ops/1.1.0',
        data: { bins: [], routes: [], dumps: [], alerts: [] },
      }),
      check,
    )
    await assert.rejects(
      () => f.service.remoteExportExplore({ dir: 'workspace/packages/wst-ops/1.1.0', data: [] }),
      check,
    )
  } finally {
    f.dispose()
  }
})

test('workbench 消费面源断言：panels/source.ts 调 ontoSource.explore；locale zh/en 齐备；仅只读无写方法', () => {
  const root = join(REPO, 'workbench', 'src')
  const files = new Map()
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const fp = join(dir, name)
      if (statSync(fp).isDirectory()) walk(fp)
      else if (name.endsWith('.ts')) files.set(fp.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(fp, 'utf8'))
    }
  }
  walk(root)
  const source = files.get('client/panels/source.ts')
  assert.ok(source, '缺 panels/source.ts')
  assert.match(source, /ontoSource/, '面板须用 ontoSource 命名空间')
  assert.match(source, /\.explore\(/, '面板须调 ontoSource.explore')
  assert.match(source, /srcExploreBtn/, '映射建议按钮')
  assert.match(source, /srcExploreTitle/, '探查建议 / 属性覆盖区块')

  const locale = files.get('client/locale.ts') ?? ''
  const enIdx = locale.indexOf('export const en')
  assert.ok(enIdx > 0)
  const parts = [['zh', locale.slice(0, enIdx)], ['en', locale.slice(enIdx)]]
  const keys = [...new Set([...source.matchAll(/\bt\('(srcExplore[A-Za-z]+)'\)/g)].map((m) => m[1]))]
  assert.ok(keys.length >= 10, `应使用探查文案 key（实际 ${keys.length}）`)
  for (const key of keys) {
    for (const [label, part] of parts) {
      assert.ok(part.includes(`${key}:`), `${label} 字典缺 key：${key}`)
    }
  }
})
