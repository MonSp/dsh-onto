/** 归一口径验收（吸收清单 P1-5）：实体解析/三时间/地点/惰性绑定。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  materializeLazy,
  normalizeBusinessKey,
  normalizePlace,
  normalizeTemporal,
  resolveEntities,
} from '../dist/index.js'

test('P1-5 三时间口径：发生/采集/入库分列互不冒充，未知留缺省', () => {
  const t = normalizeTemporal({
    occurred: '2026-11-01T00:00:00Z',
    collected: 1762000000000,
    ingested: 'not-a-date',
  })
  assert.equal(t.occurredAt, '2026-11-01T00:00:00.000Z')
  assert.ok(t.collectedAt?.startsWith('2025-11'), 'epoch>1e12 按毫秒')
  assert.equal(t.ingestedAt, undefined, '不可解析 → 留缺省不冒充')
  const empty = normalizeTemporal({})
  assert.deepEqual(empty, {}, '三列全未知 = 空对象（不落假时间）')
})

test('P1-5 地点口径：未知显式标记（unknown=true ≠ 无地点）', () => {
  assert.deepEqual(normalizePlace(' 上海 '), { value: '上海', unknown: false })
  assert.deepEqual(normalizePlace(''), { unknown: true })
  assert.deepEqual(normalizePlace(undefined), { unknown: true })
  assert.deepEqual(normalizePlace(42), { unknown: true }, '非字符串不可解析 → 显式未知')
})

test('P1-5 实体解析：同键合并（first-wins 留痕）、跨型拆分进队列、缺键进队列', () => {
  const instances = [
    { id: 'a1', type: 'OBJ-TST-A', attrs: { code: 'ACME-01', name: '甲' } },
    { id: 'a2', type: 'OBJ-TST-A', attrs: { code: ' acme-01 ', name: '乙' } },
    { id: 'b1', type: 'OBJ-TST-B', attrs: { code: 'ACME-01' } },
    { id: 'c1', type: 'OBJ-TST-A', attrs: {} },
  ]
  const r = resolveEntities(instances, { keys: ['code'] })
  // 同型同键合并：a1+a2 → 一个 canonical（casefold 归一 ' acme-01 ' ≡ 'ACME-01'）
  const merged = r.resolved.find((e) => e.sourceIds.includes('a1'))
  assert.ok(merged)
  assert.deepEqual(merged.sourceIds.sort(), ['a1', 'a2'])
  assert.equal(merged.confidence, 0.5, '同键但跨型歧义 → 两侧置信度均降级（都进人工队列）')
  assert.equal(merged.attrs.name, '甲', 'first-wins')
  assert.equal(merged.conflicts.length, 1, '冲突留痕不静默')
  assert.equal(merged.conflicts[0].key, 'name')
  // 跨型同键：拆分不合并，两侧进 reviewQueue
  const crossB = r.resolved.find((e) => e.type === 'OBJ-TST-B')
  assert.ok(crossB && crossB.sourceIds.length === 1, '跨型不合并')
  assert.ok(r.reviewQueue.some((q) => q.reason === 'cross-type'), '跨型歧义进人工确认队列')
  // 缺键：单独成组 + 队列（below-threshold，不静默合并）
  assert.ok(r.reviewQueue.some((q) => q.reason === 'below-threshold' && q.sourceIds.includes('c1')))
})

test('P1-5 业务键归一：casefold/alnum 模式确定性', () => {
  assert.equal(normalizeBusinessKey('  Acme  01 ', 'casefold'), 'acme 01')
  assert.equal(normalizeBusinessKey('ACME-01', 'alnum'), 'acme01')
  assert.equal(normalizeBusinessKey(undefined), '')
  assert.equal(normalizeBusinessKey(' X ', 'exact'), ' X ')
})

test('P1-5 实体解析组键防碰撞：哨兵形态/分隔符不与业务键值域碰撞', () => {
  // (a) 键值恰为「no-key:<id>」哨兵形态：不与真正无键实例并组、不误判无键
  const r1 = resolveEntities(
    [
      { id: 'x', type: 'OBJ-TST-A', attrs: {} },
      { id: 'y', type: 'OBJ-TST-A', attrs: { code: 'no-key:x' } },
    ],
    { keys: ['code'] },
  )
  assert.equal(r1.resolved.length, 2, '无键实例与键值哨兵形态不得并组')
  const keyed = r1.resolved.find((e) => e.sourceIds.includes('y'))
  assert.equal(keyed.confidence, 1, '有键不因哨兵形态误判无键')
  assert.equal(keyed.canonicalId, 'OBJ-TST-A:no-key:x')
  assert.ok(r1.reviewQueue.every((q) => q.sourceIds.includes('x')), '仅真正无键实例进人工队列')
  // (b) 多键值含分隔符：('x|y','z') 与 ('x','y|z') 不得碰撞并组
  const r2 = resolveEntities(
    [
      { id: 'p', type: 'OBJ-TST-A', attrs: { k1: 'x|y', k2: 'z' } },
      { id: 'q', type: 'OBJ-TST-A', attrs: { k1: 'x', k2: 'y|z' } },
    ],
    { keys: ['k1', 'k2'] },
  )
  assert.equal(r2.resolved.length, 2, '键值含分隔符不并组')
  assert.ok(r2.resolved.every((e) => e.confidence === 1))
})

test('P1-5 惰性绑定：只读映射 + 按需取数——按 query 取切片即转，不整包入库', async () => {
  const calls = []
  const binding = {
    maps: [
      {
        id: 'm1',
        collection: 'accounts',
        objectType: 'OBJ-TST-A',
        idTemplate: '<id>',
        fields: [{ source: 'id', target: 'a1' }],
      },
    ],
    fetchRows: (query) => {
      calls.push(query)
      return {
        accounts: [
          { id: 'A1', a1: 'x' },
          { id: 'A2', a1: 'y' },
        ],
      }
    },
  }
  const result = await materializeLazy(binding, { objectTypes: ['OBJ-TST-A'], instanceIds: ['A1'] })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].instanceIds, ['A1'], '查询面透传按需取数')
  assert.equal(result.dataset.objects.length, 2, '即席转换出 dataset 视图')
  assert.equal(result.diagnostics.length, 0)
})
