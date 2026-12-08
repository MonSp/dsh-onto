/**
 * 归一口径（吸收清单 P1-5 虚拟对象层，crewpal 最小语义规范同判）：
 * - 实体解析：业务键 → canonical id，合并/拆分，匹配置信度低于阈值进**人工确认队列**
 *   （不静默合并）——现状 idRule 只有 ID 格式规则、id 冲突"首条保留"，归一规则本模块补齐；
 * - 三时间口径：发生（occurredAt）/采集（collectedAt）/入库（ingestedAt）显式分列，
 *   未知留缺省不冒充；
 * - 地点口径：未知地点**显式标记**（unknown=true），不静默缺省。
 * 纯函数零 IO；确认队列由调用方（接入层/工作台）落人审面。
 * @module @dsh-onto/core/normalize
 */

/* ═══════════════════════════════════════════════════════════════════════════
 * 三时间与地点口径
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * 三时间口径（P1-5）：发生/采集/入库三分列——同一时间字段混用三义是时序误读的根源。
 * 未知/不可解析 → 该列留缺省（undefined），不以他列冒充。
 */
export interface TemporalAnchors {
  /** 发生时间（业务事实发生时刻；ISO 串）。 */
  occurredAt?: string
  /** 采集时间（数据被采集/抽样的时刻）。 */
  collectedAt?: string
  /** 入库时间（进入本系统的时刻）。 */
  ingestedAt?: string
}

/** 时间值归一：ISO 串或 epoch（>1e12 视为毫秒）→ ISO 串；不可解析 → undefined。 */
function toIso(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString()
  }
  return undefined
}

/**
 * 三时间归一（P1-5）：三列独立解析、互不冒充——发生≠采集≠入库，
 * 缺哪列哪列留缺省（调用方可见"未知"，不得回填他列）。
 */
export function normalizeTemporal(input: {
  occurred?: unknown
  collected?: unknown
  ingested?: unknown
}): TemporalAnchors {
  const out: TemporalAnchors = {}
  const occurredAt = toIso(input.occurred)
  const collectedAt = toIso(input.collected)
  const ingestedAt = toIso(input.ingested)
  if (occurredAt !== undefined) out.occurredAt = occurredAt
  if (collectedAt !== undefined) out.collectedAt = collectedAt
  if (ingestedAt !== undefined) out.ingestedAt = ingestedAt
  return out
}

/**
 * 地点口径（P1-5）：未知地点显式标记——`unknown: true` 与"无地点"语义不同
 * （未知≠不存在，混用即事实误读；Auto Ontology 两态防混淆同判）。
 */
export interface PlaceRef {
  /** 地点值（归一后）；unknown=true 时缺省。 */
  value?: string
  /** true = 显式未知（有地点概念但值不可知/不可解析）；false = 有值。 */
  unknown: boolean
}

/** 地点归一：空/不可解析 → { unknown: true }（显式未知，不静默缺省）。 */
export function normalizePlace(raw: unknown): PlaceRef {
  if (typeof raw === 'string' && raw.trim() !== '') {
    return { value: raw.trim(), unknown: false }
  }
  return { unknown: true }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 实体解析（业务键 → canonical id）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 业务键归一模式：exact=原样；casefold=trim+折叠空白+小写；alnum=再去非字母数字。 */
export type BusinessKeyMode = 'exact' | 'casefold' | 'alnum'

/** 归一业务键（确定性；空键归一为空串——由调用方拒收或落队列）。 */
export function normalizeBusinessKey(value: unknown, mode: BusinessKeyMode = 'casefold'): string {
  if (value === undefined || value === null) return ''
  let s = String(value)
  if (mode === 'exact') return s
  s = s.trim().replace(/\s+/g, ' ').toLowerCase()
  if (mode === 'alnum') s = s.replace(/[^a-z0-9一-鿿]/g, '')
  return s
}

export interface EntityResolutionRule {
  /** 业务键字段（按序读实例 attrs；全键归一后相等 → 同一实体）。 */
  keys: readonly string[]
  /** 归一模式（缺省 casefold）。 */
  mode?: BusinessKeyMode
  /** 置信阈值（缺省 0.9）：低于阈值 → 人工确认队列，不静默合并。 */
  threshold?: number
}

export interface EntityInput {
  /** 源实例 id（原样保留溯源）。 */
  id: string
  /** 实例类型（跨类型同键 = 歧义 → 拆分进队列，不跨型合并）。 */
  type: string
  attrs: Record<string, unknown>
}

/** 合并组：canonical id + 归并的源实例 + 置信度 + 冲突留痕。 */
export interface ResolvedEntity {
  canonicalId: string
  type: string
  sourceIds: string[]
  attrs: Record<string, unknown>
  /** 置信度：同键精确归一 = 1；歧义/冲突降级（见 conflicts）。 */
  confidence: number
  /** 属性冲突留痕（first-wins 合并；冲突不静默）。 */
  conflicts: Array<{ key: string; kept: unknown; dropped: unknown }>
}

/** 人工确认队列条目（匹配置信度低于阈值/跨型歧义——不静默合并，等人审裁决）。 */
export interface EntityReviewItem {
  reason: 'below-threshold' | 'cross-type'
  canonicalId: string
  sourceIds: string[]
  detail: string
  confidence: number
}

export interface EntityResolutionResult {
  resolved: ResolvedEntity[]
  reviewQueue: EntityReviewItem[]
}

/**
 * 实体解析（P1-5）：业务键 → canonical id，同键合并（first-wins 留痕）、跨型拆分、
 * 低于阈值进人工确认队列——**匹配置信度低于阈值不静默合并**（crewpal 同判）。
 *
 * - 同类型 + 同归一键 → 合并为一个 canonical 实体（confidence=1；属性冲突 first-wins + 留痕）；
 * - 不同类型 + 同归一键 → **拆分**（不跨型合并），两侧进 reviewQueue（reason=cross-type）；
 * - 键缺失/空归一 → 该实例单独成组但进 reviewQueue（reason=below-threshold，confidence=0）。
 */
export function resolveEntities(
  instances: readonly EntityInput[],
  rule: EntityResolutionRule,
): EntityResolutionResult {
  const mode = rule.mode ?? 'casefold'
  const threshold = rule.threshold ?? 0.9
  // 归一键 → 按类型分组（跨型同键保留两组 → 拆分不合并）。
  // 组键防碰撞：键组合逐段转义（`\`/`|`）后 join——键值含分隔符不并组；有键/无键走
  // 不相交命名空间（k:/n: 前缀）——业务键值域内的哨兵形态不再能冒充无键组（不静默错并）。
  const esc = (p: string): string => p.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')
  const byKey = new Map<string, { key: string; hasKey: boolean; byType: Map<string, EntityInput[]> }>()
  for (const inst of instances) {
    const keyParts = rule.keys.map((k) => normalizeBusinessKey(inst.attrs[k], mode))
    const hasKey = rule.keys.length > 0 && keyParts.every((p) => p !== '')
    const key = keyParts.map(esc).join('|')
    const groupKey = hasKey ? `k:${key}` : `n:${inst.id}`
    let g = byKey.get(groupKey)
    if (g === undefined) {
      g = { key, hasKey, byType: new Map() }
      byKey.set(groupKey, g)
    }
    const list = g.byType.get(inst.type) ?? []
    list.push(inst)
    g.byType.set(inst.type, list)
  }

  const resolved: ResolvedEntity[] = []
  const reviewQueue: EntityReviewItem[] = []
  for (const { key, hasKey, byType } of byKey.values()) {
    const types = [...byType.keys()]
    for (const type of types) {
      const group = byType.get(type) as EntityInput[]
      const first = group[0]
      // 合并（first-wins，冲突留痕——id 冲突不再静默"首条保留"）
      // 业务键字段不记冲突：归一后已相等（原串差异不是事实冲突）。
      const keySet = new Set(rule.keys)
      const attrs: Record<string, unknown> = { ...first.attrs }
      const conflicts: ResolvedEntity['conflicts'] = []
      for (const inst of group.slice(1)) {
        for (const [k, v] of Object.entries(inst.attrs)) {
          if (attrs[k] === undefined) attrs[k] = v
          else if (!keySet.has(k) && JSON.stringify(attrs[k]) !== JSON.stringify(v)) {
            conflicts.push({ key: k, kept: attrs[k], dropped: v })
          }
        }
      }
      const confidence = !hasKey ? 0 : types.length > 1 ? 0.5 : 1
      const canonicalId = hasKey ? `${type}:${key}` : first.id
      resolved.push({ canonicalId, type, sourceIds: group.map((i) => i.id), attrs, confidence, conflicts })
      if (confidence < threshold) {
        reviewQueue.push({
          reason: hasKey && types.length > 1 ? 'cross-type' : 'below-threshold',
          canonicalId,
          sourceIds: group.map((i) => i.id),
          detail: !hasKey
            ? `业务键（${rule.keys.join('/')}）缺失或空——归一不可信，进人工确认`
            : `跨类型同业务键（${types.join('/')}）——拆分待人工裁决归属`,
          confidence,
        })
      }
    }
  }
  // 确定性输出：canonicalId 升序
  resolved.sort((a, b) => (a.canonicalId < b.canonicalId ? -1 : a.canonicalId > b.canonicalId ? 1 : 0))
  reviewQueue.sort((a, b) => (a.canonicalId < b.canonicalId ? -1 : a.canonicalId > b.canonicalId ? 1 : 0))
  return { resolved, reviewQueue }
}
