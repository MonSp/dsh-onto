/**
 * 评测编排报点采集器（断链① 还账）：从 agent 会话转写（deepseek-harness session 落盘）采集
 * 「运行面已有工具调用数与 LLM 用量」（深对比 §四·判断1），按产 run 工具调用的轮次归因
 * 步数/token → reportEvalMetrics 落评测台账。此前步数/token 自报通道（runstore EvalMetrics）
 * 仓内无生产者；本模块即采集端，scripts/eval-orchestrate.ps1 是消费端（评测编排一条龙）。
 *
 * 归因口径（runstore「评测编排自报」的编排侧实现）：
 * - 步数 = 产 run 轮次内的模型推理步数（assistant/message 计数）；工具调用数 = 同轮
 *   tool/call 计数（含产 run 调用本身）。
 * - token = 同轮 assistant/message.usage 汇总，三段映射 EvalMetrics：
 *   promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens（模型见到的全量 prompt），
 *   cachedTokens = cacheReadTokens（其中缓存读），completionTokens = outputTokens
 *   —— 与 effectiveTokens「(prompt − cached) + completion」计法对齐。
 * - 同轮多 run（run_scenarios 批量）如实同值共享该轮成本，不做均摊虚构。
 * - 只认产 run 工具结果文本里的 runId（`运行 run-x` / `runId: run-x` 两形态）；compare/export
 *   结果提及的 runId 与 refillsRunId 均不采。usage 缺省如实缺字段（不补 0）。
 *
 * harness 转写经 @deepseek-ai/dsh-session-persistence-jsonl 只读挂载读取（link: 共享 cordis
 * 实例；不改 deepseek-harness 一行代码）；事件形（type/seq/time/data）走结构判别，零类型耦合。
 *
 * 读取层不迁 harness（精简计划 A3：评估后**降级保留自读 JSONL**，归因逻辑与 EvalMetrics
 * 台账形状是业务核心不得变）——harness 等价物与不可迁原因：
 * - `session-projection`（`ctx.sessionProjections`）是 cordis Service：只有 `register(definition)`
 *   → `stateOf(session)` 的 **Session 级**读面，**没有对裸事件数组的纯读 API**；
 *   `session-stats` 是其上的整会话 projection unit（turns/steps/llmMs/decodeTokens），粒度是
 *   整会话，且 `steps`=closed steps，与本模块「产 run 轮次内 assistant/message 计数」不同义；
 * - `token-meter`（`ctx.tokenMeter`）`static inject = ['sessionProjections']`，必须挂宿主 +
 *   Session 对象；本模块是独立 CLI 进程（`node dist/eval-collect.js`），只为读几个字段拉起
 *   session-data/session-store/projection registry 宿主面，成本大于收益；
 * - 其唯一纯函数出口 `deriveTurnTokenUsage(events)`（`@deepseek-ai/dsh-token-meter`）要求
 *   `turn/start`→`turn/end` 完整生命周期且逐 attempt usage 全量，任一缺失整体返回 `undefined`
 *   ——会把当前「部分上报也如实落键（不补 0）」的 token 变成整轮缺键；且不产 steps、不认 runId。
 * 待 harness 提供「裸事件 → 轮次用量」的稳定纯读 API 再评估接入。
 *
 * 用法（CLI）：
 *   node dist/eval-collect.js (--session <id> | --latest) [--report --root <ws>]
 *     [--sessions-root <dir>] [--tool <name>]... [--model <name>]
 * @module @dsh-onto/runtime/eval-collect
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  canonicalJson,
  listEvalLedger,
  reportEvalMetrics,
  PackageStoreError,
  type EvalMeta,
  type EvalMetrics,
} from '@dsh-onto/core'

/** 采集器版本（评测器版本口径：换归因/换映射即换版本，evalMetaDigest 随之换指纹）。 */
export const EVAL_COLLECTOR_VERSION = 'eval-collect/1'

/** 会话转写事件信封（harness session-format v4 形；结构判别，不 import harness 类型）。 */
export interface TranscriptEventLike {
  type: string
  seq?: number
  time?: number
  data?: unknown
  /** surface 事件的来源 seq（tool/result → tool/call 配对备用键）。 */
  sourceEventSeqs?: readonly number[]
}

/** 缺省产 run 工具（run_scenario 单跑 / run_scenarios 批量）。 */
export const DEFAULT_RUN_TOOLS: readonly string[] = ['run_scenario', 'run_scenarios']

/** 一条报点：产 run 轮次的步数/token + 报台账用的指标与评测元数据。 */
export interface RunEvalReport {
  runId: string
  /** 产 run 轮次的模型推理步数（assistant/message 计数）。 */
  steps: number
  /** 产 run 轮次的工具调用数（tool/call 计数，含产 run 调用本身）。 */
  toolCalls: number
  metrics: EvalMetrics
  meta: EvalMeta
}

/* ───────────────────────── 纯采集（零 IO，可单测） ───────────────────────── */

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
}

/** runId 词法（core ids.ts：run- 前缀单段）。 */
const RUN_ID_PATTERN = 'run-[A-Za-z0-9][A-Za-z0-9_-]*'

/**
 * 结果文本 runId 提取：`运行 run-x`（renderRunText / renderBatchText 行）与 `runId: run-x`
 * （JSON/meta 回显）两形态。大小写敏感 + 前置非字母锚定——refillsRunId（大写 R）与
 * 「补数后带 refillsRunId 重算关联原 run」的指引文本均不误采。
 */
export function extractRunIds(text: string): string[] {
  const out: string[] = []
  const pats = [
    new RegExp(`运行\\s+(${RUN_ID_PATTERN})`, 'g'),
    new RegExp(`(?:^|[^A-Za-z])runId["']?\\s*[:=]\\s*["']?(${RUN_ID_PATTERN})`, 'g'),
  ]
  for (const p of pats) {
    for (const m of text.matchAll(p)) {
      const id = m[1]
      if (id !== undefined && !out.includes(id)) out.push(id)
    }
  }
  return out
}

/** tool/result 载荷文本（message.content 文本块拼接；meta 不参与——runId 只认渲染面）。 */
function resultTextOf(data: Record<string, unknown> | undefined): string {
  const message = asRecord(data?.message)
  const content = message?.content ?? data?.content
  if (typeof content === 'string') return content
  const parts: string[] = []
  if (Array.isArray(content)) {
    for (const raw of content) {
      const block = asRecord(raw)
      if (typeof block?.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

interface TurnBucket {
  steps: number
  toolCalls: number
  /** usage 分段如实缺键（不补 0）：各段只在真实上报过才落键——部分上报轮次不虚构 0 段。 */
  promptSeen: boolean
  cachedSeen: boolean
  completionSeen: boolean
  prompt: number
  cached: number
  completion: number
  runIds: string[]
}

function addUsage(b: TurnBucket, usage: unknown): void {
  const u = asRecord(usage)
  if (u === undefined) return
  const num = (k: string): number | undefined => {
    const v = u[k]
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
  }
  const input = num('inputTokens')
  const cacheRead = num('cacheReadTokens')
  const cacheWrite = num('cacheWriteTokens')
  const output = num('outputTokens')
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) return
  if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) b.promptSeen = true
  if (cacheRead !== undefined) b.cachedSeen = true
  if (output !== undefined) b.completionSeen = true
  b.prompt += (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  b.cached += cacheRead ?? 0
  b.completion += output ?? 0
}

/**
 * 产 run 报点采集（纯函数）：转写事件 → 逐 run 步数/token 报点。
 * 归因单位 = 轮次（data.turn）；无轮号的事件不参与归因（轮次成本口径），不吞进邻近轮。
 */
export function collectRunEvalReports(
  events: Iterable<TranscriptEventLike>,
  opts: { sessionId?: string; tools?: readonly string[]; model?: string } = {},
): RunEvalReport[] {
  const tools = new Set(opts.tools ?? DEFAULT_RUN_TOOLS)
  const list = [...events]
  const buckets = new Map<number, TurnBucket>()
  const bucketOf = (turn: unknown): TurnBucket | undefined => {
    if (typeof turn !== 'number' || !Number.isFinite(turn)) return undefined
    let b = buckets.get(turn)
    if (b === undefined) {
      b = { steps: 0, toolCalls: 0, promptSeen: false, cachedSeen: false, completionSeen: false, prompt: 0, cached: 0, completion: 0, runIds: [] }
      buckets.set(turn, b)
    }
    return b
  }
  // 产 run 工具调用登记（tool/result 无工具名，按 callId / sourceEventSeqs 回配）
  const callById = new Map<string, { name: string; turn: unknown }>()
  const callBySeq = new Map<number, { name: string; turn: unknown }>()
  let model = opts.model
  for (const ev of list) {
    const data = asRecord(ev.data)
    if (model === undefined) {
      const m = data?.model ?? asRecord(data?.request)?.model ?? asRecord(asRecord(data?.header)?.config)?.model
      if (typeof m === 'string' && m !== '') model = m
    }
    if (ev.type === 'assistant/message') {
      const b = bucketOf(data?.turn)
      if (b === undefined) continue
      b.steps += 1
      addUsage(b, data?.usage)
    } else if (ev.type === 'tool/call') {
      const b = bucketOf(data?.turn)
      if (b !== undefined) b.toolCalls += 1
      const name = typeof data?.name === 'string' ? data.name : ''
      const callId = typeof data?.callId === 'string' ? data.callId : ''
      const call = { name, turn: data?.turn }
      if (callId !== '') callById.set(callId, call)
      if (typeof ev.seq === 'number') callBySeq.set(ev.seq, call)
    }
  }
  for (const ev of list) {
    if (ev.type !== 'tool/result') continue
    const data = asRecord(ev.data)
    const message = asRecord(data?.message)
    const toolCallId = typeof message?.toolCallId === 'string' ? message.toolCallId : ''
    const seqRef = ev.sourceEventSeqs?.[0]
    const call =
      (toolCallId !== '' ? callById.get(toolCallId) : undefined)
      ?? (typeof seqRef === 'number' ? callBySeq.get(seqRef) : undefined)
    if (call === undefined || !tools.has(call.name)) continue
    const ids = extractRunIds(resultTextOf(data))
    if (ids.length === 0) continue
    const b = bucketOf(data?.turn) ?? bucketOf(call.turn)
    if (b === undefined) continue
    for (const id of ids) if (!b.runIds.includes(id)) b.runIds.push(id)
  }
  const seen = new Set<string>()
  const reports: RunEvalReport[] = []
  for (const b of buckets.values()) {
    for (const runId of b.runIds) {
      if (seen.has(runId)) continue
      seen.add(runId)
      const metrics: EvalMetrics = { steps: b.steps }
      // usage 分段如实缺键（不补 0）：只落真实上报过的段——部分上报轮次不虚构 0 token 段
      if (b.promptSeen) metrics.promptTokens = b.prompt
      if (b.cachedSeen) metrics.cachedTokens = b.cached
      if (b.completionSeen) metrics.completionTokens = b.completion
      reports.push({
        runId,
        steps: b.steps,
        toolCalls: b.toolCalls,
        metrics,
        meta: {
          ...(model !== undefined ? { model } : {}),
          ...(opts.sessionId !== undefined ? { environment: `dsh-session:${opts.sessionId}` } : {}),
          evaluatorVersion: EVAL_COLLECTOR_VERSION,
        },
      })
    }
  }
  return reports
}

/**
 * 部分失配诊断计数：按 callId / sourceEventSeqs 回配（与 collectRunEvalReports 同款配对），
 * 统计「配到 tool/result 但提取出 0 个 runId」的产 run 回执数。全部提取失败由
 * `reports.length === 0` 诊断覆盖；本计数补上「部分匹配、部分失配」的混合场景盲区
 * （部分 run 的 steps/token 静默不进台账恰是该诊断要防的危害类）。
 */
function countRunCallsWithoutRunIds(events: readonly TranscriptEventLike[], tools: readonly string[]): number {
  const toolSet = new Set(tools)
  const nameById = new Map<string, string>()
  const nameBySeq = new Map<number, string>()
  for (const ev of events) {
    if (ev.type !== 'tool/call') continue
    const d = asRecord(ev.data)
    const name = typeof d?.name === 'string' ? d.name : ''
    const callId = typeof d?.callId === 'string' ? d.callId : ''
    if (callId !== '') nameById.set(callId, name)
    if (typeof ev.seq === 'number') nameBySeq.set(ev.seq, name)
  }
  let missing = 0
  for (const ev of events) {
    if (ev.type !== 'tool/result') continue
    const d = asRecord(ev.data)
    const message = asRecord(d?.message)
    const toolCallId = typeof message?.toolCallId === 'string' ? message.toolCallId : ''
    const seqRef = ev.sourceEventSeqs?.[0]
    const name = (toolCallId !== '' ? nameById.get(toolCallId) : undefined)
      ?? (typeof seqRef === 'number' ? nameBySeq.get(seqRef) : undefined)
    if (name === undefined || !toolSet.has(name)) continue
    if (extractRunIds(resultTextOf(d)).length === 0) missing++
  }
  return missing
}

/* ─────────────────── harness 会话只读挂载（结构边界，零类型耦合） ─────────────────── */

interface SessionSnapshotLike {
  header?: { id?: string; createdAt?: number; cwd?: string }
  eventCount?: number
}

interface SessionHandleLike {
  read(offset?: number, length?: number): Promise<{ events: TranscriptEventLike[] }>
  close(): Promise<void>
}

/** SessionPersistence 公共读面（create 供测试夹具写转写用）。 */
export interface SessionPersistenceLike {
  list(): Promise<SessionSnapshotLike[]>
  open(id: string, access: 'read' | 'write'): Promise<SessionHandleLike>
  create(header: unknown): Promise<SessionHandleLike>
}

export interface SessionStore {
  persistence: SessionPersistenceLike
  dispose(): Promise<void>
}

/** 会话根目录：$DSH_HOME/sessions 或 ~/.dsh/sessions（home-paths 同口径）。 */
export function defaultSessionsRoot(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 只读挂载 jsonl 会话持久化（独立脚本可用，不必跑在 dsh host 内；harness 自带契约测试同款
 * 挂法：new Context → ctx.plugin(JsonlSessionPersistence, { root })）。不改 harness 一行代码。
 */
export async function openSessionStore(sessionsRoot: string): Promise<SessionStore> {
  const ctx = new Context()
  const mount = ctx as unknown as {
    plugin(p: unknown, c: unknown): Promise<{ dispose(): Promise<void> }>
    sessionPersistence: SessionPersistenceLike
  }
  const fiber = await mount.plugin(JsonlSessionPersistence, { root: sessionsRoot })
  return {
    persistence: mount.sessionPersistence,
    dispose: () => fiber.dispose(),
  }
}

/** 读一个会话的全部转写事件（read(0) = 全量；读句柄用毕即关）。 */
export async function loadSessionEvents(store: SessionStore, sessionId: string): Promise<TranscriptEventLike[]> {
  const handle = await store.persistence.open(sessionId, 'read')
  try {
    const { events } = await handle.read(0)
    return [...events]
  } finally {
    await handle.close()
  }
}

/** 最近会话（header.createdAt 最大）；空库返回 undefined。 */
export async function latestSessionId(store: SessionStore): Promise<string | undefined> {
  let best: { id: string; at: number } | undefined
  for (const s of await store.persistence.list()) {
    const id = s.header?.id
    if (typeof id !== 'string' || id === '') continue
    const at = s.header?.createdAt ?? 0
    if (best === undefined || at > best.at) best = { id, at }
  }
  return best?.id
}

/* ───────────────────────── CLI（评测编排报点入口） ───────────────────────── */

export interface EvalCollectCliResult {
  code: number
  output: string
}

interface EvalCollectArgs {
  sessionId?: string
  latest: boolean
  sessionsRoot: string
  report: boolean
  root?: string
  tools: string[]
  model?: string
  error?: string
}

const USAGE = `用法：eval-collect (--session <id> | --latest) [options]
  --session <id>          采集指定 agent 会话转写
  --latest                采集 sessions-root 下最近会话（header.createdAt 最大）
  --sessions-root <dir>   会话根目录（缺省 $DSH_HOME/sessions 或 ~/.dsh/sessions）
  --report                报点落评测台账（须 --root；同 runId 同指标重复报点去重）
  --root <ws>             工作区根（runs/ 运行台账 + evals/ 评测台账）
  --tool <name>           产 run 工具名（可重复；缺省 run_scenario run_scenarios）
  --model <name>          评测模型名（缺省从转写 request 头探测，探测不到不落键）
输出：JSON（reports + reported/skipped/failed），供 scripts/eval-orchestrate.ps1 消费。`

export function parseEvalCollectArgs(argv: readonly string[]): EvalCollectArgs {
  const args: EvalCollectArgs = { latest: false, sessionsRoot: defaultSessionsRoot(), report: false, tools: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = (): string | undefined => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return undefined
      i++
      return v
    }
    if (a === '--session') {
      const v = next()
      if (v === undefined) {
        args.error = '--session 需要会话 id'
        break
      }
      args.sessionId = v
    } else if (a === '--latest') {
      args.latest = true
    } else if (a === '--sessions-root') {
      const v = next()
      if (v === undefined) {
        args.error = '--sessions-root 需要目录'
        break
      }
      args.sessionsRoot = resolve(v)
    } else if (a === '--report') {
      args.report = true
    } else if (a === '--root') {
      const v = next()
      if (v === undefined) {
        args.error = '--root 需要工作区根'
        break
      }
      args.root = resolve(v)
    } else if (a === '--tool') {
      const v = next()
      if (v === undefined) {
        args.error = '--tool 需要工具名'
        break
      }
      args.tools.push(v)
    } else if (a === '--model') {
      const v = next()
      if (v === undefined) {
        args.error = '--model 需要模型名'
        break
      }
      args.model = v
    } else {
      args.error = `未知参数：${a}`
      break
    }
  }
  if (args.error === undefined) {
    if (args.sessionId === undefined && !args.latest) args.error = '须给 --session <id> 或 --latest'
    else if (args.sessionId !== undefined && args.latest) args.error = '--session 与 --latest 二选一'
    else if (args.report && args.root === undefined) args.error = '--report 须配 --root <ws>'
    else if (args.tools.length === 0) args.tools = [...DEFAULT_RUN_TOOLS]
  }
  return args
}

/**
 * 采集（+可选报点）执行。报点走 reportEvalMetrics（悬空 runId 拒收 fail-loud）；
 * 同 runId 同指标同元数据的重复报点去重（编排重跑不刷台账噪声），如实计入 skipped。
 */
export async function runEvalCollectCli(argv: readonly string[]): Promise<EvalCollectCliResult> {
  const lines: string[] = []
  const emit = (line: string): void => {
    lines.push(line)
  }
  const args = parseEvalCollectArgs(argv)
  if (args.error !== undefined) {
    emit(`用法错误：${args.error}`)
    emit(USAGE)
    return { code: 2, output: lines.join('\n') }
  }
  const store = await openSessionStore(args.sessionsRoot)
  try {
    const sessionId = args.sessionId ?? (await latestSessionId(store))
    if (sessionId === undefined) {
      emit(`拒绝（NOT_FOUND）：${args.sessionsRoot} 下没有可采集的会话`)
      return { code: 1, output: lines.join('\n') }
    }
    // 显式 --session 不存在 → 受控拒绝文本（exit 1），不让持久化层异常裸栈冒到编排直出
    if (!(await store.persistence.list()).some((s) => s.header?.id === sessionId)) {
      emit(`拒绝（NOT_FOUND）：会话不存在：${sessionId}`)
      return { code: 1, output: lines.join('\n') }
    }
    const events = await loadSessionEvents(store, sessionId)
    const reports = collectRunEvalReports(events, {
      sessionId,
      tools: args.tools,
      ...(args.model === undefined ? {} : { model: args.model }),
    })
    const reported: string[] = []
    const skipped: string[] = []
    const failed: Array<{ runId: string; error: string }> = []
    if (args.report) {
      const root = args.root as string
      const existing = listEvalLedger(root).filter((e) => e.kind === 'metrics')
      for (const r of reports) {
        const dup = existing.some(
          (e) =>
            e.runId === r.runId
            // 同源去重（防虚报对账）：自报行不得吞掉实测行的出处——按 source 分槽比对
            && (e.source ?? 'self-reported') === 'measured'
            && canonicalJson(e.metrics) === canonicalJson(r.metrics)
            && canonicalJson(e.meta ?? {}) === canonicalJson(r.meta ?? {}),
        )
        if (dup) {
          skipped.push(r.runId)
          continue
        }
        try {
          // 转写实测采集 = measured 出处（防虚报对账：自报压不掉实测值）
          reportEvalMetrics(root, r.runId, r.metrics, r.meta, { source: 'measured' })
          reported.push(r.runId)
        } catch (e) {
          failed.push({
            runId: r.runId,
            error: e instanceof Error ? e.message : String(e),
          })
        }
      }
    }
    const payload = {
      sessionId,
      events: events.length,
      reports,
      ...(args.report ? { reported, skipped, failed } : {}),
      ...(() => {
        // 转写格式漂移诊断（缺告警=静默少报）：事件存在却认不出关键事件形 → 如实上墙
        const diagnostics: string[] = []
        if (events.length > 0) {
          let assistantEvents = 0
          let toolCallEvents = 0
          let runToolCalls = 0
          for (const ev of events) {
            if (ev.type === 'assistant/message') assistantEvents++
            else if (ev.type === 'tool/call') {
              toolCallEvents++
              const d = ev.data as Record<string, unknown> | undefined
              if (typeof d?.name === 'string' && args.tools.includes(d.name)) runToolCalls++
            }
          }
          if (assistantEvents === 0) {
            diagnostics.push('未识别到 assistant/message 事件（转写格式可能已变更：steps/usage 可能少报）')
          }
          if (toolCallEvents === 0) {
            diagnostics.push('未识别到 tool/call 事件（转写格式可能已变更：产 run 归因可能为空）')
          }
          if (runToolCalls > 0 && reports.length === 0) {
            diagnostics.push('检测到产 run 工具调用但未提取到 runId（结果渲染措辞可能已变更）')
          } else if (countRunCallsWithoutRunIds(events, args.tools) > 0) {
            diagnostics.push('部分产 run 工具回执未提取到 runId（结果渲染措辞可能已变更：对应 run 的 steps/token 可能少报）')
          }
        }
        return diagnostics.length > 0 ? { diagnostics } : {}
      })(),
    }
    emit(JSON.stringify(payload))
    return { code: failed.length > 0 ? 1 : 0, output: lines.join('\n') }
  } finally {
    await store.dispose()
  }
}

/* CLI 入口（直接执行时）：node dist/eval-collect.js … */
const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  runEvalCollectCli(process.argv.slice(2))
    .then((r) => {
      console.log(r.output)
      process.exitCode = r.code
    })
    .catch((e: unknown) => {
      // 受控拒绝（包/运行台账族）只留机器码回执；真程序错照常上抛
      if (e instanceof PackageStoreError) {
        console.log(`拒绝（${e.code}）：${e.message}`)
        process.exitCode = 1
        return
      }
      throw e
    })
}
