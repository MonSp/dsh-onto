/**
 * 断链① 评测编排报点采集器（eval-collect）：
 * - 纯采集：产 run 工具轮次归因步数/token（usage 三段映射、批量同轮共享、refillsRunId/对比面不误采）
 * - 存储往返：harness 会话持久化只读挂载（create→append→flush→read 真实往返）
 * - 报点：reportEvalMetrics 落台账 + 重复报点去重 + 悬空 runId 拒收如实 failed
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRunRecord, saveRunRecord, listEvalLedger, loadRunRecord, effectiveTokens } from '@dsh-onto/core'
import {
  collectRunEvalReports,
  extractRunIds,
  openSessionStore,
  loadSessionEvents,
  latestSessionId,
  runEvalCollectCli,
  parseEvalCollectArgs,
  EVAL_COLLECTOR_VERSION,
} from '../dist/eval-collect.js'

/** 最小可存 RunRecord（record-review-wire 同款夹具）。 */
function seedRun(wsRoot, runId = 'run-eval00001') {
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

test('纯采集：产 run 轮次归因步数/token（usage 三段映射对齐 effectiveTokens 口径）', () => {
  const events = [
    { type: 'assistant/message', seq: 0, time: 1, data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 20, outputTokens: 30 } } },
    { type: 'tool/call', seq: 1, time: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'run_scenario', arguments: '{}' } },
    { type: 'tool/result', seq: 2, time: 3, data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: '场景 SCN-AML-FIND-CLUES · 运行 run-abc12345\n候选 1' }] } } },
    { type: 'assistant/message', seq: 3, time: 4, data: { turn: 1, step: 2, usage: { inputTokens: 10, outputTokens: 5 } } },
  ]
  const [r] = collectRunEvalReports(events, { sessionId: 'sess-1', model: 'ds-test' })
  assert.ok(r, '应产出报点')
  assert.equal(r.runId, 'run-abc12345')
  assert.equal(r.steps, 2, '步数 = 产 run 轮次模型推理步数（assistant/message 计数）')
  assert.equal(r.toolCalls, 1)
  // prompt = (100+50+20) + 10 = 180（全量 prompt 含缓存读）；cached = 50；completion = 35
  assert.deepEqual(r.metrics, { steps: 2, promptTokens: 180, cachedTokens: 50, completionTokens: 35 })
  assert.equal(effectiveTokens(r.metrics), 165, '(prompt − cached) + completion = 130 + 35')
  assert.deepEqual(r.meta, { model: 'ds-test', environment: 'dsh-session:sess-1', evaluatorVersion: EVAL_COLLECTOR_VERSION })
})

test('纯采集：run_scenarios 批量同轮共享成本（同值不均摊）；compare 面与 refillsRunId 不误采', () => {
  const events = [
    { type: 'assistant/message', seq: 0, time: 1, data: { turn: 2, step: 1, usage: { inputTokens: 1, outputTokens: 1 } } },
    { type: 'tool/call', seq: 1, time: 2, data: { turn: 2, step: 1, callId: 'c2', name: 'run_scenarios', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 2,
      time: 3,
      data: {
        turn: 2,
        step: 1,
        message: {
          toolCallId: 'c2',
          content: [{ type: 'text', text: '批量运行 2 个场景\n- SCN-A ok 运行 run-aaaa0001 候选=1\n- SCN-B ok 运行 run-bbbb0002 候选=2' }],
        },
      },
    },
    // 非产 run 工具提及的 runId（对比面）不认
    { type: 'tool/call', seq: 3, time: 4, data: { turn: 2, step: 2, callId: 'c3', name: 'compare_runs', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 5, data: { turn: 2, step: 2, message: { toolCallId: 'c3', content: [{ type: 'text', text: '对比 运行 run-aaaa0001 → run-bbbb0002' }] } } },
    // 指引文本 + refillsRunId 形态不误采
    { type: 'tool/call', seq: 5, time: 6, data: { turn: 3, step: 1, callId: 'c4', name: 'run_scenario', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 6,
      time: 7,
      data: {
        turn: 3,
        step: 1,
        message: {
          toolCallId: 'c4',
          content: [{ type: 'text', text: '场景 SCN-C · 运行 run-cccc0003\n  待核实: 缺数，补数后带 refillsRunId 重算关联原 run\nrefillsRunId: run-old99999' }],
        },
      },
    },
  ]
  const reports = collectRunEvalReports(events, {})
  assert.deepEqual(reports.map((r) => r.runId), ['run-aaaa0001', 'run-bbbb0002', 'run-cccc0003'], 'refillsRunId/对比面 runId 一概不采')
  const [a, b] = reports
  assert.deepEqual(a.metrics, b.metrics, '批量同轮共享成本：如实同值，不做均摊虚构')
  // usage 分段如实缺键：本轮只报 input/output，无缓存读上报 → cachedTokens 不落键（不补 0）
  assert.deepEqual(a.metrics, { steps: 1, promptTokens: 1, completionTokens: 1 })
  // run-cccc0003 所在轮无 assistant/message usage → 不补 0，如实只报步数
  assert.deepEqual(reports[2].metrics, { steps: 0 })
  assert.equal(reports[2].meta.environment, undefined, '无 sessionId 不落 environment 键')
})

test('提取与缺省：runId 两形态提取防误采；无产 run 调用的转写出空表', () => {
  assert.deepEqual(extractRunIds('场景 SCN-X · 运行 run-zzzz0009'), ['run-zzzz0009'])
  assert.deepEqual(extractRunIds('{"runId":"run-json0001"}'), ['run-json0001'])
  assert.deepEqual(extractRunIds('refillsRunId: run-old99999'), [])
  assert.deepEqual(extractRunIds('xxrunId: run-w0000001'), [])
  assert.deepEqual(extractRunIds('补数后带 refillsRunId 重算关联原 run'), [])
  assert.deepEqual(collectRunEvalReports([{ type: 'tool/result', data: { message: { content: [{ type: 'text', text: '错误：缺数据' }] } } }], {}), [])
  // 工具失败回执（无 runId）不报点
  const failedOnly = [
    { type: 'tool/call', data: { turn: 1, callId: 'c', name: 'run_scenario' } },
    { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c', content: [{ type: 'text', text: '拒绝（INVALID_ARGS）：缺 dataset' }] } } },
  ]
  assert.deepEqual(collectRunEvalReports(failedOnly, {}), [])
})

test('CLI 参数面：--session/--latest 二选一、--report 须配 --root、产 run 工具缺省词表', () => {
  assert.match(parseEvalCollectArgs([]).error ?? '', /--session|--latest/)
  assert.match(parseEvalCollectArgs(['--session', 's1', '--latest']).error ?? '', /二选一/)
  assert.match(parseEvalCollectArgs(['--latest', '--report']).error ?? '', /--root/)
  const ok = parseEvalCollectArgs(['--session', 's1', '--tool', 'my_run'])
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.tools, ['my_run'])
})

test('存储往返 + 报点：harness 转写落盘读回 → 采集报点落台账；重复报点去重；悬空 runId 如实 failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-eval-collect-'))
  const sessionsRoot = join(dir, 'sessions')
  const wsRoot = join(dir, 'workspace')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(wsRoot, { recursive: true })
  const rec = seedRun(wsRoot, 'run-eval00001')
  const store = await openSessionStore(sessionsRoot)
  try {
    const sessionId = 'eval-fixture-1'
    const handle = await store.persistence.create({
      id: sessionId,
      version: 4, // SESSION_FORMAT_VERSION（harness session-format 当前代）
      createdAt: Date.now(),
      isSeeded: false,
      delegationDepth: 0,
      cwd: wsRoot,
    })
    // catalog 词表事件（规范步序：turn/start → step/start → assistant/message →
    // tool/call → tool/result → step/end → … → turn/end）
    await handle.append([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      {
        type: 'request/header',
        seq: 2,
        time: 3,
        data: {
          header: {
            config: { provider: 'test', model: 'ds-test' },
            tools: [{ name: 'run_scenario', description: 't', parameters: {} }],
          },
          reason: 'initial',
        },
      },
      {
        type: 'assistant/message',
        seq: 3,
        time: 4,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'msg-1',
            role: 'assistant',
            content: [
              { type: 'text', text: '先跑场景' },
              { type: 'tool-call', id: 'call-1', name: 'run_scenario', arguments: '{}' },
            ],
            source: { kind: 'model', provider: 'test', model: 'ds-test' },
          },
          stream: [],
          usage: { inputTokens: 100, cacheReadTokens: 40, outputTokens: 20 },
        },
      },
      { type: 'tool/call', seq: 4, time: 5, data: { turn: 1, step: 1, callId: 'call-1', name: 'run_scenario', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 5,
        time: 6,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'tmsg-1',
            role: 'tool',
            content: [{ type: 'text', text: `场景 SCN-AML-FIND-CLUES · 运行 ${rec.runId}\n另一次旧运行 run-ghost9999` }],
            source: { kind: 'tool', callId: 'call-1' },
            toolCallId: 'call-1',
          },
        },
      },
      { type: 'step/end', seq: 6, time: 7, data: { turn: 1, step: 1 } },
      { type: 'step/start', seq: 7, time: 8, data: { turn: 1, step: 2 } },
      {
        type: 'assistant/message',
        seq: 8,
        time: 9,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 2,
          message: { id: 'msg-2', role: 'assistant', content: [{ type: 'text', text: '跑完了' }], source: { kind: 'model', provider: 'test', model: 'ds-test' } },
          stream: [],
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      },
      { type: 'step/end', seq: 9, time: 10, data: { turn: 1, step: 2 } },
      { type: 'turn/end', seq: 10, time: 11, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    await handle.flush()
    await handle.close()

    // 存储往返：list / open / read 全量读回
    assert.equal(await latestSessionId(store), sessionId)
    const events = await loadSessionEvents(store, sessionId)
    assert.equal(events.length, 11)
    const reports = collectRunEvalReports(events, { sessionId })
    assert.deepEqual(reports.map((r) => r.runId).sort(), [rec.runId, 'run-ghost9999'].sort())
    assert.equal(reports[0].metrics.promptTokens, 150)
    assert.equal(reports[0].metrics.cachedTokens, 40)
    assert.equal(reports[0].metrics.completionTokens, 25)

    // 报点：真实 run 落台账；悬空 runId（转写提及但无运行记录）拒收如实 failed
    const first = await runEvalCollectCli(['--session', sessionId, '--sessions-root', sessionsRoot, '--report', '--root', wsRoot])
    assert.equal(first.code, 1, '悬空 runId 使编排退出码如实非零')
    const payload = JSON.parse(first.output.split('\n').pop())
    assert.deepEqual(payload.reported, [rec.runId])
    assert.deepEqual(payload.failed.map((f) => f.runId), ['run-ghost9999'])
    assert.equal(payload.diagnostics, undefined, '正常转写不落诊断（无噪声）')
    const ledger = listEvalLedger(wsRoot).filter((e) => e.kind === 'metrics')
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].runId, rec.runId)
    assert.deepEqual(ledger[0].metrics, { steps: 2, promptTokens: 150, cachedTokens: 40, completionTokens: 25 })
    assert.equal(ledger[0].source, 'measured', '转写实测采集 = measured 出处（防虚报对账）')
    assert.equal(loadRunRecord(wsRoot, rec.runId).runId, rec.runId)

    // 重复报点去重：编排重跑不刷台账噪声，如实 skipped
    const second = await runEvalCollectCli(['--session', sessionId, '--sessions-root', sessionsRoot, '--report', '--root', wsRoot])
    const payload2 = JSON.parse(second.output.split('\n').pop())
    assert.deepEqual(payload2.reported, [])
    assert.deepEqual(payload2.skipped, [rec.runId])
    assert.equal(listEvalLedger(wsRoot).filter((e) => e.kind === 'metrics').length, 1, '去重后台账不长')
  } finally {
    await store.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI 受控拒绝：不存在的会话给出 NOT_FOUND 文本回执（exit 1，不抛持久化裸栈）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-eval-notfound-'))
  const sessionsRoot = join(dir, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  try {
    const res = await runEvalCollectCli(['--session', 'no-such-session', '--sessions-root', sessionsRoot])
    assert.equal(res.code, 1)
    assert.match(res.output, /拒绝（NOT_FOUND）：/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('采集诊断：部分回执 runId 措辞漂移（一个匹配一个失配）如实上墙不静默少报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-eval-partial-'))
  const sessionsRoot = join(dir, 'sessions')
  const wsRoot = join(dir, 'workspace')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(wsRoot, { recursive: true })
  const store = await openSessionStore(sessionsRoot)
  try {
    const sessionId = 'eval-partial-1'
    const handle = await store.persistence.create({
      id: sessionId,
      version: 4,
      createdAt: Date.now(),
      isSeeded: false,
      delegationDepth: 0,
      cwd: wsRoot,
    })
    // 两个产 run 调用：c1 回执正常提取 runId，c2 回执措辞漂移（两形态均提取不到）
    // ——混合格式下 reports.length > 0，旧条件（仅全部失败才告警）会静默少报 c2 对应 run
    await handle.append([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      {
        type: 'assistant/message',
        seq: 2,
        time: 3,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'msg-1',
            role: 'assistant',
            content: [
              { type: 'text', text: '跑两个场景' },
              { type: 'tool-call', id: 'c1', name: 'run_scenario', arguments: '{}' },
              { type: 'tool-call', id: 'c2', name: 'run_scenarios', arguments: '{}' },
            ],
            source: { kind: 'model', provider: 'test', model: 'ds-test' },
          },
          stream: [],
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      },
      { type: 'tool/call', seq: 3, time: 4, data: { turn: 1, step: 1, callId: 'c1', name: 'run_scenario', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 4,
        time: 5,
        surfaceOp: 'append',
        sourceEventSeqs: [3],
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'tmsg-1',
            role: 'tool',
            content: [{ type: 'text', text: '场景 SCN-A · 运行 run-aaaa0001\n候选 1' }],
            source: { kind: 'tool', callId: 'c1' },
            toolCallId: 'c1',
          },
        },
      },
      { type: 'tool/call', seq: 5, time: 6, data: { turn: 1, step: 1, callId: 'c2', name: 'run_scenarios', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 6,
        time: 7,
        surfaceOp: 'append',
        sourceEventSeqs: [5],
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'tmsg-2',
            role: 'tool',
            content: [{ type: 'text', text: '批量完成：2 个场景已执行完毕' }],
            source: { kind: 'tool', callId: 'c2' },
            toolCallId: 'c2',
          },
        },
      },
      { type: 'step/end', seq: 7, time: 8, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 8, time: 9, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    await handle.flush()
    await handle.close()

    const res = await runEvalCollectCli(['--session', sessionId, '--sessions-root', sessionsRoot])
    assert.equal(res.code, 0)
    const payload = JSON.parse(res.output.split('\n').pop())
    assert.equal(payload.reports.length, 1, '失配回执不产报点，正常回执照常采集')
    assert.equal(payload.reports[0].runId, 'run-aaaa0001')
    assert.ok(Array.isArray(payload.diagnostics) && payload.diagnostics.length > 0, JSON.stringify(payload))
    assert.ok(
      payload.diagnostics.some((d) => d.includes('部分产 run 工具回执未提取到 runId')),
      `部分失配须告警：${JSON.stringify(payload.diagnostics)}`,
    )
    // 部分失配不冒充全部失败：全部失败诊断不误报；关键事件形存在，另两条诊断也不落
    assert.ok(!payload.diagnostics.some((d) => d.includes('检测到产 run 工具调用但未提取到 runId')), JSON.stringify(payload.diagnostics))
    assert.ok(!payload.diagnostics.some((d) => d.includes('assistant/message')), JSON.stringify(payload.diagnostics))
    assert.ok(!payload.diagnostics.some((d) => d.includes('tool/call')), JSON.stringify(payload.diagnostics))
  } finally {
    await store.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('采集诊断：转写格式漂移（无 assistant/message、无 tool/call）如实上墙不静默少报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-eval-diag-'))
  const sessionsRoot = join(dir, 'sessions')
  const wsRoot = join(dir, 'workspace')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(wsRoot, { recursive: true })
  const store = await openSessionStore(sessionsRoot)
  try {
    const sessionId = 'eval-drift-1'
    const handle = await store.persistence.create({
      id: sessionId,
      version: 4,
      createdAt: Date.now(),
      isSeeded: false,
      delegationDepth: 0,
      cwd: wsRoot,
    })
    // 合法事件但无关键事件形（模拟 harness 转写换格式后的「认不出」）
    await handle.append([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    await handle.flush()
    await handle.close()
    const res = await runEvalCollectCli(['--session', sessionId, '--sessions-root', sessionsRoot])
    assert.equal(res.code, 0)
    const payload = JSON.parse(res.output.split('\n').pop())
    assert.ok(Array.isArray(payload.diagnostics) && payload.diagnostics.length >= 2, JSON.stringify(payload))
    assert.ok(payload.diagnostics.some((d) => d.includes('assistant/message')), '缺 assistant/message 告警')
    assert.ok(payload.diagnostics.some((d) => d.includes('tool/call')), '缺 tool/call 告警')
  } finally {
    await store.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
