/**
 * 知识库 → LLM 解析 → 快速建模（规范 §5）。
 *
 * 硬规则（§5.3）：
 *  1. 原料永不直写包内 YAML；只产 draft 候选。
 *  2. 结论性表述禁止进入 O3 输出契约（只能落红线 forbiddenPhrases）。
 *  3. 同 (包 + 层 + kind + name) 对 pending/approved/merged 幂等跳过；rejected 不挡同名重提（恢复路径）。
 *  4. confidence < 0.75 强制人审；LLM 失败回落词面启发。
 *  5. LLM 永不直写生效版——物化只发生在人工 approve 之后。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { JsonValue } from './types.js'
import { derivePackage } from './derive.js'
import { OntoError } from './errors.js'
import { draftCandidateId, knowledgeSourceId, isValidId } from './ids.js'
import { isConclusionLike, parseWithFallback } from './llm.js'
import { assertWritable, loadPackage, normalizeScenarioPrep, readPackageMeta, savePackage } from './store.js'
import { ruleEngineConfigOf } from './scenario.js'
import type { RuleEngineConfig } from './rules.js'
import type {
  DraftCandidate,
  DraftItem,
  DraftProvenance,
  DraftTargetKind,
  KnowledgeSourceRecord,
  LlmPort,
  OntologyPackage,
  SkeletonRecord,
  SourceType,
} from './types.js'
import { DRAFT_TARGET_KINDS, SOURCE_TYPES } from './types.js'

/** 单源解析报告：收到/接受/幂等跳过/非法丢弃 + 引擎。 */
export interface ParseReport {
  received: number
  accepted: number
  idempotentSkipped: number
  invalidDropped: number
  engine: 'deepseek' | 'heuristic'
}

/** previewMaterialize 单条结果。 */
export interface MaterializePreviewItem {
  id: string
  ok: boolean
  error?: string
  targetKind: string
  name: string
  /** 将写入包的元素（RedLine 为 { scenarioId, phrases } 增量描述）。 */
  element?: JsonValue
  /** 变更摘要（人类可读一行）。 */
  summary: string
}

/**
 * 单条草案的结构化形状校验（DeepSeek 输出逐条过闸）。返回 null = 合法。
 * 只做形状闸门（已知边界）：嵌套内容（如 RedLine.phrases 元素类型、RelationType.from/to
 * 是否指向已有对象）不在此校验，由 applyDraftToPackage 物化兜底、validatePackage 终检。
 */
export function validateDraftItem(item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'not an object'
  const it = item as Record<string, unknown>
  if (it['layer'] !== 'O1' && it['layer'] !== 'O2' && it['layer'] !== 'O3') return 'bad layer'
  if (!(DRAFT_TARGET_KINDS as readonly string[]).includes(it['targetKind'] as string)) return 'bad targetKind'
  const op = it['op']
  if (op !== undefined && op !== 'create' && op !== 'update') return 'bad op'
  if (op === 'update' && (typeof it['targetId'] !== 'string' || !it['targetId'].trim())) {
    return 'update requires targetId'
  }
  if (typeof it['name'] !== 'string' || !it['name'].trim()) return 'bad name'
  const payload = it['payload']
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'bad payload'
  // update：白名单外字段起草即拒（fail-loud；曾静默入队并在物化时报 merged，冒烟才暴露——D9）
  if (op === 'update') {
    const kind = it['targetKind'] as string
    const norm = normalizeUpdatePayload(kind, payload as Record<string, unknown>)
    const bad = findNonUpdatableKey(kind, norm)
    if (bad !== undefined) {
      return `update payload field not updatable: ${bad} (allowed: ${(UPDATABLE[kind] ?? []).join(', ')})`
    }
  }
  const rationale = it['rationale']
  if (rationale !== undefined && rationale !== null && typeof rationale !== 'string') return 'bad rationale'
  // featureSources：须为 {特征名: OBJ-*/REL-*} 对象（起草即拒脏类型）
  if (it['targetKind'] === 'ScoreRule' || it['targetKind'] === 'ExclusionRule') {
    const fsmap = (payload as Record<string, unknown>)['featureSources']
    if (fsmap !== undefined && fsmap !== null) {
      if (typeof fsmap !== 'object' || Array.isArray(fsmap)) return 'bad payload.featureSources'
      for (const v of Object.values(fsmap as Record<string, unknown>)) {
        if (typeof v !== 'string' || !/^(OBJ|REL)-[A-Z0-9-]+$/.test(v)) {
          return 'bad payload.featureSources（值须为 OBJ-*/REL-* 字符串）'
        }
      }
    }
  }
  // 已知数值字段：出现即须为有限数字（null/缺省视作未填，由物化侧默认）
  const numericFields: Record<string, string[]> = {
    ScoreRule: ['weight', 'threshold'],
    ExclusionRule: ['factor'],
  }
  for (const field of numericFields[it['targetKind'] as string] ?? []) {
    const v = (payload as Record<string, unknown>)[field]
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
      return `bad payload.${field}`
    }
  }
  // ScenarioCard 嵌套数值：reviewGate.threshold（NaN/Infinity 不得入库）
  if (it['targetKind'] === 'ScenarioCard') {
    const rg = (payload as Record<string, unknown>)['reviewGate']
    if (rg !== undefined && rg !== null) {
      if (typeof rg !== 'object' || Array.isArray(rg)) return 'bad payload.reviewGate'
      const th = (rg as Record<string, unknown>)['threshold']
      if (th !== undefined && th !== null && (typeof th !== 'number' || !Number.isFinite(th))) {
        return 'bad payload.reviewGate.threshold'
      }
      // P-1：includeExcluded 只接受布尔（起草即拒，防脏类型入队）
      const ie = (rg as Record<string, unknown>)['includeExcluded']
      if (ie !== undefined && ie !== null && typeof ie !== 'boolean') {
        return 'bad payload.reviewGate.includeExcluded（须为布尔）'
      }
    }
    // scoreRefs 显式空数组非法（运行侧 truthy 会收窄到 0 条规则；起草即拒，与 validate 同口径）
    const scRefs = (payload as Record<string, unknown>)['scoreRefs']
    if (Array.isArray(scRefs) && scRefs.length === 0) {
      return 'bad payload.scoreRefs（显式空数组非法：缺省=全部请省略键；限定范围请至少列 1 条）'
    }
    // prep 结构起草即拒（与 validate PREP_INVALID 同口径；错型不得静默入队）
    const prepRaw = (payload as Record<string, unknown>)['prep']
    if (prepRaw !== undefined && prepRaw !== null) {
      if (typeof prepRaw !== 'object' || Array.isArray(prepRaw)) return 'bad payload.prep（须为对象）'
      const pr = prepRaw as Record<string, unknown>
      if (pr['expand'] !== undefined && pr['expand'] !== null) {
        const e = pr['expand']
        if (typeof e !== 'object' || Array.isArray(e)) return 'bad payload.prep.expand（须为对象）'
        const er = e as Record<string, unknown>
        if (
          'hops' in er
          && (typeof er['hops'] !== 'number'
            || !Number.isInteger(er['hops'])
            || (er['hops'] as number) < 0
            || (er['hops'] as number) > 3)
        ) {
          return 'bad payload.prep.expand.hops（须为 0..3 整数）'
        }
        if ('direction' in er && er['direction'] !== 'out' && er['direction'] !== 'in' && er['direction'] !== 'both') {
          return 'bad payload.prep.expand.direction（须为 out|in|both）'
        }
        if ('relationTypes' in er) {
          const rt = er['relationTypes']
          if (!Array.isArray(rt) || (rt as unknown[]).some((t) => typeof t !== 'string' || t === '')) {
            return 'bad payload.prep.expand.relationTypes（须为非空字符串数组）'
          }
        }
      }
      if ('features' in pr && typeof pr['features'] !== 'boolean') {
        return 'bad payload.prep.features（须为布尔）'
      }
      if (pr['expand'] === undefined && pr['features'] === undefined) {
        return 'bad payload.prep（至少须声明 expand 或 features 之一）'
      }
    }
  }
  const conf = it['confidence']
  if (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0 || conf > 1) return 'bad confidence'
  return null
}

export class KnowledgeError extends OntoError {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = 'KnowledgeError'
  }
}

/**
 * CONCLUSION_BLOCKED 统一路径指引（D5）：拒绝即给可执行落法——
 * 此前只说「只能落 RedLine」，恢复路径靠调用方自悟。
 */
const REDLINE_HOWTO =
  '（正确路径：新草案 targetKind=RedLine、targetId=场景ID 或 payload.scenarioId、payload.phrases=[短语…]，追加进该场景 forbiddenPhrases；多场景必须显式给场景 ID）'

/** payload.featureSources 规范化：非对象/空 → undefined；过滤非字符串值。 */
function featureSourcesOf(p: Record<string, unknown>): { featureSources?: Record<string, string> } {
  const raw = p['featureSources']
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v) out[k] = v
  }
  return Object.keys(out).length > 0 ? { featureSources: out } : {}
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** packageId 归一：知识管线约定裸包名（meta.name）；`name@version` 形态剥版本段（幂等）。 */
function normalizePackageId(packageId: string): string {
  // wire 直传可能非 string（原代码直接 .lastIndexOf 裸抛 TypeError）——一律受控错误面。
  // 空串按原语义保留（listSources('') 过滤无匹配返回 []，不抛错）；写入路径另拒空。
  if (typeof packageId !== 'string') {
    throw new KnowledgeError('BAD_PACKAGE_ID', `packageId 必须是字符串: ${JSON.stringify(packageId)}`)
  }
  const at = packageId.lastIndexOf('@')
  return at > 0 ? packageId.slice(0, at) : packageId
}

/** 对话开局骨架存储（conversational-modeling P3/I6）：`<dataDir>/knowledge/skeletons/<pkg>.json`。 */
export class SkeletonStore {
  readonly root: string

  constructor(dataDir: string) {
    this.root = join(dataDir, 'knowledge', 'skeletons')
    mkdirSync(this.root, { recursive: true })
  }

  private pathOf(packageId: string): string {
    return join(this.root, `${normalizePackageId(packageId)}.json`)
  }

  /** 读取骨架；不存在返回 null（无骨架 = 不启用 I6 门，保持既有管线兼容）。 */
  get(packageId: string): SkeletonRecord | null {
    try {
      const p = this.pathOf(packageId)
      if (!existsSync(p)) return null
      const rec = JSON.parse(readFileSync(p, 'utf8')) as SkeletonRecord
      if (!rec || typeof rec !== 'object' || !Array.isArray(rec.ids)) return null
      return rec
    } catch {
      return null
    }
  }

  /** 保存骨架（updatedAt 每次刷新）。 */
  save(rec: Omit<SkeletonRecord, 'updatedAt'>): SkeletonRecord {
    if (typeof rec.packageId !== 'string' || normalizePackageId(rec.packageId) === '') {
      throw new KnowledgeError('BAD_PACKAGE_ID', 'skeleton packageId 不得为空')
    }
    if (!Array.isArray(rec.ids)) {
      throw new KnowledgeError('BAD_SKELETON', 'skeleton.ids 必须是字符串数组')
    }
    const next: SkeletonRecord = {
      ...rec,
      packageId: normalizePackageId(rec.packageId),
      ids: rec.ids.map(String),
      updatedAt: new Date().toISOString(),
    }
    writeFileSync(this.pathOf(next.packageId), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return next
  }
}

/** 知识库存储（profile 数据目录下的一等运行时状态）。 */
export class KnowledgeStore {
  readonly root: string
  /** 对话骨架（同数据目录）；skeleton 门在 materialize 前置（I6）。 */
  readonly skeletons: SkeletonStore

  constructor(dataDir: string) {
    this.root = join(dataDir, 'knowledge')
    this.skeletons = new SkeletonStore(dataDir)
    mkdirSync(join(this.root, 'sources'), { recursive: true })
    if (!existsSync(this.queuePath)) writeFileSync(this.queuePath, '[]\n', 'utf8')
  }

  private get queuePath(): string {
    return join(this.root, 'queue.json')
  }

  private loadQueue(): DraftCandidate[] {
    try {
      return JSON.parse(readFileSync(this.queuePath, 'utf8')) as DraftCandidate[]
    } catch {
      return []
    }
  }

  private saveQueue(queue: DraftCandidate[]): void {
    writeFileSync(this.queuePath, `${JSON.stringify(queue, null, 2)}\n`, 'utf8')
  }

  /* ── 上传（sha256 幂等） ────────────────────────────────────────────── */

  uploadSource(input: {
    packageId: string
    sourceType: SourceType
    name: string
    content: string
  }): KnowledgeSourceRecord {
    if (!SOURCE_TYPES.includes(input.sourceType)) {
      throw new KnowledgeError('BAD_SOURCE_TYPE', `unknown sourceType ${input.sourceType}`)
    }
    // packageId 归一为裸包名（meta.name）：知识管线唯一约定；`name@version` 形态剥版本段（幂等），
    // 工具面/工作台/wire 直传两种写法入库一致（S2.6 闭环）。写入路径空串拒绝（空 packageId 不入库）。
    const packageId = normalizePackageId(input.packageId)
    if (packageId === '') {
      throw new KnowledgeError('BAD_PACKAGE_ID', 'packageId 不得为空')
    }
    const sha256 = sha256Hex(input.content)
    const existing = this.listSources().find(
      (s) => s.sha256 === sha256 && normalizePackageId(s.packageId) === packageId,
    )
    if (existing) return existing
    const id = knowledgeSourceId(`${packageId}|${input.sourceType}|${input.name}|${sha256}`)
    const record: KnowledgeSourceRecord = {
      id,
      packageId,
      sourceType: input.sourceType,
      name: input.name,
      content: input.content,
      sha256,
      parseStatus: 'uploaded',
      uploadedAt: new Date().toISOString(),
    }
    writeFileSync(join(this.root, 'sources', `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    return record
  }

  listSources(packageId?: string): KnowledgeSourceRecord[] {
    const dir = join(this.root, 'sources')
    const want = packageId === undefined ? undefined : normalizePackageId(packageId)
    const out: KnowledgeSourceRecord[] = []
    for (const f of readdirSafe(dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const rec = JSON.parse(readFileSync(join(dir, f), 'utf8')) as KnowledgeSourceRecord
        if (!want || normalizePackageId(rec.packageId) === want) out.push(rec)
      } catch {
        /* skip */
      }
    }
    return out.sort((a, b) => (a.uploadedAt < b.uploadedAt ? -1 : 1))
  }

  getSource(id: string): KnowledgeSourceRecord {
    const path = join(this.root, 'sources', `${id}.json`)
    if (!existsSync(path)) throw new KnowledgeError('SOURCE_NOT_FOUND', `source ${id} not found`)
    return JSON.parse(readFileSync(path, 'utf8')) as KnowledgeSourceRecord
  }

  /* ── 解析（LLM → 候选队列；幂等） ──────────────────────────────────── */

  async parseSource(
    sourceId: string,
    llm: LlmPort,
  ): Promise<{ added: DraftCandidate[]; engine: 'deepseek' | 'heuristic'; report: ParseReport }> {
    const src = this.getSource(sourceId)
    const { items, engine } = await parseWithFallback(llm, {
      sourceType: src.sourceType,
      content: src.content,
      packageName: src.packageId,
    })
    const queue = this.loadQueue()
    const added: DraftCandidate[] = []
    let invalidDropped = 0
    let idempotentSkipped = 0
    for (const raw of items) {
      if (validateDraftItem(raw) !== null) {
        invalidDropped++
        continue
      }
      const item = raw as DraftItem
      // 幂等键用 sourceName（解析原始名）；人审改 name 不影响同源去重；update 按 targetId 区分
      const nm = item.name
      const key =
        item.op === 'update'
          ? `${src.packageId}|${item.layer}|${item.targetKind}|${item.targetId}|${nm}`
          : `${src.packageId}|${item.layer}|${item.targetKind}|${nm}`
      const sameKey = (c: DraftCandidate): boolean =>
        c.op === 'update'
          ? `${c.packageId}|${c.layer}|${c.targetKind}|${c.targetId}|${c.sourceName ?? c.name}` === key
          : `${c.packageId}|${c.layer}|${c.targetKind}|${c.sourceName ?? c.name}` === key
      // 幂等只挡在途/已定稿（pending/approved/merged）；rejected 不挡——驳回后可同名重解析（D6 恢复路径）
      if (queue.some((c) => sameKey(c) && c.status !== 'rejected')) {
        idempotentSkipped++
        continue
      }
      const retries = queue.filter(sameKey).length
      const conclusionLike = isConclusionLike(item)
      const cand: DraftCandidate = {
        ...item,
        id: draftCandidateId(retries === 0 ? key : `${key}|retry-${retries}`),
        packageId: src.packageId,
        sourceId,
        sourceName: item.name,
        status: 'pending',
        forcedReview: item.confidence < 0.75,
        conclusionLike,
        provenance: { sourceId },
        createdAt: new Date().toISOString(),
      }
      queue.push(cand)
      added.push(cand)
    }
    this.saveQueue(queue)
    src.parseStatus = 'parsed'
    writeFileSync(join(this.root, 'sources', `${sourceId}.json`), `${JSON.stringify(src, null, 2)}\n`, 'utf8')
    const report: ParseReport = {
      received: items.length,
      accepted: added.length,
      idempotentSkipped,
      invalidDropped,
      engine,
    }
    return { added, engine, report }
  }

  /* ── 人审队列 ──────────────────────────────────────────────────────── */

  /**
   * 对话轮直起草（conversational-modeling P3：draft_elements 落点）。
   * 与 parseSource 同闸门：validateDraftItem / 幂等键 / conclusionLike / forcedReview；
   * 永远只入草案队列（pending），不写包（I1）。
   */
  addDraft(input: {
    packageId: string
    item: DraftItem
    provenance?: DraftProvenance
  }): DraftCandidate {
    const packageId = normalizePackageId(input.packageId)
    if (packageId === '') {
      throw new KnowledgeError('BAD_PACKAGE_ID', 'packageId 不得为空')
    }
    const bad = validateDraftItem(input.item)
    if (bad) throw new KnowledgeError('BAD_DRAFT', `draft invalid: ${bad}`)
    // 溯源轻校验（experience-loop S4.4）：runId 若给必须是非空字符串
    if (input.provenance?.runId !== undefined && (typeof input.provenance.runId !== 'string' || input.provenance.runId === '')) {
      throw new KnowledgeError('BAD_DRAFT', 'provenance.runId must be a non-empty string')
    }
    const item = input.item
    const nm = item.name
    const key =
      item.op === 'update'
        ? `${packageId}|${item.layer}|${item.targetKind}|${item.targetId}|${nm}`
        : `${packageId}|${item.layer}|${item.targetKind}|${nm}`
    const queue = this.loadQueue()
    const sameKey = (c: DraftCandidate): boolean =>
      c.op === 'update'
        ? `${c.packageId}|${c.layer}|${c.targetKind}|${c.targetId}|${c.sourceName ?? c.name}` === key
        : `${c.packageId}|${c.layer}|${c.targetKind}|${c.sourceName ?? c.name}` === key
    // 幂等只挡在途/已定稿；rejected 同名允许重新起草（驳回→修复→重提的恢复路径，D6）。
    // pending 同 key 重提 = 就地更新载荷（对话轮改文案/修字段的主路径）——此前静默返回旧草案，
    // 模型重提无效后被迫翻源码才发现。approved/merged 已定稿不覆盖（须 reject 或走人审编辑）。
    const matches = queue.filter(sameKey)
    const live = matches.find((c) => c.status !== 'rejected')
    if (live) {
      if (live.status === 'pending') {
        live.payload = item.payload
        live.name = item.name
        if (item.rationale !== undefined) live.rationale = item.rationale
        live.confidence = item.confidence
        live.forcedReview = live.confidence < 0.75
        live.conclusionLike = isConclusionLike(live)
        if (input.provenance !== undefined) {
          live.provenance = { ...(live.provenance ?? {}), ...input.provenance }
        }
        this.saveQueue(queue)
      }
      return live
    }
    const retries = matches.length
    const cand: DraftCandidate = {
      ...item,
      id: draftCandidateId(retries === 0 ? key : `${key}|retry-${retries}`),
      packageId,
      sourceId: input.provenance?.sourceId ?? '',
      sourceName: item.name,
      status: 'pending',
      forcedReview: item.confidence < 0.75,
      conclusionLike: isConclusionLike(item),
      provenance: input.provenance ?? {},
      createdAt: new Date().toISOString(),
    }
    queue.push(cand)
    this.saveQueue(queue)
    return cand
  }

  listCandidates(filter?: { packageId?: string; status?: DraftCandidate['status'] }): DraftCandidate[] {
    const want = filter?.packageId ? normalizePackageId(filter.packageId) : undefined
    return this.loadQueue().filter(
      (c) => (!want || normalizePackageId(c.packageId) === want) && (!filter?.status || c.status === filter.status),
    )
  }

  getCandidate(id: string): DraftCandidate {
    const c = this.loadQueue().find((x) => x.id === id)
    if (!c) throw new KnowledgeError('CANDIDATE_NOT_FOUND', `candidate ${id} not found`)
    return c
  }

  /**
   * 批准前编辑草案载荷（人审动作的一部分；仅 pending 可改）。
   * 改 confidence 会重算 forcedReview；改内容会重算 conclusionLike；合入后整条复检非法即拒存。
   */
  updateCandidate(
    id: string,
    patch: { name?: string; payload?: Record<string, unknown>; rationale?: string; confidence?: number },
  ): DraftCandidate {
    const queue = this.loadQueue()
    const c = queue.find((x) => x.id === id)
    if (!c) throw new KnowledgeError('CANDIDATE_NOT_FOUND', `candidate ${id} not found`)
    if (c.status !== 'pending') {
      throw new KnowledgeError('CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
    }
    const next: DraftCandidate = { ...c }
    if (patch.payload !== undefined) next.payload = patch.payload as Record<string, JsonValue>
    if (patch.name !== undefined) {
      // 改名同步 payload.name（物化侧 payload.name 优先）；仅当 payload.name 与旧名一致
      // （解析时的自动副本）才同步。patch.payload 显式带 name 键视为故意保留，不覆盖。
      const explicitName =
        patch.payload !== undefined && Object.prototype.hasOwnProperty.call(patch.payload, 'name')
      const pay = next.payload
      if (!explicitName && pay && typeof pay === 'object' && (pay as Record<string, unknown>)['name'] === c.name) {
        next.payload = { ...(pay as Record<string, unknown>), name: patch.name }
      }
      next.name = patch.name
    }
    if (patch.rationale !== undefined) next.rationale = patch.rationale
    if (patch.confidence !== undefined) {
      if (!Number.isFinite(patch.confidence) || patch.confidence < 0 || patch.confidence > 1) {
        throw new KnowledgeError('BAD_CONFIDENCE', 'confidence must be a number in [0,1]')
      }
      next.confidence = patch.confidence
    }
    // 合入后整条复检（空 name / 非对象 payload / 非数值 weight 等一律拒存）
    const bad = validateDraftItem(next)
    if (bad) throw new KnowledgeError('BAD_DRAFT', `draft invalid after edit: ${bad}`)
    next.forcedReview = next.confidence < 0.75
    next.conclusionLike = isConclusionLike(next)
    Object.assign(c, next)
    this.saveQueue(queue)
    return c
  }

  /**
   * 人审动作：approve / reject / merge（合并进已有元素名）。
   * LLM/agent 路径永不绕过此入口直写包。
   */
  reviewCandidate(
    id: string,
    action: 'approve' | 'reject' | 'merge',
    opts: { mergeIntoName?: string; reviewedBy?: string; approvalDigest?: string } = {},
  ): DraftCandidate {
    const queue = this.loadQueue()
    const c = queue.find((x) => x.id === id)
    if (!c) throw new KnowledgeError('CANDIDATE_NOT_FOUND', `candidate ${id} not found`)
    if (action === 'approve') {
      if (c.status !== 'pending') {
        throw new KnowledgeError('CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      // 结论性表述不允许批准进任何非 RedLine 目标（§5.3.2）
      if (c.conclusionLike && c.targetKind !== 'RedLine') {
        throw new KnowledgeError(
          'CONCLUSION_BLOCKED',
          `结论性表述禁止进入 ${c.targetKind}（只能落 RedLine 红线）${REDLINE_HOWTO}`,
        )
      }
      c.status = 'approved'
    } else if (action === 'reject') {
      // merged 不可驳回；pending/approved（已批未物化，恢复路径）/已 rejected 幂等 → rejected。
      // approved 可驳回：中断残留的「已批未写」不能卡死在 CANDIDATE_FINALIZED。
      if (c.status === 'merged') {
        throw new KnowledgeError('CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      // 驳回会覆盖 reviewedBy：先把原批准留痕挪到 approvedBy/approvedAt，审计链不断。
      if (c.status === 'approved' && c.reviewedBy !== undefined) {
        c.approvedBy = c.reviewedBy
        c.approvedAt = c.reviewedAt
      }
      c.status = 'rejected'
    } else {
      // merge 仍仅 pending 可入（与 updateCandidate 同口径）
      if (c.status !== 'pending') {
        throw new KnowledgeError('CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      if (!opts.mergeIntoName) {
        throw new KnowledgeError('MERGE_TARGET_REQUIRED', 'merge requires mergeIntoName')
      }
      c.status = 'merged'
      c.payload = { ...c.payload, mergeInto: opts.mergeIntoName }
    }
    // 人审留痕（I1/I5）：谁在哪个面执行了审定动作，入队列可审计回看。
    if (opts.reviewedBy !== undefined) c.reviewedBy = String(opts.reviewedBy)
    // 批准凭证摘要（可信人审 T2.1）：绑定批准时的内容指纹，物化/导出可回查。
    if (opts.approvalDigest !== undefined) c.approvalDigest = String(opts.approvalDigest)
    c.reviewedAt = new Date().toISOString()
    this.saveQueue(queue)
    return c
  }

  /* ── 物化（approved → 包 YAML；ISSUED 拒绝） ───────────────────────── */

  /**
   * 将 approved 候选物化进包版本目录。硬规则：
   * - 只物化 status=approved 的候选（pending/forcedReview 未过人审的拒绝）
   * - ISSUED 包拒绝写入（§3.4）
   * - 结论性表述只落 forbiddenPhrases 红线，绝不进输出契约（§5.3.2）
   * - 物化改写源文件后自动重派生（D6）：否则包立刻 DERIVED_DRIFT 不可读，
   *   逼 agent 走提权 CLI derive 才能恢复。
   * - 重派生失败 → 回滚包源与候选 appliedAs（P2-2）：不留「源已改、派生未更、
   *   重试 DUP_ID」的死锁；候选保持 approved 可重试。
   * - `opts.derive` 可注入（测试桩）；缺省 derivePackage。
   * - `notes`：结构位回执（如 SkillTemplate 多场景未接线提示），人审/模型面可读。
   */
  materialize(
    versionDir: string,
    candidateIds: string[],
    opts?: { derive?: (dir: string) => unknown },
  ): { applied: string[]; skipped: Array<{ id: string; reason: string }>; notes?: string[] } {
    const meta = readPackageMeta(versionDir)
    const queue = this.loadQueue()
    const applied: string[] = []
    const skipped: Array<{ id: string; reason: string }> = []
    const notes: string[] = []

    const targets = candidateIds.map((id) => {
      const c = queue.find((x) => x.id === id)
      if (!c) throw new KnowledgeError('CANDIDATE_NOT_FOUND', `candidate ${id} not found`)
      return c
    })
    // I6 骨架门：骨架存在且未确认 → 全部拒物化（无骨架记录 = 不启用，保持既有管线兼容）。
    const skeleton = this.skeletons.get(meta.name)
    if (skeleton && !skeleton.confirmed) {
      for (const c of targets) {
        skipped.push({ id: c.id, reason: 'skeleton 未确认，不得物化（I6）' })
      }
      return { applied, skipped }
    }
    const inSkeleton = (id: string): boolean => !skeleton || skeleton.ids.includes(id)
    const eligible: typeof targets = []
    for (const c of targets) {
      // 比较前归一（旧数据可能存 name@version）：与 uploadSource 入库口径一致，避免误判 mismatch。
      if (typeof c.packageId !== 'string' || normalizePackageId(c.packageId) !== meta.name) {
        skipped.push({ id: c.id, reason: `package mismatch: 候选属于 ${c.packageId}，目标包为 ${meta.name}` })
        continue
      }
      if (c.status !== 'approved') {
        skipped.push({ id: c.id, reason: `status=${c.status}，未经人审批准不得物化` })
        continue
      }
      // 显式 payload.id 超骨架 → 拒（ID 漂移源头拦截）。
      const explicitId = (c.payload as Record<string, unknown> | undefined)?.['id']
      if (typeof explicitId === 'string' && explicitId && !inSkeleton(explicitId)) {
        skipped.push({ id: c.id, reason: `ID ${explicitId} 不在骨架内（I6）` })
        continue
      }
      eligible.push(c)
    }
    if (eligible.length === 0) return { applied, skipped }

    // ISSUED 拒写（对 agent 路径是一等硬约束）
    try {
      assertWritable(versionDir)
    } catch (e) {
      throw new KnowledgeError(
        'PACKAGE_READONLY',
        `${meta.name}@${meta.version} 已签发，知识物化拒绝写入（先 fork 新版本）`,
      )
    }

    const pkg = loadPackage(versionDir)
    // P2-2：整批落盘前快照——derive 失败时回滚到物化前源状态，避免半写死锁。
    const originalSnap = snapshotPkg(pkg)
    const weightTouched = new Set<string>()
    /** 对话起草（draft_elements 带 turnId）强制骨架门：无骨架/未确认一律拒（I6 对话路径）。 */
    const isConversationDraft = (c: DraftCandidate): boolean =>
      typeof c.provenance?.turnId === 'string' && c.provenance.turnId !== ''
    for (const c of eligible) {
      if (isConversationDraft(c) && !skeleton) {
        skipped.push({ id: c.id, reason: '对话起草须先 save_skeleton 落骨架并确认（I6）' })
        continue
      }
      if (isConversationDraft(c) && skeleton && !skeleton.confirmed) {
        skipped.push({ id: c.id, reason: 'skeleton 未确认，不得物化对话草案（I6）' })
        continue
      }
      // 自动分配 ID 也必须在骨架内：先干跑应用，超界即回滚该条（I6 全覆盖）。
      // 口径：I6 只约束新增 Schema ID；update/属性/红线不新增 ID，按 ID 段对照骨架。
      const before = snapshotPkg(pkg)
      const wireOut: { wire?: { wired: true; scenarioId: string } | { wired: false; reason: string } } = {}
      try {
        c.appliedAs = applyDraftToPackage(pkg, c, wireOut)
        const idSegment = c.appliedAs.split('.')[0]
        if (!inSkeleton(idSegment)) {
          restorePkg(pkg, before)
          delete c.appliedAs
          skipped.push({ id: c.id, reason: `ID ${idSegment} 不在骨架内（I6）` })
          continue
        }
        if (wireOut.wire && !wireOut.wire.wired) {
          notes.push(`${c.appliedAs}: ${wireOut.wire.reason}`)
        }
        if (c.op === 'update' && c.targetKind === 'ScoreRule' && 'weight' in (c.payload ?? {})) {
          weightTouched.add(c.appliedAs)
        }
        applied.push(c.id)
      } catch (e) {
        // 半成品回滚（E1-3：接线失败不得留下已 push 的 skillTemplates）
        restorePkg(pkg, before)
        delete c.appliedAs
        skipped.push({ id: c.id, reason: e instanceof Error ? e.message : String(e) })
      }
    }
    // 权重联动归一（P3）：显式权重为准，未动规则吸收残差并同步技能模板——批量一次，避免互相打架。
    if (weightTouched.size > 0) renormalizeWeights(pkg, weightTouched)
    savePackage(versionDir, pkg)
    // D6：源文件已变，同事务重派生，保持 loadgate 绿（未物化则源未变，不重派生）。
    // P2-2：derive 失败 → 回滚源 + 清 appliedAs + 不标 merged，候选保持 approved 可重试。
    if (applied.length > 0) {
      const derive = opts?.derive ?? derivePackage
      try {
        derive(versionDir)
      } catch (e) {
        restorePkg(pkg, originalSnap)
        try {
          savePackage(versionDir, pkg)
        } catch {
          /* 回滚落盘失败仍继续清队列，错误面由下方 KnowledgeError 承载 */
        }
        for (const id of applied) {
          const c = queue.find((x) => x.id === id)
          if (c) delete c.appliedAs
        }
        this.saveQueue(queue)
        throw new KnowledgeError(
          'DERIVE_FAILED',
          `物化后自动重派生失败，已回滚包源与候选状态（可重试）：${e instanceof Error ? e.message : String(e)}`,
        )
      }
    }

    for (const c of queue) {
      if (applied.includes(c.id)) c.status = 'merged'
    }
    this.saveQueue(queue)
    return { applied, skipped, ...(notes.length > 0 ? { notes } : {}) }
  }

  /**
   * 干跑预览：把候选应用到包模型副本，返回每个候选将物化成的元素/变更，不落盘。
   * 不校验 status（批准前也要能看 diff）；不拒 ISSUED（只读预览）。
   * 与 materialize 同语义：共享一份副本按序累积应用（后条可见前条的插入）。
   */
  previewMaterialize(versionDir: string, candidateIds: string[]): MaterializePreviewItem[] {
    const meta = readPackageMeta(versionDir)
    const pkg = loadPackage(versionDir)
    const queue = this.loadQueue()
    const out: MaterializePreviewItem[] = []
    for (const id of candidateIds) {
      const c = queue.find((x) => x.id === id)
      if (!c) {
        out.push({ id, ok: false, error: `candidate ${id} not found`, targetKind: '-', name: '-', summary: '' })
        continue
      }
      if (typeof c.packageId !== 'string' || normalizePackageId(c.packageId) !== meta.name) {
        out.push({
          id,
          ok: false,
          error: `candidate ${id} belongs to package ${c.packageId}, not ${meta.name}`,
          targetKind: c.targetKind,
          name: c.name,
          summary: '',
        })
        continue
      }
      try {
        const before = snapshotPkg(pkg)
        applyDraftToPackage(pkg, c)
        const delta = diffSnapshot(before, snapshotPkg(pkg))
        // Attribute 的 diff 定位到宿主对象，摘要补上属性名便于人审定位
        const summary = c.targetKind === 'Attribute' ? `属性「${c.name}」→ ${delta.summary}` : delta.summary
        out.push({ id, ok: true, targetKind: c.targetKind, name: c.name, element: delta.element as JsonValue, summary })
      } catch (e) {
        out.push({
          id,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          targetKind: c.targetKind,
          name: c.name,
          summary: '',
        })
      }
    }
    return out
  }
}

/** 包模型快照：各集合的 JSON 串（用于干跑 diff）。 */
function snapshotPkg(pkg: OntologyPackage): Record<string, string> {
  return {
    objects: JSON.stringify(pkg.objects),
    relations: JSON.stringify(pkg.relations),
    dictionaries: JSON.stringify(pkg.dictionaries),
    behaviors: JSON.stringify(pkg.behaviors),
    scoreRules: JSON.stringify(pkg.scoreRules),
    exclusionRules: JSON.stringify(pkg.exclusionRules),
    skillTemplates: JSON.stringify(pkg.skillTemplates),
    scenarios: JSON.stringify(pkg.scenarios),
    fieldMaps: JSON.stringify(pkg.fieldMaps),
    apiSources: JSON.stringify(pkg.apiSources),
  }
}

/** 从快照还原内存模型（骨架门超界回滚单条草案）。 */
function restorePkg(pkg: OntologyPackage, snap: Record<string, string>): void {
  pkg.objects = JSON.parse(snap.objects)
  pkg.relations = JSON.parse(snap.relations)
  pkg.dictionaries = JSON.parse(snap.dictionaries)
  pkg.behaviors = JSON.parse(snap.behaviors)
  pkg.scoreRules = JSON.parse(snap.scoreRules)
  pkg.exclusionRules = JSON.parse(snap.exclusionRules)
  pkg.skillTemplates = JSON.parse(snap.skillTemplates)
  pkg.scenarios = JSON.parse(snap.scenarios)
  pkg.fieldMaps = JSON.parse(snap.fieldMaps)
  pkg.apiSources = JSON.parse(snap.apiSources)
}

function diffSnapshot(
  before: Record<string, string>,
  after: Record<string, string>,
): { element: unknown; summary: string } {
  const labels: Record<string, string> = {
    objects: 'ObjectType',
    relations: 'RelationType',
    dictionaries: 'Dictionary',
    behaviors: 'BehaviorType',
    scoreRules: 'ScoreRule',
    exclusionRules: 'ExclusionRule',
    skillTemplates: 'SkillTemplate',
    scenarios: 'ScenarioCard',
    fieldMaps: 'FieldMap',
    apiSources: 'ApiSource',
  }
  const parts: string[] = []
  const elements: unknown[] = []
  for (const key of Object.keys(before)) {
    if (before[key] === after[key]) continue
    const arr = JSON.parse(after[key]) as unknown[]
    const prev = JSON.parse(before[key]) as unknown[]
    // 新增元素：取数组尾部差异；修改元素（RedLine 改 forbiddenPhrases）：取全部变化项
    const changed = arr.length > prev.length ? arr.slice(prev.length) : arr.filter((x, i) => JSON.stringify(x) !== JSON.stringify(prev[i]))
    if (changed.length === 0) {
      parts.push('（变更未定位）')
      continue
    }
    if (key === 'scenarios') {
      for (const el of changed) {
        const s = el as { id?: string; name?: string; outputContract?: { forbiddenPhrases?: string[] } }
        const prevRaw = prev.find((x) => (x as { id?: string }).id === s.id)
        if (prevRaw === undefined) {
          // 新建场景卡：展示整元素（RedLine 禁语增量只适用于已存在场景的原地合并）
          elements.push(el)
          parts.push(`→ ${labels[key]} ${s.id ?? ''}${s.name ? `「${s.name}」` : ''}`)
          continue
        }
        const prevS = prevRaw as { outputContract?: { forbiddenPhrases?: string[] } }
        const beforePhrases = new Set(prevS.outputContract?.forbiddenPhrases ?? [])
        const newPhrases = (s.outputContract?.forbiddenPhrases ?? []).filter((p) => !beforePhrases.has(p))
        if (newPhrases.length > 0) {
          elements.push({ scenarioId: s.id, phrases: newPhrases })
          parts.push(`→ ${labels[key]} ${s.id ?? ''} 禁语 +${newPhrases.length}: ${newPhrases.join('、')}`)
        } else {
          elements.push(el)
          parts.push(`→ ${labels[key]} ${s.id ?? ''}（内容变更）`)
        }
      }
      continue
    }
    for (const el of changed) {
      elements.push(el)
      const id = (el as { id?: string })?.id ?? '?'
      const name = (el as { name?: string })?.name ?? ''
      parts.push(`→ ${labels[key]} ${id}${name ? `「${name}」` : ''}`)
    }
  }
  if (parts.length === 0) return { element: null, summary: '（无变化）' }
  // 单项保持原形状（element = 单个元素/RedLine 增量）；多项返回数组
  return { element: elements.length === 1 ? elements[0] : elements, summary: parts.join('；') }
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 草案 → 包模型
 * ═══════════════════════════════════════════════════════════════════════════ */

const MAX_ID_SEQ = 900

function nextId(pkg: OntologyPackage, prefix: string, tag: string): string {
  const taken = new Set<string>()
  for (const o of pkg.objects) taken.add(o.id)
  for (const r of pkg.relations) taken.add(r.id)
  for (const b of pkg.behaviors) taken.add(b.id)
  for (const r of pkg.scoreRules) taken.add(r.id)
  for (const r of pkg.exclusionRules) taken.add(r.id)
  for (const s of pkg.skillTemplates) taken.add(s.id)
  for (const s of pkg.scenarios) taken.add(s.id)
  for (const f of pkg.fieldMaps) taken.add(f.id)
  for (const s of pkg.apiSources) taken.add(s.id)
  for (const m of pkg.sourceMaps ?? []) taken.add(m.id)
  for (let i = 1; i < MAX_ID_SEQ; i++) {
    const id = `${prefix}-${tag}-${i}`
    if (!taken.has(id)) return id
  }
  throw new KnowledgeError('ID_EXHAUSTED', `cannot allocate ${prefix}-${tag}-* id`)
}

function tagOf(pkg: OntologyPackage): string {
  const domain = (pkg.meta.domain || 'GEN').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'GEN'
  return domain.slice(0, 12)
}

/* ── 更新/接线（conversational-modeling P3：op='update'） ───────────────── */

/** 各 targetKind 可更新字段（与 create 分支同源；未列字段一律拒改，防脏键入包）。 */
const UPDATABLE: Record<string, string[]> = {
  ObjectType: ['name', 'idRule', 'attributes', 'lifecycle'],
  RelationType: ['name', 'from', 'to', 'attributes'],
  Attribute: ['name', 'type', 'refObject', 'enumValuesRef'],
  Dictionary: ['name', 'values'],
  BehaviorType: ['name', 'anchor', 'relations', 'states', 'trigger'],
  ScoreRule: ['name', 'description', 'weight', 'expression', 'threshold', 'evidenceTemplate', 'featureSources'],
  ExclusionRule: ['name', 'action', 'factor', 'condition', 'featureSources'],
  SkillTemplate: ['name', 'weights', 'steps', 'outputTemplate'],
  ScenarioCard: ['name', 'goal', 'boundary', 'inputs', 'outputs', 'pipeline', 'behaviorRefs', 'exclusionRefs', 'scoreRefs', 'flowRefs', 'queryRefs', 'roleRefs', 'prep', 'outputContract', 'reviewGate', 'auditChecks'],
  Term: ['name', 'aliases', 'description', 'domain'],
  FieldMap: ['name', 'source', 'target'],
  ApiSource: ['name', 'sourceType', 'endpoint'],
  SourceMap: ['description', 'collection', 'objectType', 'idTemplate', 'timeField', 'fields', 'relationType', 'from', 'to', 'targetCollection', 'idField', 'objectRefField', 'features', 'tagsField', 'behaviorType', 'objectRefTemplate', 'attrMap', 'eventsPath'],
}

const clamp01 = (w: number): number => Math.min(1, Math.max(0, w))

/**
 * update 载荷归一（与 create 同源，消除字段路径不对称）：
 * ScenarioCard 顶层 `mustInclude` → `outputContract.mustInclude`（create 分支即读顶层，
 * update 白名单只认 outputContract——曾导致同一字段 create 可写、update 静默丢失）。
 */
function normalizeUpdatePayload(kind: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (kind !== 'ScenarioCard' || payload['mustInclude'] === undefined) return payload
  const { mustInclude, ...rest } = payload
  const oc = rest['outputContract']
  const base = oc !== null && typeof oc === 'object' && !Array.isArray(oc) ? (oc as Record<string, unknown>) : {}
  return { ...rest, outputContract: { ...base, mustInclude } }
}

/**
 * update 白名单检查：返回首个非法键（meta 键 targetId/op/append 结构另行处理）。
 * 无 UPDATABLE 登记的 kind（RedLine 等）不做键集约束，由各自专用规则拒绝。
 */
function findNonUpdatableKey(kind: string, payload: Record<string, unknown>): string | undefined {
  const allowedList = UPDATABLE[kind]
  if (!allowedList) return undefined
  const allow = new Set(allowedList)
  for (const k of Object.keys(payload)) {
    if (k === 'targetId' || k === 'op' || k === 'append') continue
    if (!allow.has(k)) return k
  }
  const ap = payload['append']
  if (ap !== null && typeof ap === 'object' && !Array.isArray(ap)) {
    for (const k of Object.keys(ap as Record<string, unknown>)) {
      if (!allow.has(k)) return `append.${k}`
    }
  }
  return undefined
}

/** 合并更新载荷到既有元素：标量覆盖、对象浅并（weights 按键并入）、数组整替；`append.<field>` 追加去重（接线）。 */
function mergeUpdateFields(el: Record<string, unknown>, payload: Record<string, unknown>, kind: string): void {
  const eff = normalizeUpdatePayload(kind, payload)
  const bad = findNonUpdatableKey(kind, eff)
  if (bad !== undefined) {
    throw new KnowledgeError(
      'UPDATE_FIELD_NOT_UPDATABLE',
      `update payload field not updatable: ${bad} (allowed: ${(UPDATABLE[kind] ?? []).join(', ')})`,
    )
  }
  const allowed = new Set(UPDATABLE[kind] ?? [])
  for (const [k, v] of Object.entries(eff)) {
    if (k === 'targetId' || k === 'op' || k === 'append') continue
    if (v === undefined) continue
    const cur = el[k]
    if (
      cur !== null && typeof cur === 'object' && !Array.isArray(cur) &&
      v !== null && typeof v === 'object' && !Array.isArray(v)
    ) {
      el[k] = { ...(cur as Record<string, unknown>), ...(v as Record<string, unknown>) }
    } else {
      el[k] = v
    }
  }
  const append = eff['append']
  if (append && typeof append === 'object' && !Array.isArray(append)) {
    for (const [k, v] of Object.entries(append as Record<string, unknown>)) {
      if (!allowed.has(k) || !Array.isArray(v)) continue
      const cur = Array.isArray(el[k]) ? (el[k] as unknown[]) : []
      const seen = new Set(cur.map((x) => JSON.stringify(x)))
      const add = (v as unknown[]).filter((x) => {
        const s = JSON.stringify(x)
        if (seen.has(s)) return false
        seen.add(s)
        return true
      })
      el[k] = [...cur, ...add]
    }
  }
}

/**
 * op='update' 物化：按 targetId 定位既有元素做增量合并（改权重/阈值/接线），
 * 不新增 ID（I6 口径：门禁只约束新增）；返回 targetId（溯源 I2）。
 */
function applyUpdateToPackage(pkg: OntologyPackage, c: DraftCandidate): string {
  const targetId = String(c.targetId ?? '').trim()
  if (targetId === '') throw new KnowledgeError('UPDATE_TARGET_NOT_FOUND', 'update 草案缺 targetId')
  if (c.targetKind === 'RedLine') {
    throw new KnowledgeError('BAD_TARGET_KIND', 'RedLine 只支持追加（create），不支持 update')
  }
  if (c.conclusionLike) {
    throw new KnowledgeError('CONCLUSION_BLOCKED', `结论性表述禁止进入业务元素（只能落 RedLine）${REDLINE_HOWTO}`)
  }
  const p = (c.payload ?? {}) as Record<string, unknown>

  if (c.targetKind === 'Attribute') {
    const dot = targetId.indexOf('.')
    const ownerId = dot > 0 ? targetId.slice(0, dot) : ''
    const attrName = dot > 0 ? targetId.slice(dot + 1) : ''
    const owner =
      pkg.objects.find((o) => o.id === ownerId) ?? pkg.relations.find((r) => r.id === ownerId)
    const attr = owner?.attributes?.find((a) => a.name === attrName)
    if (!owner || !attr) throw new KnowledgeError('UPDATE_TARGET_NOT_FOUND', `属性不存在: ${targetId}`)
    mergeUpdateFields(attr as unknown as Record<string, unknown>, p, 'Attribute')
    return targetId
  }

  const tables: Partial<Record<DraftTargetKind, Array<{ id: string; name?: string }>>> = {
    ObjectType: pkg.objects,
    RelationType: pkg.relations,
    Dictionary: pkg.dictionaries,
    BehaviorType: pkg.behaviors,
    ScoreRule: pkg.scoreRules,
    ExclusionRule: pkg.exclusionRules,
    SkillTemplate: pkg.skillTemplates,
    ScenarioCard: pkg.scenarios,
    FieldMap: pkg.fieldMaps,
    ApiSource: pkg.apiSources,
    SourceMap: pkg.sourceMaps,
  }
  const table = tables[c.targetKind]
  const el = table?.find((x) => x.id === targetId || (x.name !== undefined && x.name === targetId))
  if (!el) throw new KnowledgeError('UPDATE_TARGET_NOT_FOUND', `元素不存在: ${targetId}`)
  mergeUpdateFields(el as unknown as Record<string, unknown>, p, c.targetKind)
  return el.id
}

/**
 * 打分规则权重归一（P3「权重联动自动归一」）：显式改过权重的规则（fixedIds）保持原值，
 * 未动规则按比例吸收残差至合计 1.0；随后把规则权重同步进各技能模板（同权口径，
 * 消除手抄漂移）。批量一次调用——避免同批多条权重更新互相打架。
 */
export function renormalizeWeights(pkg: OntologyPackage, fixedIds: ReadonlySet<string>): void {
  const rules = pkg.scoreRules
  if (rules.length === 0) return
  const fixed = rules.filter((r) => fixedIds.has(r.id))
  const others = rules.filter((r) => !fixedIds.has(r.id))
  for (const r of fixed) r.weight = clamp01(r.weight)
  if (others.length === 0) {
    syncSkillWeights(pkg) // 全显式：数值交给 WEIGHT_SUM 校验，键集仍须同步
    return
  }
  const fixedSum = fixed.reduce((a, r) => a + r.weight, 0)
  const target = Math.max(0, 1 - fixedSum)
  const othersSum = others.reduce((a, r) => a + Math.max(0, r.weight), 0)
  if (othersSum <= 0) {
    const each = target / others.length
    for (const r of others) r.weight = each
  } else {
    for (const r of others) r.weight = (Math.max(0, r.weight) / othersSum) * target
  }
  const sum = rules.reduce((a, r) => a + r.weight, 0)
  const residual = 1 - sum
  if (residual !== 0) {
    const biggest = others.reduce((a, b) => (b.weight > a.weight ? b : a))
    biggest.weight += residual
  }
  syncSkillWeights(pkg)
}

/** 技能模板权重与规则同权（WEIGHT_SET_MISMATCH 口径：键集与数值全等）。 */
function syncSkillWeights(pkg: OntologyPackage): void {
  const map = Object.fromEntries(pkg.scoreRules.map((r) => [r.id, r.weight]))
  for (const s of pkg.skillTemplates) s.weights = { ...map }
}

/**
 * 把一条 approved 草案应用到内存模型（RedLine 红线特殊路由）；返回物化的元素 ID（溯源 I2）。
 * 可选 `out.wire`：SkillTemplate 接线结果（P3-3）——多场景且无 scenarioId 时 wired:false
 * 不猜目标，由 materialize 回执 notes 上墙，避免静默不接线。
 */
export function applyDraftToPackage(
  pkg: OntologyPackage,
  c: DraftCandidate,
  out?: { wire?: { wired: true; scenarioId: string } | { wired: false; reason: string } },
): string {
  const p = c.payload ?? {}
  const tag = tagOf(pkg)

  if (c.op === 'update') {
    return applyUpdateToPackage(pkg, c)
  }
  if (c.targetKind === 'RedLine') {
    // 结论性表述/禁语 → 只允许进场景 forbiddenPhrases（§5.3.2）
    const phrases: string[] = Array.isArray(p['phrases'])
      ? (p['phrases'] as string[]).map(String)
      : [String(p['phrase'] ?? c.name)]
    // 文档/错误文案承诺 targetId=场景ID；payload.scenarioId 同为显式定位（与技能接线同源）。
    // 多场景无显式定位不再静默落 scenarios[0]——曾导致三组禁语全挂首场景。
    const explicit =
      (typeof p['scenarioId'] === 'string' && p['scenarioId'].trim()) ||
      (typeof c.targetId === 'string' && c.targetId.trim()) ||
      ''
    let scenario = explicit ? pkg.scenarios.find((s) => s.id === explicit) : undefined
    if (explicit && !scenario) {
      throw new KnowledgeError('REDLINE_NEEDS_SCENARIO', `红线目标场景不存在: ${explicit}`)
    }
    if (!scenario) {
      if (pkg.scenarios.length === 1) scenario = pkg.scenarios[0]
      else if (pkg.scenarios.length === 0) {
        throw new KnowledgeError('REDLINE_NEEDS_SCENARIO', '红线物化需要已有场景卡（或 targetId/payload.scenarioId）')
      } else {
        throw new KnowledgeError(
          'REDLINE_NEEDS_SCENARIO',
          '多场景包红线须显式 targetId=场景ID 或 payload.scenarioId（不猜目标场景）',
        )
      }
    }
    for (const phrase of phrases) {
      if (phrase && !scenario.outputContract.forbiddenPhrases.includes(phrase)) {
        scenario.outputContract.forbiddenPhrases.push(phrase)
      }
    }
    return scenario.id
  }

  if (c.conclusionLike) {
    throw new KnowledgeError(
      'CONCLUSION_BLOCKED',
      `结论性表述禁止物化为业务元素（只能落 RedLine）${REDLINE_HOWTO}`,
    )
  }

  switch (c.targetKind) {
    case 'ObjectType': {
      const id = pickId(p, 'OBJ', tag, pkg)
      pkg.objects.push({
        id,
        name: String(p['name'] ?? c.name),
        idRule: typeof p['idRule'] === 'string' ? p['idRule'] : undefined,
        attributes: Array.isArray(p['attributes']) ? (p['attributes'] as unknown as OntologyPackage['objects'][number]['attributes']) : [],
        lifecycle: Array.isArray(p['lifecycle']) ? (p['lifecycle'] as string[]) : undefined,
      })
      return id
    }
    case 'RelationType': {
      const id = pickId(p, 'REL', tag, pkg)
      pkg.relations.push({
        id,
        name: String(p['name'] ?? c.name),
        from: String(p['from'] ?? ''),
        to: String(p['to'] ?? ''),
        attributes: Array.isArray(p['attributes']) ? (p['attributes'] as unknown as OntologyPackage['relations'][number]['attributes']) : [],
      })
      return id
    }
    case 'Attribute': {
      const ownerName = typeof p['ownerName'] === 'string' ? p['ownerName'] : undefined
      const ownerId = typeof p['ownerId'] === 'string' ? p['ownerId'] : undefined
      const owner =
        pkg.objects.find((o) => o.id === ownerId || o.name === ownerName) ??
        pkg.relations.find((r) => r.id === ownerId || r.name === ownerName)
      if (!owner) throw new KnowledgeError('ATTR_OWNER_NOT_FOUND', `属性 owner 不存在: ${ownerId ?? ownerName ?? '(空)'}`)
      owner.attributes = owner.attributes ?? []
      const attrName = String(p['name'] ?? c.name)
      if (owner.attributes.some((a) => a.name === attrName)) return `${owner.id}.${attrName}`
      owner.attributes.push({
        name: attrName,
        type: (p['type'] as 'string') ?? 'string',
        enumValuesRef: typeof p['enumValuesRef'] === 'string' ? p['enumValuesRef'] : undefined,
        refObject: typeof p['refObject'] === 'string' ? p['refObject'] : undefined,
      })
      return `${owner.id}.${attrName}`
    }
    case 'Dictionary': {
      const id = pickDictId(p, pkg)
      pkg.dictionaries.push({
        id,
        name: String(p['name'] ?? c.name),
        values: Array.isArray(p['values']) ? (p['values'] as string[]).map(String) : [],
      })
      return id
    }
    case 'BehaviorType': {
      const id = pickId(p, 'BHV', tag, pkg)
      pkg.behaviors.push({
        id,
        name: String(p['name'] ?? c.name),
        anchor: String(p['anchor'] ?? ''),
        relations: Array.isArray(p['relations']) ? (p['relations'] as string[]) : undefined,
        states: Array.isArray(p['states']) ? (p['states'] as string[]) : undefined,
        trigger: typeof p['trigger'] === 'string' ? p['trigger'] : undefined,
      })
      return id
    }
    case 'ScoreRule': {
      const id = pickId(p, 'RULE', tag, pkg)
      pkg.scoreRules.push({
        id,
        name: String(p['name'] ?? c.name),
        description: typeof p['description'] === 'string' ? p['description'] : undefined,
        weight: Number.isFinite(p['weight'] as number) ? (p['weight'] as number) : 0,
        expression: String(p['expression'] ?? '1'),
        threshold: Number.isFinite(p['threshold'] as number) ? (p['threshold'] as number) : undefined,
        evidenceTemplate: typeof p['evidenceTemplate'] === 'string' ? p['evidenceTemplate'] : undefined,
        ...featureSourcesOf(p),
      })
      return id
    }
    case 'ExclusionRule': {
      const id = pickId(p, 'RULE', tag, pkg)
      pkg.exclusionRules.push({
        id,
        name: String(p['name'] ?? c.name),
        action: p['action'] === 'downweight' ? 'downweight' : 'drop',
        factor: Number.isFinite(p['factor'] as number) ? (p['factor'] as number) : undefined,
        condition: String(p['condition'] ?? "tag == 'unknown'"),
        ...featureSourcesOf(p),
      })
      return id
    }
    case 'SkillTemplate': {
      const id = pickId(p, 'SKL', tag, pkg)
      // 先解析接线目标再 push，避免 throw 后留下半成品模板
      const wire = resolveSkillWireTarget(pkg, p)
      pkg.skillTemplates.push({
        id,
        name: String(p['name'] ?? c.name),
        weights: (p['weights'] as Record<string, number>) ?? {},
        steps: Array.isArray(p['steps']) ? (p['steps'] as string[]) : undefined,
        outputTemplate: typeof p['outputTemplate'] === 'string' ? p['outputTemplate'] : undefined,
      })
      if (wire) {
        appendSkillRef(wire, id)
        if (out) out.wire = { wired: true, scenarioId: wire.id }
      } else if (out) {
        out.wire = {
          wired: false,
          reason: `SkillTemplate ${id} 未接线 pipeline.skillRefs：多场景且草案未提供 scenarioId（不猜目标场景）`,
        }
      }
      return id
    }
    case 'ScenarioCard': {
      const id = pickId(p, 'SCN', tag, pkg)
      pkg.scenarios.push({
        id,
        name: String(p['name'] ?? c.name),
        goal: String(p['goal'] ?? ''),
        boundary: String(p['boundary'] ?? ''),
        inputs: Array.isArray(p['inputs']) ? (p['inputs'] as unknown as OntologyPackage['scenarios'][number]['inputs']) : [],
        outputs: { fields: Array.isArray((p['outputs'] as { fields?: string[] })?.fields) ? (p['outputs'] as { fields: string[] }).fields : [] },
        pipeline: Array.isArray(p['pipeline'])
          ? (p['pipeline'] as unknown as OntologyPackage['scenarios'][number]['pipeline'])
          : [
              { stepId: 's1', stepType: 'DATA_INGEST' },
              { stepId: 's2', stepType: 'BEHAVIOR_CALL' },
              { stepId: 's3', stepType: 'RULE_EVALUATE', order: 'before-scoring' },
              { stepId: 's4', stepType: 'RULE_EVALUATE' },
              { stepId: 's5', stepType: 'AUDIT_CHECK' },
              { stepId: 's6', stepType: 'HUMAN_REVIEW' },
            ],
        // v1.1 引用位：缺省 = 全部（不落键）；显式数组 = 限定范围
        ...(Array.isArray(p['behaviorRefs'])
          ? { behaviorRefs: (p['behaviorRefs'] as string[]).map(String) }
          : {}),
        ...(Array.isArray(p['exclusionRefs'])
          ? { exclusionRefs: (p['exclusionRefs'] as string[]).map(String) }
          : {}),
        ...(Array.isArray(p['scoreRefs']) && (p['scoreRefs'] as unknown[]).length > 0
          ? { scoreRefs: (p['scoreRefs'] as string[]).map(String) }
          : {}),
        // scenario-prep：create 分支必须落 prep（评审缺陷1——曾只在 UPDATABLE 白名单、未写入）
        ...(normalizeScenarioPrep(p['prep']) !== undefined
          ? { prep: normalizeScenarioPrep(p['prep'])! }
          : {}),
        // 结论性表述绝不能出现在 mustInclude / forbidden 清洗后的契约里。
        // mustInclude：顶层或 outputContract 内均可（技能文案承诺双路径；update 已有归一，create 曾只读顶层）。
        outputContract: {
          mustInclude: (() => {
            const clean = (raw: unknown): string[] | null =>
              Array.isArray(raw)
                ? (raw as unknown[]).filter(
                    (m) => !isConclusionLike({ name: String(m), payload: {}, rationale: '' }),
                  ).map(String)
                : null
            const fromTop = clean(p['mustInclude'])
            if (fromTop) return fromTop
            const oc = p['outputContract']
            const fromOc =
              oc !== null && typeof oc === 'object' && !Array.isArray(oc)
                ? clean((oc as Record<string, unknown>)['mustInclude'])
                : null
            return fromOc ?? ['candidateList', 'riskScore', 'evidenceChains', 'pendingChecks']
          })(),
          forbiddenPhrases: Array.isArray((p['outputContract'] as { forbiddenPhrases?: string[] })?.forbiddenPhrases)
            ? (p['outputContract'] as { forbiddenPhrases: string[] }).forbiddenPhrases
            : [],
        },
        reviewGate: {
          required: true,
          threshold: Number.isFinite((p['reviewGate'] as { threshold?: number })?.threshold)
            ? (p['reviewGate'] as { threshold: number }).threshold
            : 0.75,
          // P-1：显式 true 才落键（缺省 = 现状，向后兼容）
          ...((p['reviewGate'] as { includeExcluded?: unknown })?.includeExcluded === true
            ? { includeExcluded: true as const }
            : {}),
        },
        auditChecks: Array.isArray(p['auditChecks']) ? (p['auditChecks'] as string[]) : ['O1_CLOSED', 'O2_CLOSED', 'O3_CLOSED'],
      })
      return id
    }
    case 'FieldMap': {
      const id = pickId(p, 'FM', tag, pkg)
      pkg.fieldMaps.push({
        id,
        source: String(p['source'] ?? ''),
        target: String(p['target'] ?? ''),
      })
      return id
    }
    case 'ApiSource': {
      const id = pickId(p, 'SRC', tag, pkg)
      pkg.apiSources.push({
        id,
        name: String(p['name'] ?? c.name),
        sourceType: (p['sourceType'] as SourceType) ?? 'SCHEMA_API',
        endpoint: typeof p['endpoint'] === 'string' ? p['endpoint'] : undefined,
      })
      return id
    }
    case 'SourceMap': {
      const id = pickId(p, 'SM', tag, pkg)
      // kind 形态（object/relation/candidate/behavior…）按 payload 原样落，错型由 validate SM_* 拦
      const { id: _drop, ...rest } = p as Record<string, unknown>
      if (pkg.sourceMaps === undefined) pkg.sourceMaps = []
      pkg.sourceMaps.push({ ...(rest as object), id } as (typeof pkg.sourceMaps)[number])
      return id
    }
    default:
      throw new KnowledgeError('BAD_TARGET_KIND', `unknown targetKind ${String(c.targetKind)}`)
  }
}

function idTaken(pkg: OntologyPackage, id: string): boolean {
  return (
    pkg.objects.some((x) => x.id === id) ||
    pkg.relations.some((x) => x.id === id) ||
    pkg.dictionaries.some((x) => x.id === id) ||
    pkg.behaviors.some((x) => x.id === id) ||
    // 评审 P2-6：O6 行为 ID 同属包内 ID 全集（显式 payload.id 撞 O6 → 草案期即拒，不留到 validate DUP_ID）
    (pkg.o6Behaviors ?? []).some((x) => x.id === id) ||
    pkg.scoreRules.some((x) => x.id === id) ||
    pkg.exclusionRules.some((x) => x.id === id) ||
    pkg.skillTemplates.some((x) => x.id === id) ||
    pkg.scenarios.some((x) => x.id === id) ||
    pkg.fieldMaps.some((x) => x.id === id) ||
    pkg.apiSources.some((x) => x.id === id) ||
    (pkg.sourceMaps ?? []).some((x) => x.id === id)
  )
}

/**
 * E1-3 SkillTemplate 物化接线：把新 SKL id append 到目标场景 pipeline.skillRefs。
 * 目标场景 = payload.scenarioId；缺省且包内仅一场景时用之；多场景无 scenarioId 则不接线
 * （不猜，避免错挂）。显式 scenarioId 不存在 → fail-loud（WIRE_SCENARIO_NOT_FOUND）。
 */
function resolveSkillWireTarget(
  pkg: OntologyPackage,
  p: Record<string, unknown>,
): OntologyPackage['scenarios'][number] | null {
  const explicit = typeof p['scenarioId'] === 'string' ? p['scenarioId'].trim() : ''
  if (explicit) {
    const sc = pkg.scenarios.find((s) => s.id === explicit)
    if (!sc) throw new KnowledgeError('WIRE_SCENARIO_NOT_FOUND', `skillRefs 接线场景不存在: ${explicit}`)
    return sc
  }
  if (pkg.scenarios.length === 1) return pkg.scenarios[0]
  return null
}

/** 优先挂已有 SKILL_RUN 步，其次已有 skillRefs 的步，否则在 HUMAN_REVIEW 前插一步 SKILL_RUN。 */
function appendSkillRef(scenario: OntologyPackage['scenarios'][number], skillId: string): void {
  if (scenario.pipeline.some((step) => (step.skillRefs ?? []).includes(skillId))) return
  let step = scenario.pipeline.find((s) => s.stepType === 'SKILL_RUN')
  if (!step) step = scenario.pipeline.find((s) => (s.skillRefs?.length ?? 0) > 0)
  if (!step) {
    const humanIdx = scenario.pipeline.findIndex((s) => s.stepType === 'HUMAN_REVIEW')
    const insertAt = humanIdx >= 0 ? humanIdx : scenario.pipeline.length
    const used = new Set(scenario.pipeline.map((s) => s.stepId))
    let n = 1
    while (used.has(`s${n}`)) n += 1
    step = { stepId: `s${n}`, stepType: 'SKILL_RUN' }
    scenario.pipeline.splice(insertAt, 0, step)
  }
  step.skillRefs = [...(step.skillRefs ?? []), skillId]
}

function pickId(p: Record<string, unknown>, prefix: string, tag: string, pkg: OntologyPackage): string {
  const raw = p['id']
  if (typeof raw === 'string' && isValidId(raw)) {
    // 显式 payload.id 与包内已有 ID（含同批次先前插入）冲突 → 拒绝，避免造出重复 ID
    if (idTaken(pkg, raw)) {
      throw new KnowledgeError('DUP_ID', `payload.id ${raw} 与包内已有 ID 重复`)
    }
    return raw
  }
  return nextId(pkg, prefix, tag)
}

/** 字典 ID slug：ASCII 名直接 slug；CJK 等非 ASCII 名用短哈希保熵（避免全塌缩成 gen）。 */
function dictSlug(name: string): string {
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  if (ascii) return ascii
  if (!name) return 'gen'
  let h = 5381
  for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0
  return `g${h.toString(16)}`
}

function pickDictId(p: Record<string, unknown>, pkg: OntologyPackage): string {
  const raw = p['id']
  // 显式 payload.id 撞车 → 拒绝（与 pickId 同语义）
  if (typeof raw === 'string' && raw.startsWith('dict-')) {
    if (idTaken(pkg, raw)) {
      throw new KnowledgeError('DUP_ID', `payload.id ${raw} 与包内已有 ID 重复`)
    }
    return raw
  }
  // 自动生成路径撞车 → 加盐取空闲 ID，不硬拒（同批多本同名/同 slug 字典可共存）
  const base = `dict-${dictSlug(String(p['name'] ?? ''))}`
  if (!idTaken(pkg, base)) return base
  for (let n = 2; ; n++) {
    const cand = `${base}-${n}`
    if (!idTaken(pkg, cand)) return cand
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 试跑沙箱（zero-concept-loop P2）：草案 → 内存规则配置（不落包、不绕签发）
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * 草案试算配置（P2 可逆试错环核心）：结构化克隆包 → 逐条应用草案（applyDraftToPackage
 * 既有纯内存应用）→ 场景收窄后的规则引擎配置。**零 IO**——不写 package.yaml/派生、
 * 不 renormalize（权重归一是采纳动作）、ISSUED/批准闸只在 materialize 路径。
 *
 * create 草案新增的规则不受 scoreRefs/exclusionRefs 圈定收窄（显式试算意图：试的就是新规则
 * 对本场景的影响）；既有规则仍守场景收窄。注意：采纳（materialize）不会自动把新规则接入
 * 场景范围——场景声明了规则范围时，采纳后须另以 op=update 接入 scoreRefs/exclusionRefs 才在
 * 正式运行生效（调用方应向用户明示这一差别）。
 *
 * 调用方把返回配置经 `runScenario(..., { ruleConfig })` 注入试算运行。
 */
export interface TrialRunPlan {
  /** 试算规则面配置（runScenario 的 ruleConfig 注入位）。 */
  ruleConfig: RuleEngineConfig
  /** 不参与试算的草案（对象/红线/字典等非规则类——采纳后生效）。 */
  ignoredDraftIds: string[]
  /** 试算差别提示（评审 gap-1/2/3：非规则空转、update 越界、试算≠采纳的显式上墙材料）。 */
  warnings: string[]
}

export function trialRuleConfigFromDrafts(
  pkg: OntologyPackage,
  scenarioId: string,
  draftItems: readonly DraftItem[],
): TrialRunPlan {
  const scenario = pkg.scenarios.find((s) => s.id === scenarioId)
  if (scenario === undefined) {
    throw new KnowledgeError('NOT_FOUND', `场景不存在: ${scenarioId}`)
  }
  const cloned: OntologyPackage = structuredClone(pkg)
  const beforeScoring = new Set(cloned.scoreRules.map((r) => r.id))
  const beforeExclusion = new Set(cloned.exclusionRules.map((r) => r.id))
  const ignoredDraftIds: string[] = []
  const warnings: string[] = []
  let createRuleCount = 0
  let redlineIgnored = 0
  for (const item of draftItems) {
    // 只有规则类草案参与试算（ScoreRule/ExclusionRule）——其余（对象/红线/字典/场景…）
    // 不进规则面，显式忽略并上墙（评审 gap-1：不得静默空转）
    if (item.targetKind !== 'ScoreRule' && item.targetKind !== 'ExclusionRule') {
      ignoredDraftIds.push(item.name)
      if (item.targetKind === 'RedLine') redlineIgnored += 1
      continue
    }
    if (item.op === 'create') createRuleCount += 1
    // applyDraftToPackage 只读 op/targetKind/payload/name/layer（不查 status/id）——
    // 试算可对未采纳草案生效（这正是「先试后采纳」的可逆性所在）
    applyDraftToPackage(cloned, item as DraftCandidate)
  }
  if (ignoredDraftIds.length > 0) {
    warnings.push(
      `${ignoredDraftIds.length} 条非规则草案不参与试算（${redlineIgnored > 0 ? '含红线——禁语清单随采纳生效；' : ''}对象/属性/红线等采纳后生效）: ${ignoredDraftIds.join('、')}`,
    )
  }
  const config = ruleEngineConfigOf(cloned, scenario)
  // create 草案新增规则显式入试算配置（不受场景收窄；见 docstring 的采纳差别说明）
  for (const r of cloned.scoreRules) {
    if (!beforeScoring.has(r.id) && !config.scoring.some((s) => s.id === r.id)) {
      config.scoring.push({
        id: r.id,
        name: r.name,
        weight: r.weight,
        expression: r.expression,
        threshold: r.threshold ?? null,
        evidenceTemplate: r.evidenceTemplate ?? null,
      })
    }
  }
  for (const r of cloned.exclusionRules) {
    if (!beforeExclusion.has(r.id) && !config.exclusion.some((s) => s.id === r.id)) {
      config.exclusion.push({
        id: r.id,
        name: r.name,
        action: r.action,
        factor: r.factor ?? null,
        condition: r.condition,
      })
    }
  }
  // update 草案目标不在场景规则收窄内 → 试算不生效（评审 gap-2：显式上墙，不静默）
  for (const item of draftItems) {
    if (item.op !== 'update' || (item.targetKind !== 'ScoreRule' && item.targetKind !== 'ExclusionRule')) continue
    const inConfig = config.scoring.some((s) => s.id === item.targetId)
      || config.exclusion.some((s) => s.id === item.targetId)
    if (!inConfig) {
      warnings.push(`update 草案「${item.name}」目标 ${item.targetId} 不在本场景规则范围（scoreRefs/exclusionRefs 收窄）——试算不生效`)
    }
  }
  // 试算≠采纳差别（评审 gap-3）：原始权重未归一 + create 需接线场景范围
  if (createRuleCount > 0) {
    warnings.push('create 草案按原始权重试算（未归一）；采纳时权重归一，且场景声明规则范围时须把新规则接入 scoreRefs/exclusionRefs 才在正式运行生效')
  }
  return { ruleConfig: config, ignoredDraftIds, warnings }
}