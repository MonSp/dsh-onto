/**
 * 断链⑬ 版本 diff lineage 生产接线（BKN bkns/diff 配对语义，深对比 §九）：
 * wire diffVersions 真实包版本对钉死（全 id 如实、无声明不落键）+
 * fork 改名演练（真实包内容 fork 出 DRAFT → 元素改 id 补 lineageOf →
 * via='lineage' 配对 + lineage 声明随行上墙，BKN "lineage reports that overlap up front"）。
 * 不往已签发真实包虚构改名声明。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { runtimeContextForHost } from '@dsh-onto/runtime'
import { derivePackage, loadPackage, PackageWorkspace, savePackage } from '@dsh-onto/core'
import { OntoModel } from '../dist/services.js'

const repo = fileURLToPath(new URL('../../', import.meta.url))

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'onto-verdiff-'))
  const workspace = join(dir, 'dsh-onto', 'workspace')
  mkdirSync(join(workspace, 'packages', 'ebike-charging'), { recursive: true })
  // 真实包原样复制（不重派生：保持包内指纹自洽，release-publish 同口径）
  for (const version of ['1.0.0', '1.1.0']) {
    cpSync(join(repo, 'packages', 'ebike-charging', version), join(workspace, 'packages', 'ebike-charging', version), { recursive: true })
  }
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  const service = new OntoModel(ctx)
  return {
    workspace,
    service,
    dispose() {
      runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('断链⑬ wire diffVersions 真实包版本对：全 id 配对如实、无声明不落键（BKN lineage 报告不虚构）', async () => {
  const f = fixture()
  try {
    const { pairs } = await f.service.remoteExportDiffVersions({
      name: 'ebike-charging', versionA: '1.0.0', versionB: '1.1.0',
    })
    // 真实包四面 2 对象 + 3 打分 + 2 排除 + 1 模板 = 8 行（钉死真实包配对面）
    assert.equal(pairs.length, 8)
    assert.deepEqual([...new Set(pairs.map((p) => p.kind))].sort(), ['exclusionRule', 'object', 'scoreRule', 'skillTemplate'])
    // 真实包同 ID 稳定演进（版本间无改名）→ 配对方式全 id，如实
    assert.ok(pairs.every((p) => p.via === 'id'), `真实包全 id：${JSON.stringify(pairs.filter((p) => p.via !== 'id'))}`)
    // 无声明不落键：行内不得出现 lineageOf（有声明才落键，不虚构同源）
    for (const p of pairs) {
      assert.ok(p.a !== null && p.b !== null)
      assert.ok(!('lineageOf' in p.a), `A 侧无声明不落键：${JSON.stringify(p.a)}`)
      assert.ok(!('lineageOf' in p.b), `B 侧无声明不落键：${JSON.stringify(p.b)}`)
    }
  } finally {
    f.dispose()
  }
})

test('断链⑬ fork 改名演练：真实包 fork 出 DRAFT 改 id 补 lineageOf → via=lineage 且声明随行上墙', async () => {
  const f = fixture()
  try {
    const ws = new PackageWorkspace(f.workspace)
    // 真实包内容 fork 出 1.2.0（DRAFT）：模板改 id + 改名 + 补 lineageOf 显式声明
    const dir = ws.forkVersion('ebike-charging', '1.1.0', '1.2.0')
    const pkg = loadPackage(dir)
    const oldId = pkg.skillTemplates[0].id
    pkg.skillTemplates[0] = {
      ...pkg.skillTemplates[0],
      id: 'SKL-EBC-NARR-V2',
      name: '充电隐患排查叙述 V2',
      lineageOf: oldId,
    }
    for (const sc of pkg.scenarios) {
      sc.pipeline = sc.pipeline.map((step) => ({
        ...step,
        ...(step.skillRefs === undefined
          ? {}
          : { skillRefs: step.skillRefs.map((r) => (r === oldId ? 'SKL-EBC-NARR-V2' : r)) }),
      }))
    }
    savePackage(dir, pkg)
    derivePackage(dir)
    const { pairs } = await f.service.remoteExportDiffVersions({
      name: 'ebike-charging', versionA: '1.1.0', versionB: '1.2.0',
    })
    const renamed = pairs.find((p) => p.kind === 'skillTemplate' && p.b?.id === 'SKL-EBC-NARR-V2')
    assert.ok(renamed, '改名元素应出现在 diff 行')
    assert.equal(renamed.a?.id, oldId)
    assert.equal(renamed.via, 'lineage', '显式声明 → lineage 配对（id 不中、声明先于按名）')
    // lineage 报告上墙：声明随行（来源侧无声明不落键，改名侧携带声明）
    assert.equal(renamed.b?.lineageOf, oldId, 'B 侧 lineageOf 随行上墙')
    assert.ok(!('lineageOf' in renamed.a), 'A 侧无声明不落键')
    // 其余元素照旧全 id（改名行之外零漂移）
    const rest = pairs.filter((p) => p !== renamed)
    assert.equal(rest.length, 7)
    assert.ok(rest.every((p) => p.via === 'id'), `改名行之外全 id：${JSON.stringify(rest.filter((p) => p.via !== 'id'))}`)
  } finally {
    f.dispose()
  }
})

test('断链① lineage 声明悬空不得静默降级：wire diffVersions 透出 lineageUnfulfilled（声明未兑现）', async () => {
  const f = fixture()
  try {
    const ws = new PackageWorkspace(f.workspace)
    const dir = ws.forkVersion('ebike-charging', '1.1.0', '1.2.0')
    const pkg = loadPackage(dir)
    const oldId = pkg.skillTemplates[0].id
    // 改 id 且声明指向不存在的来源（悬空）；名字不变会落 name 轮——配对行为不变，
    // 但同源声明未兑现不得被静默吞掉（失真进人审面零提示）
    pkg.skillTemplates[0] = { ...pkg.skillTemplates[0], id: 'SKL-EBC-NARR-V2', lineageOf: 'SKL-EBC-GONE' }
    for (const sc of pkg.scenarios) {
      sc.pipeline = sc.pipeline.map((step) => ({
        ...step,
        ...(step.skillRefs === undefined
          ? {}
          : { skillRefs: step.skillRefs.map((r) => (r === oldId ? 'SKL-EBC-NARR-V2' : r)) }),
      }))
    }
    savePackage(dir, pkg)
    derivePackage(dir)
    const { pairs } = await f.service.remoteExportDiffVersions({
      name: 'ebike-charging', versionA: '1.1.0', versionB: '1.2.0',
    })
    const renamed = pairs.find((p) => p.kind === 'skillTemplate' && p.b?.id === 'SKL-EBC-NARR-V2')
    assert.ok(renamed, '改名元素应出现在 diff 行')
    assert.equal(renamed.via, 'name', '悬空声明 → name 轮兜底（配对行为不变，宁可漏配不可错配）')
    assert.deepEqual(renamed.lineageUnfulfilled, ['SKL-EBC-GONE'], '声明未兑现必须显式透出，不得静默降级')
    // 兑现/无声明行不落键（无未兑现 → 字段缺席，与 lineageOf 无声明不落键同纪律）
    const rest = pairs.filter((p) => p !== renamed)
    assert.ok(rest.every((p) => !('lineageUnfulfilled' in p)), `无未兑现不落键：${JSON.stringify(rest.filter((p) => 'lineageUnfulfilled' in p))}`)
  } finally {
    f.dispose()
  }
})
