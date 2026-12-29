/**
 * T1 机器辅助构建入口（explore）：数据探查 → 源映射建议 → 属性覆盖 → 草案（同一草案闸）。
 *
 * - `probeRows`：样本行字段/类型/非空/样例表（CLI `source probe` 与 backend `ontoSource.probe`
 *   单点实现，输出形状/字段逐字不变）。
 * - `suggestSourceMaps`：从样本集合名 ↔ 对象类型名（singular/normKey）机械建议 object 源映射
 *   （idTemplate 由 `pickIdField` 启发、timeField 由 `TIME_FIELD_RE` 启发；map 无 id，物化时由
 *   `pickId` 分配）；relation / candidate / behavior 映射不自动建议（gaps 如实写明）。
 *   已有对象级源映射（kind === undefined || kind === 'object'）覆盖的集合不再重复建议
 *   （alreadyMappedCollections）；空样本集合（无样本行或行内无字段）不出建议
 *   （emptyCollections，杜绝 `idTemplate:'<>'` 假建议）。`opts.includeMapped=true` 仅供旧
 *   `source map init` 整文件重写生成器恢复返工前口径（忽略既有对象映射跳过）。
 * - `exploreSourceRows`：在 `structuredClone(pkg)` 上合并建议 sourceMaps 后跑
 *   `previewSourceMaps`（不落盘）；逐 objectType 输出属性覆盖 coverage 与 requiredMissing；
 *   gaps 披露既有映射覆盖的集合、空样本集合与未匹配项。纯函数对 0 行样本仍返回空报告（不抛错；
 *   CLI / agent 工具 / wire 入口各自做 0 行准入闸 `INVALID_ARGS` 清晰报错）。
 * - `draftsFromExploration`：每条有效建议（rows > 0 且 idField/idTemplate 非空）→ 一条 `DraftItem`
 *   （targetKind=SourceMap，confidence=0.6 → forcedReview；只入 pending，永不经此直写包；
 *   物化仍须 reviewCandidate(approve)+materialize）；对空样本/空 id 建议防御性跳过。
 * 纯函数零 IO。
 * @module @dsh-onto/core/explore
 */
import { previewSourceMaps, type SourceRows, type SourceMapPreviewResult } from './sourcemap.js'
import type { DraftItem, O1ObjectSourceMap, O1SourceMap, OntologyPackage, JsonValue } from './types.js'

export const EXPLORATION_SHAPE_VERSION = 1 as const

const TIME_FIELD_RE = /(?:At|Time|Date|Ts|Timestamp|On|Updated)$/i

function normKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function singular(s: string): string {
  return normKey(s).replace(/s$/, '')
}

/** ID 字段启发：`<singular(collection)>id` → 强候选 `*Id`/`*_id`/`*-id`/`id` → 弱候选 `^[a-z]+id$` → 首字段。 */
function pickIdField(collection: string, fields: string[]): string {
  const want = `${singular(collection)}id`
  const hit = fields.find((f) => normKey(f) === want)
  if (hit !== undefined) return hit
  const strong = fields.filter((f) => /(_id|-id|Id)$/.test(f) || f === 'id')
  const weak = fields.filter((f) => /^[a-z]+id$/.test(f))
  return (strong[0] ?? weak[0] ?? fields[0]) ?? ''
}

/* ═══════════════════════════════════════════════════════════════════════════
 * probe（样本画像，单点）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ProbeFieldReport {
  types: string[]
  nonNull: number
  samples: JsonValue[]
}

export interface ProbeCollectionReport {
  rows: number
  fields: Record<string, ProbeFieldReport>
}

/** 探针报告：collection → { rows, fields: name → { types, nonNull, samples(≤3) } }。 */
export type SourceProbeReport = Record<string, ProbeCollectionReport>

/** 样本行字段/类型/非空/样例（≤3 去重保序，确定性；null/undefined 不计非空/类型/样例）。 */
export function probeRows(rows: SourceRows): SourceProbeReport {
  const out: SourceProbeReport = {}
  for (const [c, rs] of Object.entries(rows)) {
    const fields: Record<string, ProbeFieldReport> = {}
    for (const r of rs) {
      for (const [k, v] of Object.entries(r)) {
        const f = (fields[k] ??= { types: [], nonNull: 0, samples: [] })
        if (v !== null && v !== undefined) {
          f.nonNull += 1
          const t = Array.isArray(v) ? 'array' : typeof v
          if (!f.types.includes(t)) f.types.push(t)
          if (f.samples.length < 3 && !f.samples.includes(v as JsonValue)) f.samples.push(v as JsonValue)
        }
      }
    }
    out[c] = { rows: rs.length, fields }
  }
  return out
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 源映射建议（collection ↔ objectType 名匹配）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 建议的 object 源映射（无 id；物化时由 KnowledgeStore pickId 分配）。 */
export interface SourceMapSuggestionMap {
  collection: string
  objectType: string
  idTemplate: string
  timeField?: string
}

export interface SourceMapSuggestion {
  collection: string
  /** 样本行数。 */
  rows: number
  objectType: string
  map: SourceMapSuggestionMap
  idField: string
  basis: string[]
  confidence: 0.6
}

export interface SourceMapSuggestionResult {
  suggestions: SourceMapSuggestion[]
  /** 已被既有对象级源映射覆盖的集合（按样本集合出现顺序；不重复建议）。 */
  alreadyMappedCollections: string[]
  /** 空样本集合（无样本行或行内无字段，无法推断字段/ID；不出建议）。 */
  emptyCollections: string[]
  unmatchedCollections: string[]
  unmatchedObjectTypes: string[]
}

function matchObjectType(pkg: OntologyPackage, collection: string): OntologyPackage['objects'][number] | undefined {
  return pkg.objects.find((o) => {
    const tail = o.id.split('-').pop() ?? o.id
    return singular(tail) === singular(collection) || normKey(o.id) === normKey(collection)
  })
}

function isObjectSourceMap(m: O1SourceMap): m is O1ObjectSourceMap {
  return m.kind === undefined || m.kind === 'object'
}

/**
 * 机械建议 object 源映射（与 `source map init` 同口径）：
 * 集合↔objectType 名匹配（singular 尾段 / normKey）、pickIdField、TIME_FIELD_RE；
 * 字段集合取样本行并集（首见顺序去重），并集为空（无行或行内无字段）归入 emptyCollections 不出建议；
 * 既有对象级源映射覆盖的集合默认不重复建议（alreadyMappedCollections，其 objectType 不算未匹配）；
 * `opts.includeMapped=true` 仅 `source map init` 使用：忽略既有对象映射跳过语义（整文件重写恢复旧输出）；
 * 未匹配集合 / 未匹配对象类型单列（无 objects 不炸）。
 */
export function suggestSourceMaps(
  pkg: OntologyPackage,
  rows: SourceRows,
  opts?: { includeMapped?: boolean },
): SourceMapSuggestionResult {
  const includeMapped = opts?.includeMapped === true
  const suggestions: SourceMapSuggestion[] = []
  const alreadyMappedCollections: string[] = []
  const emptyCollections: string[] = []
  const unmatchedCollections: string[] = []
  const usedTypes = new Set<string>()
  const existingByCollection = new Map<string, string[]>()
  if (!includeMapped) {
    for (const m of pkg.sourceMaps ?? []) {
      if (!isObjectSourceMap(m)) continue
      const list = existingByCollection.get(m.collection) ?? []
      list.push(m.objectType)
      existingByCollection.set(m.collection, list)
      usedTypes.add(m.objectType)
    }
  }
  for (const [c, rs] of Object.entries(rows)) {
    if (!includeMapped && existingByCollection.has(c)) {
      alreadyMappedCollections.push(c)
      continue
    }
    const fieldSet = new Set<string>()
    for (const r of rs) {
      for (const k of Object.keys(r)) fieldSet.add(k)
    }
    const fields = [...fieldSet]
    if (rs.length === 0 || fields.length === 0) {
      emptyCollections.push(c)
      const matched = matchObjectType(pkg, c)
      if (matched !== undefined) usedTypes.add(matched.id)
      continue
    }
    const objectType = matchObjectType(pkg, c)
    if (objectType === undefined) {
      unmatchedCollections.push(c)
      continue
    }
    usedTypes.add(objectType.id)
    const timeField = fields.find((f) => TIME_FIELD_RE.test(f))
    const idField = pickIdField(c, fields)
    const basis: string[] = []
    const tail = objectType.id.split('-').pop() ?? objectType.id
    if (singular(tail) === singular(c)) basis.push(`集合名 singular 匹配：${c} ↔ ${objectType.id}`)
    else basis.push(`集合名 normKey 匹配：${c} ↔ ${objectType.id}`)
    basis.push(idField !== '' ? `ID 字段 ${idField}（idTemplate=<${idField}>）` : '无样本字段（idField 回退为空）')
    if (timeField !== undefined) basis.push(`时间字段 ${timeField}（后缀匹配）`)
    const map: SourceMapSuggestionMap = {
      collection: c,
      objectType: objectType.id,
      idTemplate: `<${idField}>`,
      ...(timeField !== undefined ? { timeField } : {}),
    }
    suggestions.push({
      collection: c,
      rows: rs.length,
      objectType: objectType.id,
      map,
      idField,
      basis,
      confidence: 0.6,
    })
  }
  return {
    suggestions,
    alreadyMappedCollections,
    emptyCollections,
    unmatchedCollections,
    unmatchedObjectTypes: pkg.objects.filter((o) => !usedTypes.has(o.id)).map((o) => o.id),
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 数据探查报告（probe + suggestions + preview + coverage + gaps）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ExplorationCoverageEntry {
  objectType: string
  /** 对象属性总数。 */
  total: number
  /** 已被有效 object 源映射覆盖的属性数。 */
  mapped: number
  unmapped: number
  /** 必填但未覆盖的属性名。 */
  requiredMissing: string[]
}

export interface SourceExplorationReport {
  shapeVersion: 1
  probe: SourceProbeReport
  suggestions: SourceMapSuggestion[]
  /** 已被既有对象级源映射覆盖、未重复建议的集合（按样本集合出现顺序）。 */
  alreadyMappedCollections: string[]
  /** 空样本集合（无样本行或行内无字段）、未出建议的集合。 */
  emptyCollections: string[]
  preview: SourceMapPreviewResult
  coverage: ExplorationCoverageEntry[]
  gaps: string[]
}

function previewMapOf(s: SourceMapSuggestion, index: number): O1SourceMap {
  const tag = s.collection.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 16)
  return {
    id: `EXPLORE-${tag || String(index + 1)}`,
    ...s.map,
  }
}

function sampleHasField(rows: readonly Record<string, unknown>[], name: string): boolean {
  return rows.some((r) => r[name] !== undefined)
}

function coverageOf(
  pkg: OntologyPackage,
  rows: SourceRows,
  mergedMaps: readonly O1SourceMap[],
): ExplorationCoverageEntry[] {
  const objectMaps = mergedMaps.filter((m): m is O1ObjectSourceMap => m.kind === undefined || m.kind === 'object')
  const out: ExplorationCoverageEntry[] = []
  for (const o of pkg.objects) {
    const maps = objectMaps.filter((m) => m.objectType === o.id)
    // 建议映射（无 fields）按同名全映语义：样本存在同名键即覆盖；显式 fields 按目标属性覆盖
    const covered = (attrName: string): boolean => {
      if (maps.length === 0) return false
      for (const m of maps) {
        if (m.fields !== undefined) {
          if (m.fields.some((f) => f.target === attrName)) return true
        } else if (sampleHasField(rows[m.collection] ?? [], attrName)) {
          return true
        }
      }
      return false
    }
    const attributes = o.attributes ?? []
    let mapped = 0
    const requiredMissing: string[] = []
    for (const attr of attributes) {
      const ok = covered(attr.name)
      if (ok) mapped++
      else if (attr.required === true) requiredMissing.push(attr.name)
    }
    out.push({
      objectType: o.id,
      total: attributes.length,
      mapped,
      unmapped: attributes.length - mapped,
      requiredMissing,
    })
  }
  return out
}

/**
 * 数据探查报告：
 * - suggestions：机械建议（object 映射；relation/candidate/behavior 不自动建议；既有对象映射/空样本集合跳过）；
 * - preview：在 `structuredClone(pkg)` 合并建议 sourceMaps 后跑 `previewSourceMaps`（不落盘）；
 *   既有对象映射的集合不再重复建议，故 preview 不会对象双计；
 * - coverage：逐 objectType 属性覆盖（total/mapped/unmapped/requiredMissing）；
 * - gaps：如实写口径局限（只自动建议 object 映射、既有映射覆盖、空样本集合、未匹配项等）。
 */
export function exploreSourceRows(pkg: OntologyPackage, rows: SourceRows): SourceExplorationReport {
  const probe = probeRows(rows)
  const sug = suggestSourceMaps(pkg, rows)
  const clone = structuredClone(pkg)
  const previewable = sug.suggestions.filter((s) => s.idField !== '')
  const mergedMaps: O1SourceMap[] = [
    ...(clone.sourceMaps ?? []),
    ...previewable.map((s, i) => previewMapOf(s, i)),
  ]
  clone.sourceMaps = mergedMaps
  const preview = previewSourceMaps(clone, rows)
  const coverage = coverageOf(pkg, rows, mergedMaps)

  const gaps: string[] = [
    '只自动建议 object 映射（集合名↔对象类型名 singular/normKey 匹配）；relation / candidate / behavior 映射不自动建议，需人工补充后经草案人审物化',
    '源映射建议 confidence=0.6 < 0.75 → 强制人审（forcedReview）；草案只入 pending 队列，永不直写包',
  ]
  if (sug.alreadyMappedCollections.length > 0) {
    gaps.push(`已由既有对象源映射覆盖的集合（未重复建议）：${sug.alreadyMappedCollections.join(', ')}`)
  }
  if (sug.emptyCollections.length > 0) {
    gaps.push(`空样本集合（无样本行或行内无字段，未出建议）：${sug.emptyCollections.join(', ')}`)
  }
  if (sug.suggestions.length === 0) gaps.push('本次样本未产生自动映射建议')
  if (sug.unmatchedCollections.length > 0) {
    gaps.push(`未匹配到对象类型的集合：${sug.unmatchedCollections.join(', ')}`)
  }
  if (sug.unmatchedObjectTypes.length > 0) {
    gaps.push(`未匹配到集合的对象类型：${sug.unmatchedObjectTypes.join(', ')}`)
  }
  const missingReq = coverage.filter((c) => c.requiredMissing.length > 0)
  if (missingReq.length > 0) {
    gaps.push(
      `必填属性未覆盖：${missingReq.map((c) => `${c.objectType}.${c.requiredMissing.join('/')}`).join('；')}`,
    )
  }

  return {
    shapeVersion: EXPLORATION_SHAPE_VERSION,
    probe,
    suggestions: sug.suggestions,
    alreadyMappedCollections: sug.alreadyMappedCollections,
    emptyCollections: sug.emptyCollections,
    preview,
    coverage,
    gaps,
  }
}

/**
 * 探查报告 → SourceMap 草案（每有效 suggestion 一条，confidence 0.6 → forcedReview）。
 * 防御性跳过空样本/空 ID 字段/`<>` 模板建议（不产假草案）。
 * 只产 DraftItem（永不直写包）；`isConclusionLike===false`、`validateDraftItem===null`。
 */
export function draftsFromExploration(report: SourceExplorationReport): DraftItem[] {
  return report.suggestions
    .filter((s) => s.rows > 0 && s.idField !== '' && s.map.idTemplate !== '<>')
    .map((s) => {
    const rationale =
      `数据探查自动建议（${s.rows} 行样本，ID 字段 ${s.idField || '(无)'}，依据 `
      + `${s.basis.join('；')}）——待人工确认`
    return {
      layer: 'O1',
      targetKind: 'SourceMap',
      name: `源映射建议：${s.collection}→${s.objectType}`,
      payload: {
        collection: s.map.collection,
        objectType: s.map.objectType,
        idTemplate: s.map.idTemplate,
        ...(s.map.timeField !== undefined ? { timeField: s.map.timeField } : {}),
      },
      confidence: 0.6,
      rationale,
    }
  })
}
