/**
 * 三层本体 K 层 wire 验收（ontology-three-layer P1）：
 * ontoKnowledge.k* 生命周期（TAG → draft → review → materialize → transition → index/getVersion）
 * 与错误映射（人工签发、not found、参数校验）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { runtimeContextForHost } from '@dsh-onto/runtime'
import { OntoKnowledge } from '../dist/services.js'

function mkService() {
  const dir = mkdtempSync(join(tmpdir(), 'onto-kwire-'))
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const runtime = runtimeContextForHost(ctx[Context.root])
  const service = new OntoKnowledge(ctx)
  return {
    dir,
    dataDir: join(dir, 'dsh-onto'),
    service,
    dispose() {
      runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('K wire：tag → draft → review → materialize → transition 全链 + index/getVersion', async () => {
  const f = mkService()
  try {
    const { service } = f
    const idx0 = await service.remoteExportKIndex()
    assert.equal(idx0.index.namespace, 'default')
    assert.equal(idx0.index.activeVersion, null)
    assert.deepEqual(idx0.versions, [])

    const reg = await service.remoteExportKRegisterTag({ tag: 'wst', description: '市容域' })
    assert.equal(reg.tag.tag, 'WST')

    await assert.rejects(() => service.remoteExportKRegisterTag({}), /tag required/)

    const added = await service.remoteExportKAddDraft({
      tag: 'WST',
      targetKind: 'ObjectType',
      name: '桶',
      payload: { name: '桶', attributes: [{ name: 'binNo', type: 'string' }] },
      confidence: 0.9,
    })
    assert.equal(added.candidate.status, 'pending')
    const id = added.candidate.id

    const listed = await service.remoteExportKListCandidates({ status: 'pending' })
    assert.deepEqual(listed.items.map((c) => c.id), [id])

    const reviewed = await service.remoteExportKReviewCandidate({
      id,
      action: 'approve',
      reviewedBy: '审核员',
    })
    assert.equal(reviewed.candidate.status, 'approved')
    assert.equal(reviewed.candidate.reviewedBy, '审核员')

    const mat = await service.remoteExportKMaterialize({ ids: [id], createdBy: '运营' })
    assert.deepEqual(mat.applied, [id])
    assert.equal(mat.version.kver, 'k-1')
    assert.equal(mat.version.status, 'DRAFT')

    const versions = await service.remoteExportKListVersions()
    assert.equal(versions.versions.length, 1)
    assert.equal(versions.versions[0].kver, 'k-1')

    const shown = await service.remoteExportKGetVersion({ version: 'kver:k-1' })
    assert.equal(shown.manifest.kver, 'k-1')
    assert.equal(shown.snapshot.objects[0].id, 'OBJ-WST-1')
    await assert.rejects(() => service.remoteExportKGetVersion({}), /version required/)
    await assert.rejects(() => service.remoteExportKGetVersion({ version: 'k-99' }), /not found|K_VERSION_NOT_FOUND/i)

    const inReview = await service.remoteExportKTransition({ version: 'k-1', to: 'IN_REVIEW' })
    assert.equal(inReview.manifest.status, 'IN_REVIEW')
    await assert.rejects(
      () => service.remoteExportKTransition({ version: 'k-1', to: 'ISSUED' }),
      /issuedBy|human|人工/i,
    )
    await assert.rejects(
      () => service.remoteExportKTransition({ version: 'k-1', to: 'ISSUED', issuedBy: 'agent-bot' }),
      /agent|human|人工/i,
    )
    const issued = await service.remoteExportKTransition({
      version: 'k-1',
      to: 'ISSUED',
      issuedBy: '验收主持人',
      note: '首版',
    })
    assert.equal(issued.manifest.status, 'ISSUED')
    assert.equal(issued.manifest.issuedBy, '验收主持人')

    const idx1 = await service.remoteExportKIndex()
    assert.equal(idx1.index.activeVersion, 'k-1')
    assert.equal(idx1.index.nextSeq, 2)
    assert.deepEqual(idx1.index.tags.map((t) => t.tag), ['WST'])

    // 物化后队列项落 merged（状态可查）
    const mergedList = await service.remoteExportKListCandidates({ status: 'merged' })
    assert.equal(mergedList.items[0].appliedIn, 'k-1')

    await assert.rejects(() => service.remoteExportKMaterialize({}), /ids array required/)
  } finally {
    f.dispose()
  }
})
