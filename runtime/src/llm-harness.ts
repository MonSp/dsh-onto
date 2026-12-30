/**
 * 宿主 LLM 适配（精简计划 A2）：`useApi=true` 路径改走 harness `dsh-llm`。
 *
 * 一次 one-shot 草案起草请求经 `ctx.llm.stream()` 走宿主**已装配**的 provider 路由与
 * 凭证（dsh-base bundle 装配 `dsh-llm` + `dsh-agent-default-model`；adapter 自带
 * deepseek-official/account 鉴权），取代 core 自研的 `fetch api.deepseek.com`。
 * core 侧 `DeepSeekLlm` 保留供 CLI 离线 `--llm deepseek` 路径，runtime/backend 不再引用。
 *
 * 与旧 `DeepSeekLlm` 的等价口径（行为红线）：
 * - prompt 同源（core `buildPrompt`）、temperature 0、JSON 截取同款 `parseDraftItems`；
 * - 一次性调用不带 `sessionId`/`purpose` → 不过 `llm/stream` 回答守卫（agent-answer-guard
 *   对无 sessionId 的一次性调用直接放行），不会被红线遮蔽/数字核验改写；
 * - 任一失败（llm/路由缺席、凭证缺失、流 terminal error/aborted、非 JSON 回复）抛错 →
 *   `parseWithFallback` 回落词面启发且 `engine=heuristic`——与旧「DEEPSEEK_API_KEY 未配置」
 *   同款降级，不清空结果；
 * - 成功且产出条目 → `engine=deepseek`（端口自报，见 `LlmPort.engine`）。
 *
 * 取路由用 `ctx.get(...)` 可选读取（不进 inject：缺席时读到 undefined 由本适配抛错回落，
 * 不把整个工具面卡在等待注入——同 `ctx[Context.root].get('approval')` 先例）。
 * @module @dsh-onto/runtime/llm-harness
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import {
  buildPrompt,
  parseDraftItems,
  type LlmParseRequest,
  type LlmParseResponse,
  type LlmPort,
} from '@dsh-onto/core'

/** `agentDefaultModel.currentSelection()` 的结构面（避免为类型引 harness 包依赖）。 */
interface DefaultModelRoute {
  provider?: unknown
  model?: unknown
}

/**
 * 默认模型路由：`agentDefaultModel`（dsh-base 装配，profile 可改）→ 缺席即抛错回落。
 * 不透传 reasoningEffort——与旧 DeepSeekLlm 一致（不指定 effort，走 adapter 默认）。
 */
function routeOf(ctx: Context): { provider: string; model: string } {
  const holder = ctx.get('agentDefaultModel') as { currentSelection?: () => DefaultModelRoute } | undefined
  const selection = typeof holder?.currentSelection === 'function' ? holder.currentSelection() : undefined
  const provider = typeof selection?.provider === 'string' ? selection.provider : ''
  const model = typeof selection?.model === 'string' ? selection.model : ''
  if (provider === '' || model === '') {
    throw new Error('宿主未装配 agentDefaultModel（无默认模型路由）')
  }
  return { provider, model }
}

/** 宿主 harness LLM 适配：实现 core `LlmPort`，`engine` 恒 `deepseek`。 */
export class HarnessLlm implements LlmPort {
  readonly engine = 'deepseek' as const
  private readonly ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  async parseSource(request: LlmParseRequest): Promise<LlmParseResponse> {
    const llm = this.ctx.get('llm') as Context['llm'] | undefined
    if (llm === undefined || typeof llm.stream !== 'function') {
      throw new Error('宿主未装配 dsh-llm 服务')
    }
    const { provider, model } = routeOf(this.ctx)
    const { system, user } = buildPrompt(request)
    const options: GenerateOptions = {
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0,
    }
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new Error(`LLM 请求失败（${finish.failure.code}）`)
    }
    return { items: parseDraftItems(extractTextContent(assembler.blocks())) }
  }
}

/**
 * 未注入宿主时的 `useApi` 端口：恒抛错 → `parseWithFallback` 回落词面启发。
 * 与旧 `DeepSeekLlm` 无 `DEEPSEEK_API_KEY` 时的降级同款（engine=heuristic、结果不清空）。
 */
export class UnavailableLlm implements LlmPort {
  readonly engine = 'heuristic' as const
  async parseSource(): Promise<LlmParseResponse> {
    throw new Error('宿主 LLM 不可用（useApi 需宿主 dsh-llm 装配）')
  }
}
