/**
 * 断链② 金标 Web 面：wire judgeGolden——readGolden 读取即审计 → judgeAnswer 机械判定
 * （缺数非错答）→ 评测台账留痕；同金标同版本幂等（Web 重跑/按钮重点不灌水 accuracy，
 * force 重判）；by 必填；悬空 runId / 未知金标 fail-loud。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { OntoRuntime } from '../dist/index.js'
import { buildRunRecord, saveRunRecord, saveGolden, listEvalLedger, listGoldenAccess } from '@dsh-onto/core'

function seedRun(wsRoot, runId = 'run-judge00001') {
  const dataset = {
    objects: [{ id: 'ACC-1', type: 'OBJ-AML-ACCOUNT' }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'CAND-001', objectRef: 'OBJ-AML-ACCOUNT:ACC-1' }],
  }
  const result = {
    scenarioId: 'SCN-AML-FIND-CLUES',
    runId,
    startedAt: '2026-12-10T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-001',
        objectRef: 'OBJ-AML-ACCOUNT:ACC-1',
        riskScore: 0.9,
        hitRuleIds: ['RULE-X'],
        evidenceChains: [{ ruleId: 'RULE-X', score: 0.9, evidence: 'e' }],
        narrative: [],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.5, required: true, requireReviewFor: ['high'] },
    ruleHitLog: [{ ruleId: 'RULE-X', candidateId: 'CAND-001', score: 0.9, ts: '2026-12-10T00:00:00.000Z' }],
    audit: { checks: [], forbiddenPhraseHits: [], passed: true },
  }
  const rec = buildRunRecord({
    package: { name: 'aml-analysis', version: '1.0.0' },
    dataset,
    result,
    redlines: [],
    savedAt: '2026-12-10T00:00:00.000Z',
  })
  saveRunRecord(wsRoot, rec)
  return rec
}

test('wire judgeGolden：机械判定落台账 + 幂等跳过 + force/改版重判 + fail-loud 边界', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-jgw-'))
  const wsRoot = join(dir, 'dsh-onto', 'workspace')
  mkdirSync(wsRoot, { recursive: true })
  const ctx = new Context()
  ctx.reflect.provide('profileContext', { dir })
  const service = new OntoRuntime(ctx)
  try {
    const rec = seedRun(wsRoot)
    saveGolden(wsRoot, { goldenId: 'g-web', expectation: 'exists' })
    const judgments = () => listEvalLedger(wsRoot).filter((e) => e.kind === 'judgment')

    const first = await service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'g-web', by: '张专家' })
    assert.equal(first.result.satisfied, true)
    assert.equal(first.result.verdict, 'answered')
    assert.equal(first.result.humanReviewRequired, true, '判定不作认定：人审字段恒上墙')
    assert.equal(first.goldenSha256.length, 64)
    assert.equal(first.skipped, undefined)
    assert.equal(judgments().length, 1)
    assert.equal(listGoldenAccess(wsRoot).length, 1, '读取即审计')

    // 幂等：Web 重跑/按钮重点不灌水 accuracy；回执仍带既有判定结果
    const second = await service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'g-web', by: '张专家' })
    assert.match(second.skipped ?? '', /already-judged/)
    assert.equal(second.result.satisfied, true)
    assert.equal(second.goldenSha256, first.goldenSha256)
    assert.equal(judgments().length, 1)

    // force 显式重判照常留痕（判定逐条计数语义不变）
    const forced = await service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'g-web', by: '张专家', force: true })
    assert.equal(forced.skipped, undefined)
    assert.equal(judgments().length, 2)

    // 金标改版（同 id 新内容）→ 指纹变，自动重判
    saveGolden(wsRoot, { goldenId: 'g-web', expectation: 'not_exists' })
    const revised = await service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'g-web', by: '张专家' })
    assert.equal(revised.result.satisfied, false)
    assert.equal(revised.skipped, undefined)
    assert.equal(judgments().length, 3)

    // fail-loud：by 必填（金标读取审计署名）；悬空 runId / 未知金标拒收
    await assert.rejects(
      () => service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'g-web', by: '  ' }),
      (e) => /by 必填/.test(String(e.message)),
    )
    await assert.rejects(
      () => service.remoteExportJudgeGolden({ runId: 'run-ghost9999', goldenId: 'g-web', by: 'x' }),
      (e) => /not found/i.test(String(e.message)),
    )
    await assert.rejects(
      () => service.remoteExportJudgeGolden({ runId: rec.runId, goldenId: 'nope', by: 'x' }),
      (e) => /not found/i.test(String(e.message)),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
