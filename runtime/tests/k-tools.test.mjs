/** 三层本体 K 层 agent 工具投影（list_k_versions / get_k_version）验收。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KStore } from '@dsh-onto/core'
import { getKVersionForTool, kVersionSummary, listKVersionsForTool } from '../dist/agent-tools.js'

test('K agent 工具：list_k_versions / get_k_version 投影（缺省活跃或最新；空库 NOT_FOUND）', () => {
  const root = mkdtempSync(join(tmpdir(), 'onto-ktools-'))
  try {
    const k = new KStore(root)
    assert.throws(() => getKVersionForTool(k, {}), (e) => e.code === 'NOT_FOUND')
    const emptyList = listKVersionsForTool(k)
    assert.equal(emptyList.activeVersion, null)
    assert.deepEqual(emptyList.versions, [])

    k.registerTag('WST', { description: '市容域' })
    const c = k.addDraft({
      tag: 'WST',
      targetKind: 'Term',
      name: '垃圾桶',
      payload: { name: '垃圾桶', aliases: ['桶'] },
      confidence: 0.9,
    })
    k.reviewCandidate(c.id, 'approve')
    const made = k.materialize([c.id])
    assert.equal(made.version.kver, 'k-1')

    const listed = listKVersionsForTool(k)
    assert.equal(listed.namespace, 'default')
    assert.deepEqual(listed.tags, ['WST'])
    assert.equal(listed.versions.length, 1)
    assert.equal(listed.versions[0].kver, 'k-1')
    assert.equal(listed.versions[0].status, 'DRAFT')
    assert.equal(listed.versions[0].active, false)
    assert.deepEqual(listed.versions[0].appliedDrafts, [c.id])

    const detail = getKVersionForTool(k, {})
    assert.equal(detail.manifest.kver, 'k-1')
    assert.equal(detail.active, false)
    assert.deepEqual(detail.counts, { objects: 0, relations: 0, dicts: 0, terms: 1 })
    assert.equal(detail.terms[0].id, 'TERM-WST-1')
    assert.deepEqual(detail.terms[0].aliases, ['桶'])

    k.transition('k-1', 'IN_REVIEW')
    k.transition('k-1', 'ISSUED', { issuedBy: '验收主持人' })
    const byRef = getKVersionForTool(k, { version: 'kver:k-1' })
    assert.equal(byRef.active, true)
    assert.equal(byRef.manifest.status, 'ISSUED')
    assert.equal(byRef.manifest.issuedBy, '验收主持人')

    const summary = kVersionSummary(k.getVersion('k-1').manifest, 'k-1')
    assert.equal(summary.active, true)
    assert.equal(summary.kver, 'k-1')
    assert.equal(summary.issuedBy, '验收主持人')

    assert.throws(() => getKVersionForTool(k, { version: 'k-99' }), (e) => e.code === 'K_VERSION_NOT_FOUND')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
