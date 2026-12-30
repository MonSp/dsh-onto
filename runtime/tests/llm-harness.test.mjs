/**
 * 宿主 LLM 适配（精简计划 A2）验收：`useApi=true` 路径改走 harness `dsh-llm` 后——
 * - HarnessLlm：路由取 agentDefaultModel、prompt 同源 buildPrompt、temperature 0、
 *   组块取正文、JSON 截取同款 parseDraftItems；engine 恒 deepseek；
 * - 失败面（llm 缺席 / 路由缺席 / 流 terminal error）一律抛错 → parseWithFallback
 *   回落词面启发且 engine=heuristic（与旧「DEEPSEEK_API_KEY 未配置」同款降级）；
 * - UnavailableLlm：未注入宿主时的 useApi 端口，同款降级。
 * LLM 真实 API 不在此测（宿主装配由 E2E / dev-web 冒烟覆盖）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HeuristicLlm, parseWithFallback } from '@dsh-onto/core'
import { HarnessLlm, UnavailableLlm } from '../dist/llm-harness.js'

const REQUEST = {
  sourceType: 'SCHEMA_API',
  content: 'bin_id: string\nzone: string',
  packageName: 'wst-ops',
}

const SUCCESS_TEXT = '{"items":[{"layer":"O1","targetKind":"ObjectType","name":"HarnessObj",'
  + '"payload":{},"confidence":0.9,"rationale":"宿主 LLM 起草"}]}'

/** 捕获请求的假宿主 llm 服务：按脚本吐 chunk。 */
function fakeLlm(chunks, captured) {
  return {
    async *stream(options) {
      captured.options = options
      for (const chunk of chunks) yield chunk
    },
  }
}

const stopChunks = (text) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'finish', reason: { kind: 'stop' } },
]

function fakeCtx({ llm, selection } = {}) {
  return {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') {
        return selection === undefined ? undefined : { currentSelection: () => selection }
      }
      return undefined
    },
  }
}

test('HarnessLlm：走宿主 dsh-llm（路由/prompt/temperature 0），产出草案且 engine=deepseek', async () => {
  const captured = {}
  const ctx = fakeCtx({
    llm: fakeLlm(stopChunks(SUCCESS_TEXT), captured),
    selection: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  const llm = new HarnessLlm(ctx)
  assert.equal(llm.engine, 'deepseek')
  const res = await llm.parseSource(REQUEST)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].name, 'HarnessObj')

  // 请求面等价口径：默认模型路由 + 同源 prompt + temperature 0 + 一次性 user 输入
  assert.equal(captured.options.provider, 'deepseek-official')
  assert.equal(captured.options.model, 'deepseek-flash')
  assert.equal(captured.options.temperature, 0)
  assert.match(captured.options.system, /业务本体建模助手/)
  assert.equal(captured.options.messages.length, 1)
  assert.equal(captured.options.messages[0].role, 'user')
  assert.match(captured.options.messages[0].content[0].text, /原料类型：SCHEMA_API/)
  assert.match(captured.options.messages[0].content[0].text, /bin_id: string/)

  // 经 parseWithFallback 的 engine 口径（端口自报，不再 instanceof）
  const out = await parseWithFallback(new HarnessLlm(ctx), REQUEST)
  assert.equal(out.engine, 'deepseek')
  assert.equal(out.items[0].name, 'HarnessObj')
})

test('HarnessLlm：llm 缺席 / 默认模型路由缺席 / 流 terminal error → 抛错（交回落）', async () => {
  // 1) 无 dsh-llm 服务
  await assert.rejects(
    () => new HarnessLlm(fakeCtx({ selection: { provider: 'p', model: 'm' } })).parseSource(REQUEST),
    /dsh-llm/,
  )
  // 2) 无 agentDefaultModel（无路由）
  const captured = {}
  await assert.rejects(
    () => new HarnessLlm(fakeCtx({ llm: fakeLlm(stopChunks(SUCCESS_TEXT), captured) })).parseSource(REQUEST),
    /agentDefaultModel/,
  )
  // 3) 流以 error 收尾（凭证缺失/限流等 adapter 失败）
  await assert.rejects(
    () => new HarnessLlm(fakeCtx({
      llm: fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } }], captured),
      selection: { provider: 'p', model: 'm' },
    })).parseSource(REQUEST),
    /MISSING_CREDENTIAL/,
  )
  // 4) 非 JSON 回复 → 截取抛错
  await assert.rejects(
    () => new HarnessLlm(fakeCtx({
      llm: fakeLlm(stopChunks('抱歉，我无法处理该请求。'), captured),
      selection: { provider: 'p', model: 'm' },
    })).parseSource(REQUEST),
    /JSON object/,
  )
})

test('useApi 降级面：UnavailableLlm 与 HeuristicLlm 同款回落（engine=heuristic、结果不清空）', async () => {
  const out = await parseWithFallback(new UnavailableLlm(), REQUEST)
  assert.equal(out.engine, 'heuristic')
  assert.ok(out.items.length > 0, '降级不清空结果')
  const heur = await parseWithFallback(new HeuristicLlm(), REQUEST)
  assert.equal(heur.engine, 'heuristic')
  assert.ok(heur.items.length > 0)
})
