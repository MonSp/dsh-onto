/**
 * M1-C 实例级鉴权验收：授权六元组 / 三次独立检查 / 身份可信源 fail-closed /
 * 数据范围收窄 / 批准卡不授予权限（权限判定独立于批准）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertCrossCaseAccess,
  BusinessPolicy,
  authorize,
  businessPolicy,
  clipDatasetForScope,
  getExploreNoIdentityPolicy,
  parseTargetRef,
  requireBizAuth,
  runAccessBinding,
  scopeDataQuery,
  setExploreNoIdentityPolicy,
} from '../dist/business-policy.js'

/** 真实性检查替身（类型/实例存在性由本体与数据面回答）。 */
const CHECKS = {
  typeExists: (t) => ['OBJ-AML-ACCOUNT', 'OBJ-AML-CUSTOMER'].includes(t),
  instanceExists: (t, i) => i !== 'GHOST',
}

const ANALYST = {
  userId: 'u-1',
  tenant: 'tenant-a',
  roles: ['analyst'],
  dataScope: { objectTypes: ['OBJ-AML-ACCOUNT', 'OBJ-AML-CUSTOMER'] },
}

test('C1-1 三次独立检查：类型不存在 / 实例不存在 / 有权——各自独立拒绝或放行', () => {
  // 类型不存在
  assert.match(
    authorize(ANALYST, 'read', { type: 'OBJ-NOPE', instance: 'x' }, CHECKS) ?? '',
    /类型不存在/,
  )
  // 实例不存在
  assert.match(
    authorize(ANALYST, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'GHOST' }, CHECKS) ?? '',
    /实例不存在/,
  )
  // 有权
  assert.equal(authorize(ANALYST, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS), undefined)
})

test('C1-2 越权角色：act 需 analyst；无角色拒绝（同类型不同角色不串权）', () => {
  const viewer = { ...ANALYST, roles: ['viewer'] }
  assert.match(
    authorize(viewer, 'act', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS) ?? '',
    /需要角色 analyst/,
  )
  assert.equal(authorize(viewer, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS), undefined)
})

test('C1-3 数据范围收窄：类型不在 dataScope 拒绝；实例过滤不满足拒绝', () => {
  const narrow = { ...ANALYST, dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] } }
  assert.match(
    authorize(narrow, 'read', { type: 'OBJ-AML-CUSTOMER', instance: 'C1' }, CHECKS) ?? '',
    /不在数据范围/,
  )
  const filtered = { ...ANALYST, dataScope: { instanceFilter: 'ACCT-' } }
  assert.equal(authorize(filtered, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS), undefined)
  assert.match(
    authorize(filtered, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'OTHER-1' }, CHECKS) ?? '',
    /不满足数据范围实例过滤/,
  )
})

test('C1-4 身份可信源 fail-closed：提供者缺席/异常/形状非法 → 拒绝开展受控业务', () => {
  const policy = new BusinessPolicy()
  // 未登记提供者
  assert.match(
    policy.authorize('read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS) ?? '',
    /身份不可确认/,
  )
  // 提供者异常
  policy.setIdentityProvider(() => {
    throw new Error('auth service down')
  })
  assert.match(
    policy.authorize('act', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS) ?? '',
    /身份不可确认/,
  )
  // 形状非法（自称身份）
  policy.setIdentityProvider(() => ({ userId: '', tenant: '', roles: 'analyst', dataScope: {} }))
  assert.match(
    policy.authorize('act', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS) ?? '',
    /身份不可确认/,
  )
  // 正常提供者 → 走完整判定
  policy.setIdentityProvider(() => ANALYST)
  assert.equal(
    policy.authorize('read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS),
    undefined,
  )
})

test('C1-5 目标引用解析：非法形态拒绝（裸类型/空实例段/歧义）', () => {
  assert.deepEqual(parseTargetRef('OBJ-AML-ACCOUNT:ACCT-001'), { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' })
  for (const bad of ['OBJ-AML-ACCOUNT', 'OBJ-AML-ACCOUNT:', 'OBJ-AML-ACCOUNT:a:b', ':x']) {
    assert.throws(() => parseTargetRef(bad), (e) => e.code === 'INVALID_ARGS', bad)
  }
})

test('C1-6 history 操作无实例面也过身份/角色（覆盖运行历史授权）', () => {
  const policy = new BusinessPolicy()
  policy.setIdentityProvider(() => ANALYST)
  assert.equal(policy.authorize('history', null, CHECKS), undefined)
  const policy2 = new BusinessPolicy()
  assert.match(policy2.authorize('history', null, CHECKS) ?? '', /身份不可确认/, '无身份连历史都不放')
})

test('C1-7 共享策略面 businessPolicy 在场（部署适配器接线用）', () => {
  assert.equal(typeof businessPolicy.resolveIdentity, 'function')
  assert.equal(businessPolicy.resolveIdentity(), null, '未接线时身份不可确认（正式模式关闭）')
})

test('C1-8 迟到读取宿主账号 userId：首轮 null、落地后缓存；得空不冒充、可重试', async () => {
  const { createLazyUserResolver } = await import('../dist/business-policy.js')
  let calls = 0
  const resolve = createLazyUserResolver(async () => {
    calls += 1
    return calls >= 2 ? 'u-host-1' : null
  })
  assert.equal(resolve(), null, '首轮解析未落地 → null（迟到读取，受控面照 fail-closed）')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(resolve(), null, '解析得空不冒充身份')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(resolve(), 'u-host-1', '落地后可用')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(resolve(), 'u-host-1', '缓存命中')
  assert.equal(calls, 2, '命中缓存不再回源')
  // 解析抛错不落定、不冒充，下轮可重试
  let attempts = 0
  const flaky = createLazyUserResolver(async () => {
    attempts += 1
    if (attempts === 1) throw new Error('auth service down')
    return 'u-late'
  })
  assert.equal(flaky(), null, '异常 → null（fail-closed）')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(flaky(), null)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(flaky(), 'u-late', '异常后可重试成功')
})

test('二轮深比 P1-4：数据范围两态防混淆——缺省=不限域、[]=拒一切（语义相反不混用）', () => {
  // 缺省 objectTypes = 不限域：任何类型放行
  const unscoped = { ...ANALYST, dataScope: {} }
  assert.equal(authorize(unscoped, 'read', { type: 'OBJ-AML-CUSTOMER', instance: 'C1' }, CHECKS), undefined)
  // 空白名单 = 拒一切：同一目标拒绝（不是"不限域"）
  const denyAll = { ...ANALYST, dataScope: { objectTypes: [] } }
  assert.match(
    authorize(denyAll, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS) ?? '',
    /不在数据范围.*空白名单=拒一切/,
  )
  // 白名单照旧
  const whitelisted = { ...ANALYST, dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] } }
  assert.equal(authorize(whitelisted, 'read', { type: 'OBJ-AML-ACCOUNT', instance: 'ACCT-001' }, CHECKS), undefined)
  assert.match(
    authorize(whitelisted, 'read', { type: 'OBJ-AML-CUSTOMER', instance: 'C1' }, CHECKS) ?? '',
    /不在数据范围/,
  )
  // scopeDataQuery 同口径：空白名单连查询都拒（不放行"全部类型"查询）
  assert.throws(() => scopeDataQuery(denyAll, {}), (e) => e.code === 'OBJECT_NOT_GRANTED')
  assert.deepEqual(scopeDataQuery(unscoped, {}).objectTypes, [])
  // 绑定指纹两态不相同（不限域 ≠ 拒一切）
  assert.notEqual(runAccessBinding(unscoped), runAccessBinding(denyAll))
})

test('二轮深比 P1-4：clipDatasetForScope 模型可见域裁剪——越权实体/触碰边/候选当刻扣留', () => {
  const dataset = {
    objects: [
      { id: 'A1', type: 'OBJ-AML-ACCOUNT', attrs: {} },
      { id: 'C1', type: 'OBJ-AML-CUSTOMER', attrs: {} },
    ],
    relations: [
      { id: 'R1', type: 'REL-OWN', from: 'A1', to: 'C1' },
    ],
    behaviors: [
      { id: 'B1', type: 'BHV-TXN', anchorRef: 'A1', objectRef: 'A1' },
      { id: 'B2', type: 'BHV-TXN', anchorRef: 'A1', objectRef: 'C1' },
    ],
    candidates: [
      { candidateId: 'X1', objectRef: 'A1', features: {}, tags: [] },
      { candidateId: 'X2', objectRef: 'C1', features: {}, tags: [] },
    ],
  }
  const identity = { ...ANALYST, dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] } }
  const { dataset: clipped, withheld } = clipDatasetForScope(identity, dataset)
  assert.deepEqual(clipped.objects.map((o) => o.id), ['A1'], '越权对象当刻扣留')
  assert.equal(clipped.relations.length, 0, '触碰越权端点的边整条不进上下文')
  assert.deepEqual(clipped.behaviors.map((b) => b.id), ['B1'], '触碰越权引用的行为整条扣留')
  assert.deepEqual(clipped.candidates.map((c) => c.candidateId), ['X1'], '越权候选扣留')
  assert.deepEqual(withheld, { objects: 1, relations: 1, behaviors: 1, candidates: 1 }, '扣留计数上墙不静默')
  // 无身份（explore）不裁剪——降级轴另行上墙
  const unclipped = clipDatasetForScope(null, dataset)
  assert.equal(unclipped.dataset.objects.length, 2)
  assert.deepEqual(unclipped.withheld, { objects: 0, relations: 0, behaviors: 0, candidates: 0 })
})

test('二轮深比修复：悬空引用 ≠ 越权——端点缺席不扣留不计数（withheld 恒等于越权扣留）', () => {
  // 悬空引用（端点不在数据集）：expandEntity 收行为本就允许单端命中（OR），端点缺席不是
  // 越权证据——不扣留、不计数（缺数口径由 truncated/pendingChecks 上墙，不在授权面冒充扣留）
  const dataset = {
    objects: [{ id: 'A1', type: 'OBJ-AML-ACCOUNT', attrs: {} }],
    relations: [{ id: 'R1', type: 'REL-OWN', from: 'A1', to: 'GHOST' }],
    behaviors: [
      { id: 'B1', type: 'BHV-TXN', anchorRef: 'A1', objectRef: 'GHOST' },
    ],
    candidates: [{ candidateId: 'X1', objectRef: 'A1', features: {}, tags: [] }],
  }
  const identity = { ...ANALYST, dataScope: { objectTypes: ['OBJ-AML-ACCOUNT'] } }
  const { dataset: clipped, withheld } = clipDatasetForScope(identity, dataset)
  assert.deepEqual(clipped.behaviors.map((b) => b.id), ['B1'], '单端命中的行为不因悬空引用被扣留（非越权数据不丢）')
  assert.equal(clipped.relations.length, 1, '悬空端点的边不冒充越权扣留')
  assert.deepEqual(clipped.candidates.map((c) => c.candidateId), ['X1'])
  assert.deepEqual(withheld, { objects: 0, relations: 0, behaviors: 0, candidates: 0 }, '悬空引用不计越权扣留计数')
  // 同一数据集：越权触碰照旧整条扣留（已知越权端点 ≠ 悬空端点，两态不混用）
  const withOutOfScope = {
    ...dataset,
    objects: [...dataset.objects, { id: 'C1', type: 'OBJ-AML-CUSTOMER', attrs: {} }],
    behaviors: [...dataset.behaviors, { id: 'B2', type: 'BHV-TXN', anchorRef: 'A1', objectRef: 'C1' }],
  }
  const clipped2 = clipDatasetForScope(identity, withOutOfScope)
  assert.deepEqual(clipped2.dataset.behaviors.map((b) => b.id), ['B1'], '触碰已知越权端点的行为照旧扣留')
  assert.deepEqual(clipped2.withheld, { objects: 1, relations: 0, behaviors: 1, candidates: 0 }, '计数只数越权扣留')
})

test('二轮深比 P1-4：跨案须多案授权——缺省单案，跨案拒绝；authorizedCases 逐案授权后放行', () => {
  // 单案/同案：不受影响
  assertCrossCaseAccess(ANALYST, ['aml-analysis'])
  assertCrossCaseAccess(ANALYST, ['aml-analysis', 'aml-analysis'])
  // 跨案（两包）未授权 → 拒绝
  assert.throws(
    () => assertCrossCaseAccess(ANALYST, ['aml-analysis', 'med-analysis']),
    (e) => e.code === 'OBJECT_NOT_GRANTED' && /跨案.*多案授权/.test(e.message),
  )
  // 显式多案授权 → 放行
  const multi = { ...ANALYST, authorizedCases: ['aml-analysis', 'med-analysis'] }
  assertCrossCaseAccess(multi, ['aml-analysis', 'med-analysis'])
  // 部分授权 → 仍拒（逐案覆盖）
  assert.throws(
    () => assertCrossCaseAccess({ ...ANALYST, authorizedCases: ['aml-analysis'] }, ['aml-analysis', 'med-analysis']),
    (e) => e.code === 'OBJECT_NOT_GRANTED',
  )
})

test('二轮深比 P1-4：explore 无身份显式策略——allow-degraded 放行上墙 / deny 收紧拒答', () => {
  const checks = { typeExists: () => true, instanceExists: () => true }
  const prev = businessPolicy.resolveIdentity
  try {
    // 缺省 allow-degraded：explore 读面无身份放行（降级轴另行上墙）
    assert.equal(getExploreNoIdentityPolicy(), 'allow-degraded')
    businessPolicy.setIdentityProvider(() => null)
    assert.equal(requireBizAuth('read', null, checks, { analysisMode: 'explore' }), undefined)
    // act 面无身份照拒（策略只放行 explore 读族）
    assert.throws(() => requireBizAuth('act', null, checks), (e) => e.code === 'OBJECT_NOT_GRANTED')
    // 收紧 deny：explore 读面无身份拒绝（显式处置策略）
    setExploreNoIdentityPolicy('deny')
    assert.equal(getExploreNoIdentityPolicy(), 'deny')
    assert.throws(
      () => requireBizAuth('read', null, checks, { analysisMode: 'explore' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED' && /策略=deny/.test(e.message),
    )
    // formal 读面无身份照拒（不被 explore 策略放行）
    setExploreNoIdentityPolicy('allow-degraded')
    assert.throws(
      () => requireBizAuth('read', null, checks, { analysisMode: 'formal' }),
      (e) => e.code === 'OBJECT_NOT_GRANTED',
    )
  } finally {
    setExploreNoIdentityPolicy('allow-degraded')
    businessPolicy.setIdentityProvider(null)
    void prev
  }
})
