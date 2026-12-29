import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRepoKnowledge } from '../../core/tests/helpers.mjs'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import {
  runtimeContextForHost, businessPolicy, dataSources,
  registerActionConnector, currentConnectorIdentity, isFormalActionEnabled,
} from '@dsh-onto/runtime'
import { certifyElement, derivePackage, loadPackage, savePackage, visibleElementIdsForScope } from '@dsh-onto/core'
import { apply as applyBackend } from '../dist/index.js'
import { apply as applyTools } from '../dist/agent-tools.js'
import { OntoModel, OntoRuntime } from '../dist/services.js'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const identity = name => ({ userId: name, tenant: name, roles: ['analyst'], dataScope: {} })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onto-context-'))
  const versionDir = join(dir, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
  mkdirSync(join(versionDir, '..'), { recursive: true })
  cpSync(join(repo, 'packages', 'aml', '1.0.0'), versionDir, { recursive: true })
  copyRepoKnowledge(join(dir, 'dsh-onto', 'knowledge'))
  derivePackage(versionDir)
  const root = { get: key => key === 'profileContext' ? { dir } : undefined }
  const tools = new Map()
  const ctx = {
    root, on() {},
    tools: { register: tool => tools.set(tool.name, tool), guard() {} },
  }
  ctx[Symbol.for('cordis.root')] = root
  const runtime = runtimeContextForHost(root)
  return { ctx, root, dir, tools, runtime, dispose() {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  } }
}

test('真实工具 apply：两个宿主同 sourceId 不串连接器，render 回调独立', async () => {
  const a = fixture()
  const b = fixture()
  const dataset = JSON.parse(readFileSync(join(repo, 'examples', 'aml-run.json'), 'utf8'))
  const fetches = []
  try {
    for (const [host, name] of [[a, 'A'], [b, 'B']]) {
      host.runtime.run(() => {
        businessPolicy.setIdentityProvider(() => identity(name))
        dataSources.register('same-source', {
          version: name, nature: 'simulated',
          async fetch() {
            fetches.push(name)
            await Promise.resolve()
            return { dataset, complete: true, businessWindow: { from: '2026-11-01', to: new Date().toISOString() } }
          },
        })
      })
      applyTools(host.ctx)
    }
    const args = {
      name: 'aml-analysis', version: '1.0.0', scenarioId: 'SCN-AML-FIND-CLUES',
      sourceId: 'same-source', analysisMode: 'formal',
    }
    const [outA, outB] = await Promise.all([
      a.tools.get('run_scenario').execute(args, {}),
      b.tools.get('run_scenario').execute(args, {}),
    ])
    assert.deepEqual(fetches.sort(), ['A', 'B'])
    assert.equal(outA.humanReviewRequired, true)
    assert.equal(outB.humanReviewRequired, true)
    assert.ok(a.tools.get('run_scenario').output.render(args, outA))
    assert.ok(b.tools.get('run_scenario').output.render(args, outB))
  } finally { a.dispose(); b.dispose() }
})

test('真实 wire 实例：保留 Remote 标记，调用绑定到所属宿主', async () => {
  const rootA = mkdtempSync(join(tmpdir(), 'onto-wire-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'onto-wire-b-'))
  const roots = [rootA, rootB]
  const contexts = []
  try {
    for (const [index, dir] of roots.entries()) {
      const source = fixture()
      cpSync(join(source.dir, 'dsh-onto'), join(dir, 'dsh-onto'), { recursive: true })
      source.dispose()
      const ctx = new Context()
      ctx.reflect.provide('profileContext', { dir })
      const runtime = runtimeContextForHost(ctx[Context.root])
      contexts.push(runtime)
      runtime.run(() => dataSources.register('wire-source', {
        version: String(index), nature: 'simulated',
        async fetch() { throw new Error(`wire-host-${index}`) },
      }))
      const service = new OntoRuntime(ctx)
      // 33 = 既有 29 + importAuditPackage/reviewAuditPackage（raas 信号②审计包导入/复核面）
      // + checkAnswerable（吸收清单 P0-1 答前可答性）
      // + judgeGolden（数字链路金标 Web 面：机械判定/读取审计/台账留痕）
      assert.equal(remoteMethods(service).length, 33)
      // threshold 形制（审查整改）：越界拒收不谎报可答（wire 面与工具面同口径）
      await assert.rejects(
        () => service.remoteExportCheckAnswerable({
          name: 'aml-analysis', version: '1.0.0', scenarioId: 'SCN-AML-FIND-CLUES', threshold: -1,
        }),
        (e) => /threshold/.test(e.message),
      )
      await assert.rejects(
        () => service.remoteExportRunScenario({
          name: 'aml-analysis', version: '1.0.0',
          scenarioId: 'SCN-AML-FIND-CLUES', sourceId: 'wire-source',
        }),
        // 降级矩阵 P1-6：fetch 抛错包成显式 FETCH_FAILED（含原错误文本证明绑到所属宿主）
        error => error.code === 'FETCH_FAILED' && error.message.includes(`wire-host-${index}`),
      )
    }
  } finally {
    for (const context of contexts) context.dispose()
    for (const dir of roots) rmSync(dir, { recursive: true, force: true })
  }
})

test('backend apply 重复装配拒绝，卸载重装恢复默认身份/连接器/开关', () => {
  const envNames = ['DSH_TICKET_SIM_URL', 'DSH_EXT_API_URL', 'DSH_FORMAL_ACTION_ENABLED']
  const previous = new Map(envNames.map(name => [name, process.env[name]]))
  const disposers = []
  const profileDir = mkdtempSync(join(tmpdir(), 'onto-apply-'))
  const ctx = {
    root: { get: key => key === 'profileContext' ? { dir: profileDir } : undefined }, plugin() {},
    effect(factory) { disposers.push(factory()) },
  }
  ctx[Symbol.for('cordis.root')] = ctx.root
  try {
    for (const name of envNames) delete process.env[name]
    process.env.DSH_FORMAL_ACTION_ENABLED = '1'
    applyBackend(ctx)
    const first = runtimeContextForHost(ctx[Context.root])
    first.run(() => {
      assert.equal(isFormalActionEnabled(), true)
      businessPolicy.setIdentityProvider(() => identity('first'))
      registerActionConnector({ execute: async () => ({ externalRef: 'simulated' }) },
        { id: 'first', env: 'test', kind: 'simulated' })
    })
    assert.throws(() => applyBackend(ctx), { code: 'RUNTIME_PROVIDER_CONFLICT' })
    disposers.pop()()
    delete process.env.DSH_FORMAL_ACTION_ENABLED
    applyBackend(ctx)
    const second = runtimeContextForHost(ctx[Context.root])
    assert.notEqual(first, second)
    second.run(() => {
      assert.equal(isFormalActionEnabled(), false)
      assert.equal(currentConnectorIdentity().kind, 'dryrun')
      assert.notEqual(businessPolicy.resolveIdentity()?.userId, 'first')
    })
  } finally {
    for (const dispose of disposers) dispose()
    rmSync(profileDir, { recursive: true, force: true })
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('真实 Cordis restart：旧操作未完成时也能重装，旧状态只用于原操作收尾', async () => {
  const source = fixture()
  const envNames = ['DSH_TICKET_SIM_URL', 'DSH_EXT_API_URL', 'DSH_FORMAL_ACTION_ENABLED']
  const previous = new Map(envNames.map(name => [name, process.env[name]]))
  let fiber
  let resume
  let pending
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir: source.dir })
  try {
    for (const name of envNames) delete process.env[name]
    fiber = await ctx.plugin(applyBackend)
    const old = runtimeContextForHost(ctx[Context.root])
    old.run(() => businessPolicy.setIdentityProvider(() => identity('old')))
    const gate = new Promise(resolve => { resume = resolve })
    pending = old.run(async () => {
      await gate
      return businessPolicy.resolveIdentity().userId
    })
    await fiber.restart()
    const replacement = runtimeContextForHost(ctx[Context.root])
    assert.notEqual(old, replacement)
    assert.equal(old.accepting, false)
    replacement.run(() => {
      assert.equal(isFormalActionEnabled(), false)
      assert.notEqual(businessPolicy.resolveIdentity()?.userId, 'old')
    })
    resume()
    assert.equal(await pending, 'old')
    assert.equal(old.disposed, true)
  } finally {
    resume?.()
    await pending
    await fiber?.dispose()
    source.dispose()
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('接线② certificationSummary wire 可见性：visibleIds 只聚合可见元素（他人进度不含未授权元素）', async () => {
  const source = fixture()
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir: source.dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  try {
    const versionDir = join(source.dir, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
    const pkg = loadPackage(versionDir)
    const ruleId = pkg.scoreRules[0].id
    const objId = pkg.objects[0].id
    const total = pkg.objects.length + pkg.scoreRules.length + pkg.exclusionRules.length + pkg.skillTemplates.length
    // 盖一章（人工认证）写盘重派生——wire 聚合随盘面走
    pkg.scoreRules[0] = certifyElement(pkg.scoreRules[0], '张专家')
    savePackage(versionDir, pkg)
    derivePackage(versionDir)
    const service = new OntoModel(ctx)
    // 全量面：1/total（partial）+ 元素徽章面（断链⑧：wire 单点口径逐元素三态）
    const all = await service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0' })
    assert.deepEqual({ status: all.status, certified: all.certified, total: all.total }, { status: 'partial', certified: 1, total })
    assert.equal(all.elements.length, total, '元素徽章面覆盖四面全部元素')
    const ruleState = all.elements.find((e) => e.id === ruleId)
    assert.equal(ruleState.status, 'certified')
    assert.equal(ruleState.by, '张专家')
    assert.equal(all.elements.find((e) => e.id === objId).status, 'none')
    // 只看见已认证规则的调用方：1/1 certified——进度只算可见面
    const onlyRule = await service.remoteExportCertificationSummary({
      name: 'aml-analysis', version: '1.0.0', visibleIds: [ruleId],
    })
    assert.deepEqual({ status: onlyRule.status, certified: onlyRule.certified, total: onlyRule.total }, { status: 'certified', certified: 1, total: 1 })
    assert.deepEqual(onlyRule.elements.map((e) => e.id), [ruleId], '元素徽章面随 visibleIds 同口径过滤（可见性感知徽章）')
    // 只看见未认证对象的调用方：0/1 pending——未授权元素（含已认证的）不计入他人进度
    const onlyObj = await service.remoteExportCertificationSummary({
      name: 'aml-analysis', version: '1.0.0', visibleIds: [objId],
    })
    assert.deepEqual({ status: onlyObj.status, certified: onlyObj.certified, total: onlyObj.total }, { status: 'pending', certified: 0, total: 1 })
    assert.deepEqual(onlyObj.elements.map((e) => e.id), [objId])
    // 形制 fail-loud：visibleIds 须为非空字符串数组（空白串同拒，与 validateEntities 同口径）
    for (const visibleIds of [[''], ['  '], [1]]) {
      await assert.rejects(
        () => service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0', visibleIds }),
        (e) => /visibleIds/.test(e.message),
      )
    }
    // 断链⑧ stale 面：盖章后编辑 → 徽章翻「认证失效」且带原认证人（编辑即失效不抹掉是谁审的）
    const edited = loadPackage(versionDir)
    edited.scoreRules[0] = { ...edited.scoreRules[0], weight: 0.999 }
    savePackage(versionDir, edited)
    derivePackage(versionDir)
    const afterEdit = await service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0' })
    const staleState = afterEdit.elements.find((e) => e.id === ruleId)
    assert.equal(staleState.status, 'stale')
    assert.equal(staleState.by, '张专家')
    assert.equal(afterEdit.certified, 0, 'stale 计未认证（rollup 与徽章同口径）')
  } finally {
    runtime.dispose()
    source.dispose()
  }
})

test('断链⑨ certificationSummary 身份切片：dataScope.objectTypes 裁剪可见面（显式 visibleIds 求交不越权）', async () => {
  const source = fixture()
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir: source.dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  const service = new OntoModel(ctx)
  try {
    const versionDir = join(source.dir, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
    const pkg = loadPackage(versionDir)
    const objId = pkg.objects[0].id
    const ruleId = pkg.scoreRules[0].id
    const total = pkg.objects.length + pkg.scoreRules.length + pkg.exclusionRules.length + pkg.skillTemplates.length
    // 身份缺席 = 不限域（全量，现状行为不变）
    const full = await service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0' })
    assert.equal(full.elements.length, total)
    try {
      // 受限身份（P1-4 身份切片）：徽章面 = 调用方可见元素，越权元素不进他人进度。
      // 提供者须在宿主上下文作用域内登记（scopedRuntimeObject 按 ALS 上下文解析）。
      runtime.run(() => businessPolicy.setIdentityProvider(() => ({
        userId: 'u1', tenant: 't1', roles: ['analyst'], dataScope: { objectTypes: [objId] },
      })))
      const scoped = await service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0' })
      const expected = [...visibleElementIdsForScope(pkg, [objId])]
      assert.deepEqual(scoped.elements.map((e) => e.id).sort(), [...expected].sort(), 'wire 面 = core 单点推导面')
      assert.ok(scoped.elements.some((e) => e.id === objId), '白名单内对象在面')
      assert.ok(!scoped.elements.some((e) => e.id.startsWith('OBJ-') && e.id !== objId), '越权对象元素不进徽章')
      assert.equal(scoped.total, expected.length, 'rollup 分母同面')
      // 显式 visibleIds 与身份面求交（fail-closed）：显式面只能收窄不得放宽——
      // 身份面外的元素即使显式声明也不放行（调用方声明不得越权）
      const requested = [ruleId, ...pkg.objects.map((o) => o.id)]
      const explicit = await service.remoteExportCertificationSummary({
        name: 'aml-analysis', version: '1.0.0', visibleIds: requested,
      })
      const allowed = new Set(expected)
      assert.deepEqual(
        explicit.elements.map((e) => e.id).sort(),
        requested.filter((id) => allowed.has(id)).sort(),
        '显式面 ∩ 身份面',
      )
      assert.ok(explicit.elements.every((e) => allowed.has(e.id)), '显式声明也放不进身份面外元素')
      // 白名单 [] = 拒一切（两态防混淆，与 BusinessDataScope 同判）
      runtime.run(() => businessPolicy.setIdentityProvider(() => ({
        userId: 'u1', tenant: 't1', roles: ['analyst'], dataScope: { objectTypes: [] },
      })))
      const none = await service.remoteExportCertificationSummary({ name: 'aml-analysis', version: '1.0.0' })
      assert.deepEqual(
        { elements: none.elements.length, total: none.total, certified: none.certified, status: none.status },
        { elements: 0, total: 0, certified: 0, status: 'pending' },
      )
    } finally {
      runtime.run(() => businessPolicy.setIdentityProvider(null))
    }
  } finally {
    runtime.dispose()
    source.dispose()
  }
})

test('④ certify wire：元素级盖章——rollup 出数 + 写盘重派生；非人工署名/未知元素拒收', async () => {
  const source = fixture()
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir: source.dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  try {
    const versionDir = join(source.dir, 'dsh-onto', 'workspace', 'packages', 'aml-analysis', '1.0.0')
    const pkg = loadPackage(versionDir)
    const ruleId = pkg.scoreRules[0].id
    const service = new OntoModel(ctx)
    const out = await service.remoteExportCertify({
      name: 'aml-analysis', version: '1.0.0', elementId: ruleId, by: '张专家', note: '复核通过',
    })
    assert.equal(out.ok, true)
    assert.equal(out.by, '张专家')
    assert.equal(out.certified, 1, '盖一章 → 认证计数 1')
    assert.equal(out.status, 'partial')
    assert.ok(out.total > 1)
    // 写盘 + 重派生（防盖章即 DERIVED_DRIFT）：重载元素带 certification
    const reloaded = loadPackage(versionDir)
    assert.equal(reloaded.scoreRules[0].certification.by, '张专家')
    assert.equal(reloaded.scoreRules[0].certification.note, '复核通过')
    // 认定在人工：agent/llm 署名拒收（CERT_BY_AGENT）
    await assert.rejects(
      () => service.remoteExportCertify({ name: 'aml-analysis', version: '1.0.0', elementId: pkg.objects[0].id, by: 'llm-bot' }),
      (e) => /非人工|CERT_BY_AGENT/.test(`${e.message} ${String(e.details?.origCode ?? '')}`),
    )
    // 未知元素拒收（四面都找不到）
    await assert.rejects(
      () => service.remoteExportCertify({ name: 'aml-analysis', version: '1.0.0', elementId: 'NOPE-X-Y', by: '张专家' }),
      (e) => /不在包四面|NOT_FOUND/.test(`${e.message} ${String(e.details?.origCode ?? '')}`),
    )
  } finally {
    runtime.dispose()
    source.dispose()
  }
})

test('④ certify wire：ISSUED 包拒盖章（PACKAGE_READONLY——签发只读，改须 fork 新版本）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-cert-issued-'))
  const versionDir = join(dir, 'dsh-onto', 'workspace', 'packages', 'wst-ops', '1.0.0')
  mkdirSync(join(versionDir, '..'), { recursive: true })
  // 示例包 wst-ops@1.0.0 是 ISSUED（签发只读口径的现成夹具）
  cpSync(join(repo, 'packages', 'wst', '1.0.0'), versionDir, { recursive: true })
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  try {
    const pkg = loadPackage(versionDir)
    const service = new OntoModel(ctx)
    await assert.rejects(
      () => service.remoteExportCertify({
        name: 'wst-ops', version: '1.0.0', elementId: pkg.objects[0].id, by: '张专家',
      }),
      (e) => /PACKAGE_READONLY|read-only|只读/.test(`${e.message} ${String(e.details?.origCode ?? '')}`),
    )
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
