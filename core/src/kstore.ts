/**
 * 三层本体——知识本体层（K 层）store（ontology-three-layer P1）。
 *
 * K 层是租户内单一命名空间（租户单元 = dsh profile 工作区）：
 * - 归属要素：ObjectType / RelationType / Attribute / Dictionary / Term（TERM 为新增正式要素）
 * - 时间线版本：只追加不改写；每次人审批准物化产出新的不可变快照 versions/k-<seq>/
 * - TAG 注册表：index.yaml 登记知识域标签（租户内唯一，ID 的 TAG 段须已登记）
 * - K 治理：复用签发状态机 DRAFT → IN_REVIEW → ISSUED（issuedBy 人工署名；ISSUED 后不可变）
 * - K 草案队列：knowledge/queue/candidates.json（复用 knowledge.ts 队列语义：
 *   pending/approved/merged/rejected、forcedReview、conclusionLike、幂等键 TAG+targetKind+name）
 *
 * 布局（<dataRoot>/knowledge/）：
 *   index.yaml             # namespace / tags / activeVersion / nextSeq
 *   versions/k-<seq>/      # manifest.yaml + objects/relations/terms/dicts/sources/rules/behaviors 七源
 *   queue/candidates.json  # K 草案人审队列
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDictId, isValidId, kDraftCandidateId, parseIdType } from './ids.js'
import { isConclusionLike } from './llm.js'
import { OntoError } from './errors.js'
import { validateDraftItem } from './knowledge.js'
import type {
  DraftItem,
  DraftProvenance,
  DraftStatus,
  KDraftCandidate,
  KDraftItem,
  KTargetKind,
  KnowledgeBehavior,
  KnowledgeIndex,
  KnowledgeRule,
  KnowledgeSnapshot,
  KnowledgeSource,
  KnowledgeTagEntry,
  KnowledgeTerm,
  KnowledgeVersionManifest,
  KnowledgeVersionSourceEntry,
  KnowledgeVersionStatus,
  KnowledgeVersionView,
  O1Dictionary,
  O1ObjectType,
  O1RelationType,
  OntoAttribute,
  JsonValue,
} from './types.js'
import { K_TARGET_KINDS, K_VERSION_FILES, K_SOURCE_FILES } from './types.js'
import { dumpYaml, loadYaml } from './yamlio.js'

export { K_VERSION_FILES } from './types.js'

export class KStoreError extends OntoError {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = 'KStoreError'
  }
}

const K_STATUS_ORDER: readonly KnowledgeVersionStatus[] = ['DRAFT', 'IN_REVIEW', 'ISSUED']

/** 非人工署名词面（与 store.ts issuedBy / validate.ts NON_HUMAN_CERTIFIER 同源）。 */
const NON_HUMAN_ISSUER = /\b(agent|llm|ai|bot|system)\b/i

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function nowIso(): string {
  return new Date().toISOString()
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function readYamlDoc<T>(path: string): T | null {
  if (!existsSync(path)) return null
  try {
    const doc = loadYaml(readFileSync(path, 'utf8'))
    return (doc ?? null) as T | null
  } catch (e) {
    throw new KStoreError(
      'K_FILE_MALFORMED',
      `K 文件不可解析（${path.replace(/\\/g, '/').split('/').pop() ?? 'unknown'}）: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
}

/** 知识域 TAG 归一与校验：首字母开头、1–12 位大写字母数字（与 tagOf 同口径）。 */
export function normalizeKTag(tag: unknown): string {
  if (typeof tag !== 'string') {
    throw new KStoreError('K_BAD_TAG', 'knowledge tag must be a string')
  }
  const t = tag.trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]{0,11}$/.test(t)) {
    throw new KStoreError('K_BAD_TAG', `invalid knowledge domain tag: ${tag.trim()}（须大写字母开头、1–12 位字母数字）`)
  }
  return t
}

/** 从 typed ID（TYPE-TAG-NAME）取 TAG 段；dict-<slug> 返回 null。 */
export function kTagOfId(id: string): string | null {
  const m = /^[A-Z]+-([A-Z0-9]+)(?:-[A-Z0-9]+)+$/.exec(id)
  return m ? m[1] : null
}

function emptySnapshot(): KnowledgeSnapshot {
  return { objects: [], relations: [], terms: [], dicts: [], sources: [], rules: [], behaviors: [] }
}

function contentDigestOf(sources: readonly KnowledgeVersionSourceEntry[]): string {
  return sha256Hex(sources.map((s) => `${s.path}:${s.sha256}`).join('\n'))
}

/* ═══════════════════════════════════════════════════════════════════════════
 * K 快照校验（只读判定；物化每步过闸）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface KnowledgeSnapshotIssue {
  code: string
  message: string
  where: string
}

/**
 * K 快照结构/引用闭合校验：ID 唯一与语法、TAG 已登记、属性名唯一、
 * enumValuesRef/refObject/relation 端点闭合。不抛错，返回问题清单。
 */
export function validateKnowledgeSnapshot(
  snapshot: KnowledgeSnapshot,
  registeredTags?: Iterable<string>,
): KnowledgeSnapshotIssue[] {
  const issues: KnowledgeSnapshotIssue[] = []
  const add = (code: string, where: string, message: string): void => {
    issues.push({ code, message, where })
  }
  const tagSet = registeredTags === undefined ? null : new Set(registeredTags)
  const seen = new Map<string, string>()
  const objectIds = new Set<string>()
  const dictIds = new Set<string>()
  const sourceIds = new Set<string>()

  const checkId = (
    raw: unknown,
    where: string,
    expect: 'OBJ' | 'REL' | 'TERM' | 'SRC' | 'RULE' | 'BEHAVIOR' | 'dict',
  ): string => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      add('K_BAD_ID', where, 'id 缺失或非字符串')
      return ''
    }
    if (expect === 'dict') {
      if (!isDictId(raw)) add('K_BAD_ID', where, `dictionary id 须为 dict-<slug>: ${raw}`)
      dictIds.add(raw)
    } else {
      // 批 5 ID 全量统一：K 对象/关系新前缀 KOBJ/R 与旧 OBJ/REL 双轨（ISSUED k-1 须持续可校验）
      const expectSet =
        expect === 'OBJ'
          ? (['OBJ', 'KOBJ'] as const)
          : expect === 'REL'
            ? (['REL', 'R'] as const)
            : ([expect] as const)
      const parsed = parseIdType(raw)
      if (parsed === null || !(expectSet as readonly string[]).includes(parsed)) {
        add('K_BAD_ID', where, `${expect} id 不合法（允许 ${expectSet.join('|')}）: ${raw}`)
      }
      const tag = kTagOfId(raw)
      if (tag !== null && tagSet !== null && !tagSet.has(tag)) {
        add('K_TAG_UNREGISTERED', where, `TAG ${tag} 未在 K 索引登记`)
      }
      if (expect === 'OBJ') objectIds.add(raw)
    }
    const prev = seen.get(raw)
    if (prev !== undefined) add('K_DUP_ID', where, `ID ${raw} 重复（已在 ${prev}）`)
    else seen.set(raw, where)
    return raw
  }

  /** sourceRef 命中校验：新要素必填（required），存量元素有则查、无则放（批 5 k-2 起全量必填）。 */
  const checkSourceRef = (raw: unknown, where: string, required = false): void => {
    if (raw === undefined || raw === null || raw === '') {
      if (required) add('K_SOURCE_REF_REQUIRED', where, 'sourceRef 必填（命中已登记来源锚点）')
      return
    }
    if (typeof raw !== 'string' || !sourceIds.has(raw)) {
      add('K_REF_BROKEN', where, `sourceRef 未命中来源锚点: ${String(raw)}`)
    }
  }

  for (const el of (snapshot.sources ?? []) as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'sources', 'source 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `source:${String(el['id'] ?? '')}`, 'SRC')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `source:${id}`, 'name 须为非空字符串')
    }
    const sk = el['sourceKind']
    if (sk !== 'TABLE' && sk !== 'API' && sk !== 'DOCUMENT' && sk !== 'PROMPT') {
      add('K_MALFORMED', `source:${id}`, `sourceKind 须为 TABLE|API|DOCUMENT|PROMPT: ${String(sk)}`)
    }
    if (typeof el['id'] === 'string' && el['id'] !== '') sourceIds.add(el['id'])
  }

  for (const el of snapshot.objects as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'objects', 'object 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `object:${String(el['id'] ?? '')}`, 'OBJ')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `object:${id}`, 'name 须为非空字符串')
    }
    checkSourceRef(el['sourceRef'], `object:${id}`)
  }
  for (const el of snapshot.relations as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'relations', 'relation 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `relation:${String(el['id'] ?? '')}`, 'REL')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `relation:${id}`, 'name 须为非空字符串')
    }
    checkSourceRef(el['sourceRef'], `relation:${id}`)
  }
  for (const el of snapshot.terms as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'terms', 'term 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `term:${String(el['id'] ?? '')}`, 'TERM')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `term:${id}`, 'name 须为非空字符串')
    }
    if (
      el['aliases'] !== undefined
      && (!Array.isArray(el['aliases']) || el['aliases'].some((a) => typeof a !== 'string' || a === ''))
    ) {
      add('K_MALFORMED', `term:${id}`, 'aliases 须为非空字符串数组')
    }
    // 指引 §五（自检 4）：term.entityRef 仅在指向已登记聚合根时填写——填了就必须命中
    const eref = el['entityRef']
    if (eref !== undefined && (typeof eref !== 'string' || !objectIds.has(eref))) {
      add('K_REF_BROKEN', `term:${id}`, `entityRef 未命中已登记聚合根: ${String(eref)}`)
    }
  }
  for (const el of snapshot.dicts as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'dicts', 'dict 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `dict:${String(el['id'] ?? '')}`, 'dict')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `dict:${id}`, 'name 须为非空字符串')
    }
    if (!Array.isArray(el['values']) || el['values'].some((v) => typeof v !== 'string')) {
      add('K_MALFORMED', `dict:${id}`, 'values 须为字符串数组')
    }
    if (
      el['disabled'] !== undefined
      && (!Array.isArray(el['disabled']) || el['disabled'].some((v) => typeof v !== 'string'))
    ) {
      add('K_MALFORMED', `dict:${id}`, 'disabled 须为字符串数组')
    }
    if (el['labels'] !== undefined && !isPlainObject(el['labels'])) {
      add('K_MALFORMED', `dict:${id}`, 'labels 须为对象')
    }
  }

  const checkAttributes = (attrs: unknown, where: string): void => {
    if (attrs === undefined) return
    if (!Array.isArray(attrs)) {
      add('K_MALFORMED', where, 'attributes 须为数组')
      return
    }
    const names = new Set<string>()
    for (const raw of attrs) {
      if (!isPlainObject(raw)) {
        add('K_MALFORMED', where, 'attribute 须为对象')
        continue
      }
      const name = typeof raw['name'] === 'string' ? raw['name'] : ''
      if (name === '') {
        add('K_MALFORMED', where, 'attribute.name 须为非空字符串')
        continue
      }
      if (names.has(name)) add('K_ATTR_DUP', `${where}.${name}`, `属性名重复: ${name}`)
      names.add(name)
      checkSourceRef(raw['sourceRef'], `${where}.${name}`)
      const enumRef = raw['enumValuesRef']
      if (enumRef !== undefined && (typeof enumRef !== 'string' || !dictIds.has(enumRef))) {
        add('K_REF_BROKEN', `${where}.${name}`, `enumValuesRef 未命中字典: ${String(enumRef)}`)
      }
      const refObj = raw['refObject']
      if (refObj !== undefined && (typeof refObj !== 'string' || !objectIds.has(refObj))) {
        add('K_REF_BROKEN', `${where}.${name}`, `refObject 未命中对象: ${String(refObj)}`)
      }
    }
  }

  for (const el of snapshot.objects as unknown[]) {
    if (!isPlainObject(el)) continue
    checkAttributes(el['attributes'], `object:${String(el['id'] ?? '')}`)
  }
  for (const el of snapshot.relations as unknown[]) {
    if (!isPlainObject(el)) continue
    const id = String(el['id'] ?? '')
    for (const end of ['from', 'to'] as const) {
      const v = el[end]
      if (typeof v !== 'string' || !objectIds.has(v)) {
        add('K_REF_BROKEN', `relation:${id}.${end}`, `${end} 未命中对象: ${String(v)}`)
      }
    }
    checkAttributes(el['attributes'], `relation:${id}`)
  }

  for (const el of (snapshot.rules ?? []) as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'rules', 'rule 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `rule:${String(el['id'] ?? '')}`, 'RULE')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `rule:${id}`, 'name 须为非空字符串')
    }
    const rt = el['ruleType']
    if (rt !== 'SCORING' && rt !== 'EXCLUSION' && rt !== 'DERATE') {
      add('K_MALFORMED', `rule:${id}`, `ruleType 须为 SCORING|EXCLUSION|DERATE: ${String(rt)}`)
    }
    if (!Array.isArray(el['inputParams']) || el['inputParams'].some((x) => typeof x !== 'string')) {
      add('K_MALFORMED', `rule:${id}`, 'inputParams 须为字符串数组')
    }
    const ers = el['entityRefs']
    if (!Array.isArray(ers)) {
      add('K_MALFORMED', `rule:${id}`, 'entityRefs 须为数组')
    } else {
      for (const e of ers) {
        if (typeof e !== 'string' || !objectIds.has(e)) add('K_REF_BROKEN', `rule:${id}`, `entityRefs 未命中对象: ${String(e)}`)
      }
    }
    checkSourceRef(el['sourceRef'], `rule:${id}`, true)
  }

  for (const el of (snapshot.behaviors ?? []) as unknown[]) {
    if (!isPlainObject(el)) {
      add('K_MALFORMED', 'behaviors', 'behavior 元素须为对象')
      continue
    }
    const id = checkId(el['id'], `behavior:${String(el['id'] ?? '')}`, 'BEHAVIOR')
    if (typeof el['name'] !== 'string' || el['name'].trim() === '') {
      add('K_MALFORMED', `behavior:${id}`, 'name 须为非空字符串')
    }
    for (const end of ['ownerEntity', 'objectEntity'] as const) {
      const v = el[end]
      if (typeof v !== 'string' || !objectIds.has(v)) {
        add('K_REF_BROKEN', `behavior:${id}.${end}`, `${end} 未命中对象: ${String(v)}`)
      }
    }
    checkSourceRef(el['sourceRef'], `behavior:${id}`, true)
  }

  return issues
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 草案 → K 快照（内存应用）
 * ═══════════════════════════════════════════════════════════════════════════ */

const K_UPDATABLE: Record<KTargetKind, readonly string[]> = {
  ObjectType: ['name', 'idRule', 'attributes', 'lifecycle'],
  RelationType: ['name', 'from', 'to', 'attributes'],
  Attribute: ['name', 'type', 'refObject', 'enumValuesRef'],
  Dictionary: ['name', 'values'],
  Term: ['name', 'aliases', 'description', 'domain'],
  // 指引 §一三新要素（批 1 接快照存储；字段集与 types.ts 接口对齐）
  KnowledgeSource: ['name', 'sourceKind', 'location', 'note'],
  KnowledgeRule: ['name', 'ruleType', 'inputParams', 'entityRefs', 'sourceRef', 'description'],
  KnowledgeBehavior: ['name', 'ownerEntity', 'objectEntity', 'sourceRef', 'preconditions', 'postconditions', 'description'],
}

function assertKTargetKind(kind: unknown): asserts kind is KTargetKind {
  if (typeof kind !== 'string' || !(K_TARGET_KINDS as readonly string[]).includes(kind)) {
    throw new KStoreError(
      'K_BAD_DRAFT',
      `targetKind 不属于知识本体 K 层（仅 ${K_TARGET_KINDS.join('|')}）: ${String(kind)}`,
    )
  }
}

function toDraftItem(input: {
  targetKind: string
  op?: string
  targetId?: string
  name: string
  payload: Record<string, unknown>
  confidence: number
  rationale?: string
}): DraftItem {
  return {
    layer: 'O1',
    targetKind: input.targetKind as DraftItem['targetKind'],
    ...(input.op !== undefined ? { op: input.op as 'create' | 'update' } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
    name: input.name,
    payload: input.payload as Record<string, JsonValue>,
    confidence: input.confidence,
    ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
  }
}

function kDraftKey(c: {
  tag: string
  targetKind: string
  op?: string
  targetId?: string
  name: string
  sourceName?: string
}): string {
  const name = c.sourceName ?? c.name
  return c.op === 'update'
    ? `${c.tag}|O1|${c.targetKind}|${c.targetId ?? ''}|${name}`
    : `${c.tag}|O1|${c.targetKind}|${name}`
}

function assertRegisteredTag(tag: string, registeredTags?: ReadonlySet<string>): void {
  if (registeredTags !== undefined && !registeredTags.has(tag)) {
    throw new KStoreError('K_TAG_UNREGISTERED', `knowledge tag not registered: ${tag}`)
  }
}

function kAllIds(snapshot: KnowledgeSnapshot): Set<string> {
  const out = new Set<string>()
  for (const o of snapshot.objects) out.add(o.id)
  for (const r of snapshot.relations) out.add(r.id)
  for (const t of snapshot.terms) out.add(t.id)
  for (const d of snapshot.dicts) out.add(d.id)
  for (const s of snapshot.sources ?? []) out.add(s.id)
  for (const r of snapshot.rules ?? []) out.add(r.id)
  for (const b of snapshot.behaviors ?? []) out.add(b.id)
  return out
}

function kIdTaken(snapshot: KnowledgeSnapshot, id: string): boolean {
  return kAllIds(snapshot).has(id)
}

function pickKId(
  p: Record<string, unknown>,
  prefix: 'OBJ' | 'REL' | 'TERM' | 'SRC' | 'RULE' | 'BEHAVIOR',
  tag: string,
  snapshot: KnowledgeSnapshot,
  registeredTags?: ReadonlySet<string>,
): string {
  // 批 5 双轨：对象/关系显式 id 允许旧 OBJ/REL 与新 KOBJ/R（存量测试与 k-1 兼容；新内容推荐新前缀）
  const allowed: readonly string[] =
    prefix === 'OBJ' ? ['OBJ', 'KOBJ'] : prefix === 'REL' ? ['REL', 'R'] : [prefix]
  const raw = p['id']
  if (raw !== undefined) {
    if (typeof raw !== 'string' || !isValidId(raw) || !allowed.includes(parseIdType(raw) ?? '')) {
      throw new KStoreError('K_BAD_ID', `payload.id 须为合法 ${allowed.join('|')}- 类型 ID: ${String(raw)}`)
    }
    const idTag = kTagOfId(raw)
    if (idTag === null) throw new KStoreError('K_BAD_ID', `invalid ${prefix} id: ${raw}`)
    assertRegisteredTag(idTag, registeredTags)
    if (kIdTaken(snapshot, raw)) {
      throw new KStoreError('K_DUP_ID', `payload.id ${raw} 与 K 快照已有 ID 重复`)
    }
    return raw
  }
  assertRegisteredTag(tag, registeredTags)
  const taken = kAllIds(snapshot)
  for (let i = 1; i <= 900; i++) {
    const id = `${prefix}-${tag}-${i}`
    if (!taken.has(id)) return id
  }
  throw new KStoreError('K_ID_EXHAUSTED', `cannot allocate ${prefix}-${tag}-* id`)
}

function dictSlugOf(name: string): string {
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  if (ascii) return ascii
  if (!name) return 'gen'
  let h = 5381
  for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0
  return `g${h.toString(16)}`
}

function pickKDictId(p: Record<string, unknown>, snapshot: KnowledgeSnapshot): string {
  const raw = p['id']
  if (raw !== undefined) {
    if (typeof raw !== 'string' || !isDictId(raw)) {
      throw new KStoreError('K_BAD_ID', `payload.id 须为 dict-<slug> 形式: ${String(raw)}`)
    }
    if (kIdTaken(snapshot, raw)) {
      throw new KStoreError('K_DUP_ID', `payload.id ${raw} 与 K 快照已有 ID 重复`)
    }
    return raw
  }
  const base = `dict-${dictSlugOf(String(p['name'] ?? ''))}`
  if (!kIdTaken(snapshot, base)) return base
  for (let n = 2; ; n++) {
    const cand = `${base}-${n}`
    if (!kIdTaken(snapshot, cand)) return cand
  }
}

function arrayOrUndefined(raw: unknown, label: string): unknown[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new KStoreError('K_BAD_PAYLOAD', `${label} 须为数组`)
  return raw
}

function mergeKUpdateFields(el: Record<string, unknown>, payload: Record<string, unknown>, kind: KTargetKind): void {
  const allowed = new Set<string>(K_UPDATABLE[kind])
  for (const k of Object.keys(payload)) {
    if (k === 'targetId' || k === 'op' || k === 'append') continue
    if (!allowed.has(k)) {
      throw new KStoreError(
        'K_UPDATE_FIELD_NOT_UPDATABLE',
        `update payload field not updatable: ${k} (allowed: ${[...allowed].join(', ')})`,
      )
    }
  }
  const append = payload['append']
  if (append !== undefined && append !== null) {
    if (!isPlainObject(append)) throw new KStoreError('K_BAD_PAYLOAD', 'payload.append 须为对象')
    for (const k of Object.keys(append)) {
      if (!allowed.has(k)) {
        throw new KStoreError(
          'K_UPDATE_FIELD_NOT_UPDATABLE',
          `update payload field not updatable: append.${k} (allowed: ${[...allowed].join(', ')})`,
        )
      }
    }
  }
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'targetId' || k === 'op' || k === 'append') continue
    if (v === undefined) continue
    const cur = el[k]
    if (isPlainObject(cur) && isPlainObject(v)) {
      el[k] = { ...cur, ...(structuredClone(v) as Record<string, unknown>) }
    } else {
      el[k] = structuredClone(v)
    }
  }
  if (isPlainObject(append)) {
    for (const [k, v] of Object.entries(append)) {
      if (!allowed.has(k)) continue
      if (!Array.isArray(v)) throw new KStoreError('K_BAD_PAYLOAD', `append.${k} 须为数组`)
      const cur = Array.isArray(el[k]) ? (el[k] as unknown[]) : []
      const seen = new Set(cur.map((x) => JSON.stringify(x)))
      const add = v.filter((x) => {
        const s = JSON.stringify(x)
        if (seen.has(s)) return false
        seen.add(s)
        return true
      })
      el[k] = [...cur, ...structuredClone(add)]
    }
  }
}

function applyKUpdate(snapshot: KnowledgeSnapshot, c: KDraftCandidate): string {
  const targetId = String(c.targetId ?? '').trim()
  if (targetId === '') throw new KStoreError('K_UPDATE_TARGET_NOT_FOUND', 'update 草案缺 targetId')
  const p = (c.payload ?? {}) as Record<string, unknown>
  if (c.targetKind === 'Attribute') {
    const dot = targetId.indexOf('.')
    const ownerId = dot > 0 ? targetId.slice(0, dot) : ''
    const attrName = dot > 0 ? targetId.slice(dot + 1) : ''
    const owner =
      snapshot.objects.find((o) => o.id === ownerId) ?? snapshot.relations.find((r) => r.id === ownerId)
    const attr = owner?.attributes?.find((a) => a.name === attrName)
    if (!owner || !attr) throw new KStoreError('K_UPDATE_TARGET_NOT_FOUND', `属性不存在: ${targetId}`)
    mergeKUpdateFields(attr as unknown as Record<string, unknown>, p, 'Attribute')
    return targetId
  }
  const tables: Record<Exclude<KTargetKind, 'Attribute'>, Array<{ id: string; name?: string }>> = {
    ObjectType: snapshot.objects,
    RelationType: snapshot.relations,
    Dictionary: snapshot.dicts,
    Term: snapshot.terms,
    // 批 1：三新要素接快照存储（与 types.ts K_TARGET_KINDS 对齐）
    KnowledgeSource: snapshot.sources ?? [],
    KnowledgeRule: snapshot.rules ?? [],
    KnowledgeBehavior: snapshot.behaviors ?? [],
  }
  const table = tables[c.targetKind as Exclude<KTargetKind, 'Attribute'>]
  if (table === undefined) {
    throw new KStoreError('K_BAD_DRAFT', `unsupported targetKind: ${String(c.targetKind)}`)
  }
  const el = table.find((x) => x.id === targetId || (x.name !== undefined && x.name === targetId))
  if (!el) throw new KStoreError('K_UPDATE_TARGET_NOT_FOUND', `元素不存在: ${targetId}`)
  mergeKUpdateFields(el as unknown as Record<string, unknown>, p, c.targetKind)
  return el.id
}

/**
 * 把一条草案应用到 K 快照副本（纯内存；create/update；结论性表述一律拒）。
 * 返回物化后的元素 ID（属性为 `<OWNER>.<attr>` 引用形态）。
 */
export function applyKDraftToSnapshot(
  snapshot: KnowledgeSnapshot,
  c: KDraftCandidate,
  registeredTags?: ReadonlySet<string>,
): string {
  const p = (c.payload ?? {}) as Record<string, unknown>
  if (c.conclusionLike) {
    throw new KStoreError('CONCLUSION_BLOCKED', '结论性表述禁止物化为知识本体元素（K 层无红线载体；红线仍只落业务包场景 forbiddenPhrases）')
  }
  if (c.op === 'update') return applyKUpdate(snapshot, c)

  switch (c.targetKind) {
    case 'ObjectType': {
      const id = pickKId(p, 'OBJ', c.tag, snapshot, registeredTags)
      const attrs = arrayOrUndefined(p['attributes'], 'ObjectType.attributes')
      const lifecycle = arrayOrUndefined(p['lifecycle'], 'ObjectType.lifecycle')
      const valueObjects = arrayOrUndefined(p['valueObjects'], 'ObjectType.valueObjects')
      const invariants = arrayOrUndefined(p['invariants'], 'ObjectType.invariants')
      snapshot.objects.push({
        id,
        name: String(p['name'] ?? c.name),
        ...(typeof p['idRule'] === 'string' ? { idRule: p['idRule'] } : {}),
        attributes: structuredClone((attrs ?? []) as OntoAttribute[]),
        ...(lifecycle !== undefined ? { lifecycle: lifecycle.map(String) } : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
        ...(valueObjects !== undefined
          ? { valueObjects: structuredClone(valueObjects) as O1ObjectType['valueObjects'] }
          : {}),
        ...(invariants !== undefined
          ? { invariants: structuredClone(invariants) as O1ObjectType['invariants'] }
          : {}),
      })
      return id
    }
    case 'RelationType': {
      const id = pickKId(p, 'REL', c.tag, snapshot, registeredTags)
      const attrs = arrayOrUndefined(p['attributes'], 'RelationType.attributes')
      snapshot.relations.push({
        id,
        name: String(p['name'] ?? c.name),
        from: String(p['from'] ?? ''),
        to: String(p['to'] ?? ''),
        ...(attrs !== undefined ? { attributes: structuredClone(attrs) as OntoAttribute[] } : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
      })
      return id
    }
    case 'Attribute': {
      const ownerName = typeof p['ownerName'] === 'string' ? p['ownerName'] : undefined
      const ownerId = typeof p['ownerId'] === 'string' ? p['ownerId'] : undefined
      const owner =
        snapshot.objects.find((o) => o.id === ownerId || (ownerName !== undefined && o.name === ownerName)) ??
        snapshot.relations.find((r) => r.id === ownerId || (ownerName !== undefined && r.name === ownerName))
      if (!owner) {
        throw new KStoreError(
          'K_ATTR_OWNER_NOT_FOUND',
          `属性 owner 不存在: ${ownerId ?? ownerName ?? '(空)'}`,
        )
      }
      owner.attributes = owner.attributes ?? []
      const attrName = String(p['name'] ?? c.name)
      if (owner.attributes.some((a) => a.name === attrName)) return `${owner.id}.${attrName}`
      const refRules = arrayOrUndefined(p['refRules'], 'Attribute.refRules')
      owner.attributes.push({
        name: attrName,
        type: (typeof p['type'] === 'string' ? p['type'] : 'string') as OntoAttribute['type'],
        ...(typeof p['enumValuesRef'] === 'string' ? { enumValuesRef: p['enumValuesRef'] } : {}),
        ...(typeof p['refObject'] === 'string' ? { refObject: p['refObject'] } : {}),
        ...(typeof p['required'] === 'boolean' ? { required: p['required'] } : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
        ...(p['widget'] === 'textarea' ? { widget: 'textarea' as const } : {}),
        ...(refRules !== undefined ? { refRules: structuredClone(refRules) as OntoAttribute['refRules'] } : {}),
      })
      return `${owner.id}.${attrName}`
    }
    case 'Dictionary': {
      const id = pickKDictId(p, snapshot)
      const values = arrayOrUndefined(p['values'], 'Dictionary.values')
      const disabled = arrayOrUndefined(p['disabled'], 'Dictionary.disabled')
      const rawLabels = p['labels']
      if (rawLabels !== undefined && !isPlainObject(rawLabels)) {
        throw new KStoreError('K_BAD_PAYLOAD', 'Dictionary.labels 须为对象')
      }
      const dict: O1Dictionary = {
        id,
        name: String(p['name'] ?? c.name),
        values: (values ?? []).map(String),
        ...(disabled !== undefined ? { disabled: disabled.map(String) } : {}),
        ...(rawLabels !== undefined
          ? { labels: Object.fromEntries(Object.entries(rawLabels).map(([k, v]) => [k, String(v)])) }
          : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
      }
      snapshot.dicts.push(dict)
      return id
    }
    case 'Term': {
      const id = pickKId(p, 'TERM', c.tag, snapshot, registeredTags)
      const aliases = arrayOrUndefined(p['aliases'], 'Term.aliases')
      const term: KnowledgeTerm = {
        id,
        name: String(p['name'] ?? c.name),
        ...(aliases !== undefined ? { aliases: aliases.map(String) } : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
        ...(typeof p['domain'] === 'string' ? { domain: p['domain'] } : {}),
      }
      snapshot.terms.push(term)
      return id
    }
    case 'KnowledgeSource': {
      const id = pickKId(p, 'SRC', c.tag, snapshot, registeredTags)
      const sk = p['sourceKind']
      if (sk !== 'TABLE' && sk !== 'API' && sk !== 'DOCUMENT' && sk !== 'PROMPT') {
        throw new KStoreError('K_BAD_PAYLOAD', `KnowledgeSource.sourceKind 须为 TABLE|API|DOCUMENT|PROMPT: ${String(sk)}`)
      }
      snapshot.sources.push({
        id,
        name: String(p['name'] ?? c.name),
        sourceKind: sk,
        ...(typeof p['location'] === 'string' ? { location: p['location'] } : {}),
        ...(typeof p['note'] === 'string' ? { note: p['note'] } : {}),
      })
      return id
    }
    case 'KnowledgeRule': {
      const id = pickKId(p, 'RULE', c.tag, snapshot, registeredTags)
      const sourceRef = typeof p['sourceRef'] === 'string' ? p['sourceRef'].trim() : ''
      if (sourceRef === '') {
        throw new KStoreError('K_BAD_PAYLOAD', 'KnowledgeRule.sourceRef 必填（命中已登记来源锚点）')
      }
      const rt = p['ruleType']
      if (rt !== 'SCORING' && rt !== 'EXCLUSION' && rt !== 'DERATE') {
        throw new KStoreError('K_BAD_PAYLOAD', `KnowledgeRule.ruleType 须为 SCORING|EXCLUSION|DERATE: ${String(rt)}`)
      }
      const inputParams = arrayOrUndefined(p['inputParams'], 'KnowledgeRule.inputParams')
      const entityRefs = arrayOrUndefined(p['entityRefs'], 'KnowledgeRule.entityRefs')
      if (inputParams === undefined) throw new KStoreError('K_BAD_PAYLOAD', 'KnowledgeRule.inputParams 必填')
      if (entityRefs === undefined) throw new KStoreError('K_BAD_PAYLOAD', 'KnowledgeRule.entityRefs 必填')
      snapshot.rules.push({
        id,
        name: String(p['name'] ?? c.name),
        ruleType: rt,
        inputParams: inputParams.map(String),
        entityRefs: entityRefs.map(String),
        sourceRef,
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
      })
      return id
    }
    case 'KnowledgeBehavior': {
      const id = pickKId(p, 'BEHAVIOR', c.tag, snapshot, registeredTags)
      const sourceRef = typeof p['sourceRef'] === 'string' ? p['sourceRef'].trim() : ''
      if (sourceRef === '') {
        throw new KStoreError('K_BAD_PAYLOAD', 'KnowledgeBehavior.sourceRef 必填（命中已登记来源锚点）')
      }
      const ownerEntity = typeof p['ownerEntity'] === 'string' ? p['ownerEntity'].trim() : ''
      const objectEntity = typeof p['objectEntity'] === 'string' ? p['objectEntity'].trim() : ''
      if (ownerEntity === '' || objectEntity === '') {
        throw new KStoreError('K_BAD_PAYLOAD', 'KnowledgeBehavior.ownerEntity/objectEntity 必填')
      }
      const preconditions = arrayOrUndefined(p['preconditions'], 'KnowledgeBehavior.preconditions')
      const postconditions = arrayOrUndefined(p['postconditions'], 'KnowledgeBehavior.postconditions')
      snapshot.behaviors.push({
        id,
        name: String(p['name'] ?? c.name),
        ownerEntity,
        objectEntity,
        sourceRef,
        ...(preconditions !== undefined ? { preconditions: preconditions.map(String) } : {}),
        ...(postconditions !== undefined ? { postconditions: postconditions.map(String) } : {}),
        ...(typeof p['description'] === 'string' ? { description: p['description'] } : {}),
      })
      return id
    }
    default:
      throw new KStoreError('K_BAD_DRAFT', `unsupported targetKind: ${String(c.targetKind)}`)
  }
}

function diffSnapshots(
  before: KnowledgeSnapshot,
  after: KnowledgeSnapshot,
): { element: unknown; summary: string } {
  const labels: Array<[keyof KnowledgeSnapshot, string]> = [
    ['objects', 'ObjectType'],
    ['relations', 'RelationType'],
    ['dicts', 'Dictionary'],
    ['terms', 'Term'],
    ['sources', 'KnowledgeSource'],
    ['rules', 'KnowledgeRule'],
    ['behaviors', 'KnowledgeBehavior'],
  ]
  const parts: string[] = []
  const elements: unknown[] = []
  for (const [key, label] of labels) {
    const prev = before[key] as unknown[]
    const curr = after[key] as unknown[]
    if (JSON.stringify(prev) === JSON.stringify(curr)) continue
    const changed =
      curr.length > prev.length
        ? curr.slice(prev.length)
        : curr.filter((x, i) => JSON.stringify(x) !== JSON.stringify(prev[i]))
    if (changed.length === 0) {
      parts.push('（变更未定位）')
      continue
    }
    for (const el of changed) {
      elements.push(el)
      const o = el as { id?: string; name?: string }
      const id = o?.id ?? '?'
      const name = o?.name ?? ''
      parts.push(`→ ${label} ${id}${name ? `「${name}」` : ''}`)
    }
  }
  if (parts.length === 0) return { element: null, summary: '（无变化）' }
  return { element: elements.length === 1 ? elements[0] : elements, summary: parts.join('；') }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * KStore
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface KMaterializePreviewItem {
  id: string
  ok: boolean
  error?: string
  targetKind: string
  name: string
  element?: unknown
  summary: string
}

export interface KMaterializeResult {
  applied: string[]
  skipped: Array<{ id: string; reason: string }>
  version: KnowledgeVersionManifest | null
}

export class KStore {
  readonly root: string
  readonly namespace: string

  constructor(dataRoot: string, opts: { namespace?: string } = {}) {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
      throw new KStoreError('K_BAD_ROOT', 'dataRoot must be a non-empty path')
    }
    this.root = join(dataRoot, 'knowledge')
    this.namespace = (opts.namespace ?? 'default').trim() || 'default'
    mkdirSync(join(this.root, 'versions'), { recursive: true })
    mkdirSync(join(this.root, 'queue'), { recursive: true })
    if (!existsSync(this.indexPath)) this.saveIndex(this.defaultIndex())
    if (!existsSync(this.queuePath)) this.saveQueue([])
  }

  get indexPath(): string {
    return join(this.root, 'index.yaml')
  }

  get versionsDir(): string {
    return join(this.root, 'versions')
  }

  get queuePath(): string {
    return join(this.root, 'queue', 'candidates.json')
  }

  private defaultIndex(): KnowledgeIndex {
    return {
      kind: 'KnowledgeIndex',
      namespace: this.namespace,
      activeVersion: null,
      nextSeq: 1,
      tags: [],
      updatedAt: nowIso(),
    }
  }

  /* ── 索引与 TAG 注册 ─────────────────────────────────────────────────── */

  loadIndex(): KnowledgeIndex {
    if (!existsSync(this.indexPath)) return this.defaultIndex()
    const doc = readYamlDoc<Partial<KnowledgeIndex>>(this.indexPath)
    if (!doc || doc.kind !== 'KnowledgeIndex' || typeof doc.namespace !== 'string' || !Array.isArray(doc.tags)) {
      throw new KStoreError('K_INDEX_MALFORMED', 'K index malformed (knowledge/index.yaml)')
    }
    const tags: KnowledgeTagEntry[] = []
    for (const raw of doc.tags) {
      if (!isPlainObject(raw) || typeof raw['tag'] !== 'string') continue
      tags.push({
        tag: raw['tag'],
        registeredAt: typeof raw['registeredAt'] === 'string' ? raw['registeredAt'] : nowIso(),
        ...(typeof raw['registeredBy'] === 'string' ? { registeredBy: raw['registeredBy'] } : {}),
        ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
      })
    }
    return {
      kind: 'KnowledgeIndex',
      namespace: doc.namespace,
      activeVersion: typeof doc.activeVersion === 'string' && doc.activeVersion !== '' ? doc.activeVersion : null,
      nextSeq:
        typeof doc.nextSeq === 'number' && Number.isFinite(doc.nextSeq)
          ? Math.max(1, Math.floor(doc.nextSeq))
          : 1,
      tags,
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : nowIso(),
    }
  }

  private saveIndex(index: KnowledgeIndex): void {
    const next: KnowledgeIndex = { ...index, updatedAt: nowIso() }
    writeFileSync(this.indexPath, dumpYaml(next), 'utf8')
  }

  registerTag(tag: string, opts: { description?: string; registeredBy?: string } = {}): KnowledgeTagEntry {
    const t = normalizeKTag(tag)
    const idx = this.loadIndex()
    const existing = idx.tags.find((x) => x.tag === t)
    if (existing) return existing
    const entry: KnowledgeTagEntry = {
      tag: t,
      registeredAt: nowIso(),
      ...(typeof opts.registeredBy === 'string' && opts.registeredBy.trim() !== ''
        ? { registeredBy: opts.registeredBy.trim() }
        : {}),
      ...(typeof opts.description === 'string' && opts.description !== '' ? { description: opts.description } : {}),
    }
    idx.tags.push(entry)
    this.saveIndex(idx)
    return entry
  }

  listTags(): KnowledgeTagEntry[] {
    return [...this.loadIndex().tags]
  }

  /* ── 版本时间线 ──────────────────────────────────────────────────────── */

  /** 解析 K-version 引用：`k-<seq>` / `<seq>` / `kver:<…>` / 64 位内容摘要。 */
  resolveVersionRef(ref: string): string {
    const raw = typeof ref === 'string' ? ref.trim() : ''
    if (raw === '') throw new KStoreError('K_VERSION_NOT_FOUND', 'K version reference is empty')
    const body = raw.startsWith('kver:') ? raw.slice('kver:'.length).trim() : raw
    if (/^k-\d+$/.test(body)) {
      if (!existsSync(join(this.versionsDir, body, K_VERSION_FILES.manifest))) {
        throw new KStoreError('K_VERSION_NOT_FOUND', `K version not found: ${body}`)
      }
      return body
    }
    if (/^\d+$/.test(body)) {
      const kver = `k-${Number(body)}`
      if (!existsSync(join(this.versionsDir, kver, K_VERSION_FILES.manifest))) {
        throw new KStoreError('K_VERSION_NOT_FOUND', `K version not found: ${kver}`)
      }
      return kver
    }
    if (/^[0-9a-f]{64}$/.test(body)) {
      const hit = this.listVersions().find((m) => m.contentDigest === body)
      if (hit) return hit.kver
      throw new KStoreError('K_VERSION_NOT_FOUND', `K version not found for digest: ${body}`)
    }
    throw new KStoreError('K_VERSION_NOT_FOUND', `invalid K version reference: ${raw}`)
  }

  private readManifest(kver: string): KnowledgeVersionManifest {
    const path = join(this.versionsDir, kver, K_VERSION_FILES.manifest)
    if (!existsSync(path)) {
      throw new KStoreError('K_VERSION_NOT_FOUND', `K version not found: ${kver}`)
    }
    const doc = readYamlDoc<Partial<KnowledgeVersionManifest>>(path)
    if (
      !doc
      || doc.kind !== 'KnowledgeVersionManifest'
      || typeof doc.kver !== 'string'
      || typeof doc.seq !== 'number'
      || typeof doc.contentDigest !== 'string'
      || !Array.isArray(doc.sources)
      || !Array.isArray(doc.transitions)
      || (doc.status !== 'DRAFT' && doc.status !== 'IN_REVIEW' && doc.status !== 'ISSUED')
    ) {
      throw new KStoreError('K_VERSION_MALFORMED', `K version manifest malformed: ${kver}`)
    }
    return doc as KnowledgeVersionManifest
  }

  listVersions(): KnowledgeVersionManifest[] {
    const out: KnowledgeVersionManifest[] = []
    for (const name of readdirSafe(this.versionsDir)) {
      if (!/^k-\d+$/.test(name)) continue
      const dir = join(this.versionsDir, name)
      if (!existsSync(join(dir, K_VERSION_FILES.manifest))) continue
      out.push(this.readManifest(name))
    }
    return out.sort((a, b) => a.seq - b.seq || a.kver.localeCompare(b.kver))
  }

  private latestManifest(): KnowledgeVersionManifest | null {
    const all = this.listVersions()
    return all.length > 0 ? all[all.length - 1] : null
  }

  verifyVersion(
    ref: string,
  ): { ok: true; manifest: KnowledgeVersionManifest } | { ok: false; code: 'K_VERSION_DRIFT'; reason: string } {
    const kver = this.resolveVersionRef(ref)
    const manifest = this.readManifest(kver)
    const dir = join(this.versionsDir, kver)
    // 声明式校验（批 1 兼容 4 源旧版本与 7 源新版本）：
    // manifest.sources 是版本内容的权威声明；K_SOURCE_FILES 是允许集。
    const declaredPaths = new Set(manifest.sources.map((s) => s.path))
    // 评审 P1：基础四源必备（防 manifest 自证删源——删 objects 并同步删声明+重算 digest 曾可过闸）
    if (declaredPaths.size !== manifest.sources.length) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: 'duplicate source path in manifest' }
    }
    for (const f of [K_VERSION_FILES.objects, K_VERSION_FILES.relations, K_VERSION_FILES.terms, K_VERSION_FILES.dicts]) {
      if (!declaredPaths.has(f)) {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `missing base source declaration: ${f}` }
      }
    }
    for (const s of manifest.sources) {
      if (!(K_SOURCE_FILES as readonly string[]).includes(s.path)) {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `undeclared source path: ${s.path}` }
      }
      const p = join(dir, s.path)
      if (!existsSync(p)) {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `missing source file: ${s.path}` }
      }
      let sha: string
      try {
        sha = sha256Hex(readFileSync(p, 'utf8'))
      } catch {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `unreadable source file: ${s.path}` }
      }
      if (sha !== s.sha256) {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `source digest mismatch: ${s.path}` }
      }
    }
    for (const f of K_SOURCE_FILES) {
      if (!declaredPaths.has(f) && existsSync(join(dir, f))) {
        return { ok: false, code: 'K_VERSION_DRIFT', reason: `undeclared source file on disk: ${f}` }
      }
    }
    const digest = sha256Hex(manifest.sources.map((s) => `${s.path}:${s.sha256}`).join('\n'))
    if (digest !== manifest.contentDigest) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: 'content digest mismatch' }
    }
    return { ok: true, manifest }
  }

  private readSnapshot(kver: string): KnowledgeSnapshot {
    const dir = join(this.versionsDir, kver)
    const readArr = <T>(file: string, key: string): T[] => {
      const doc = readYamlDoc<Record<string, unknown>>(join(dir, file))
      if (!doc) return []
      const arr = doc[key]
      return Array.isArray(arr) ? (arr as T[]) : []
    }
    return {
      objects: readArr<O1ObjectType>(K_VERSION_FILES.objects, 'objects'),
      relations: readArr<O1RelationType>(K_VERSION_FILES.relations, 'relations'),
      terms: readArr<KnowledgeTerm>(K_VERSION_FILES.terms, 'terms'),
      dicts: readArr<O1Dictionary>(K_VERSION_FILES.dicts, 'dicts'),
      sources: readArr<KnowledgeSource>(K_VERSION_FILES.sources, 'sources'),
      rules: readArr<KnowledgeRule>(K_VERSION_FILES.rules, 'rules'),
      behaviors: readArr<KnowledgeBehavior>(K_VERSION_FILES.behaviors, 'behaviors'),
    }
  }

  getVersion(ref: string): KnowledgeVersionView {
    const kver = this.resolveVersionRef(ref)
    const v = this.verifyVersion(kver)
    if (!v.ok) {
      throw new KStoreError('K_VERSION_DRIFT', `K version ${kver} drift: ${v.reason}`)
    }
    return { manifest: v.manifest, snapshot: this.readSnapshot(kver) }
  }

  /**
   * K 治理状态机：DRAFT → IN_REVIEW → ISSUED（不可跳级/回退）。
   * ISSUED 须人工署名 issuedBy（agent/llm 拒），并把 index.activeVersion 指向该版本。
   */
  transition(
    ref: string,
    to: KnowledgeVersionStatus,
    opts: { issuedBy?: string; note?: string } = {},
  ): KnowledgeVersionManifest {
    const kver = this.resolveVersionRef(ref)
    const manifest = this.readManifest(kver)
    const from = manifest.status
    const fromIdx = K_STATUS_ORDER.indexOf(from)
    const toIdx = K_STATUS_ORDER.indexOf(to)
    if (fromIdx < 0 || toIdx < 0) {
      throw new KStoreError('K_BAD_STATUS', `unknown K version status target ${String(to)}`)
    }
    if (toIdx <= fromIdx) {
      throw new KStoreError(
        'K_BAD_TRANSITION',
        `cannot transition ${from} → ${to} (state machine is DRAFT → IN_REVIEW → ISSUED)`,
      )
    }
    if (toIdx - fromIdx > 1) {
      throw new KStoreError('K_BAD_TRANSITION', `cannot skip states: ${from} → ${to}`)
    }
    const at = nowIso()
    const by = typeof opts.issuedBy === 'string' ? opts.issuedBy.trim() : ''
    const note = typeof opts.note === 'string' && opts.note !== '' ? opts.note : undefined
    if (to === 'ISSUED') {
      if (by === '') throw new KStoreError('K_ISSUE_REQUIRES_HUMAN', 'K version issue requires issuedBy (human)')
      if (NON_HUMAN_ISSUER.test(by)) {
        throw new KStoreError('K_ISSUE_REQUIRES_HUMAN', 'agent/LLM may not issue a K version')
      }
      manifest.issuedAt = at
      manifest.issuedBy = by
    }
    manifest.status = to
    manifest.transitions.push({
      from,
      to,
      at,
      ...(by !== '' ? { by } : {}),
      ...(note !== undefined ? { note } : {}),
    })
    if (note !== undefined) manifest.note = note
    writeFileSync(join(this.versionsDir, kver, K_VERSION_FILES.manifest), dumpYaml(manifest), 'utf8')
    if (to === 'ISSUED') {
      const idx = this.loadIndex()
      idx.activeVersion = kver
      this.saveIndex(idx)
    }
    return manifest
  }

  private allocateSeq(): number {
    const idx = this.loadIndex()
    const maxSeq = this.listVersions().reduce((m, v) => Math.max(m, v.seq), 0)
    return Math.max(idx.nextSeq, maxSeq + 1, 1)
  }

  private writeNewVersion(args: {
    seq: number
    snapshot: KnowledgeSnapshot
    parent: string | null
    createdBy?: string
    appliedDrafts: string[]
  }): KnowledgeVersionManifest {
    const kver = `k-${args.seq}`
    const dir = join(this.versionsDir, kver)
    if (existsSync(dir)) {
      throw new KStoreError('K_VERSION_EXISTS', `K version ${kver} already exists`)
    }
    const texts: Record<string, string> = {
      [K_VERSION_FILES.objects]: dumpYaml({ kind: 'KnowledgeObjects', objects: args.snapshot.objects }),
      [K_VERSION_FILES.relations]: dumpYaml({
        kind: 'KnowledgeRelations',
        relations: args.snapshot.relations,
      }),
      [K_VERSION_FILES.terms]: dumpYaml({ kind: 'KnowledgeTerms', terms: args.snapshot.terms }),
      [K_VERSION_FILES.dicts]: dumpYaml({ kind: 'KnowledgeDicts', dicts: args.snapshot.dicts }),
      [K_VERSION_FILES.sources]: dumpYaml({ kind: 'KnowledgeSources', sources: args.snapshot.sources ?? [] }),
      [K_VERSION_FILES.rules]: dumpYaml({ kind: 'KnowledgeRules', rules: args.snapshot.rules ?? [] }),
      [K_VERSION_FILES.behaviors]: dumpYaml({ kind: 'KnowledgeBehaviors', behaviors: args.snapshot.behaviors ?? [] }),
    }
    mkdirSync(dir, { recursive: true })
    const sources: KnowledgeVersionSourceEntry[] = K_SOURCE_FILES.map((f) => ({
      path: f,
      sha256: sha256Hex(texts[f]),
    }))
    for (const s of sources) writeFileSync(join(dir, s.path), texts[s.path], 'utf8')
    const manifest: KnowledgeVersionManifest = {
      kind: 'KnowledgeVersionManifest',
      kver,
      seq: args.seq,
      namespace: this.namespace,
      status: 'DRAFT',
      createdAt: nowIso(),
      ...(typeof args.createdBy === 'string' && args.createdBy.trim() !== ''
        ? { createdBy: args.createdBy.trim() }
        : {}),
      parent: args.parent,
      contentDigest: contentDigestOf(sources),
      sources,
      transitions: [],
      ...(args.appliedDrafts.length > 0 ? { appliedDrafts: [...args.appliedDrafts] } : {}),
    }
    writeFileSync(join(dir, K_VERSION_FILES.manifest), dumpYaml(manifest), 'utf8')
    return manifest
  }

  /* ── K 草案队列（复用 knowledge.ts 队列语义） ──────────────────────────── */

  private loadQueue(): KDraftCandidate[] {
    if (!existsSync(this.queuePath)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.queuePath, 'utf8')) as unknown
      return Array.isArray(parsed) ? (parsed as KDraftCandidate[]) : []
    } catch {
      return []
    }
  }

  private saveQueue(queue: KDraftCandidate[]): void {
    writeFileSync(this.queuePath, `${JSON.stringify(queue, null, 2)}\n`, 'utf8')
  }

  addDraft(input: KDraftItem & { provenance?: DraftProvenance }): KDraftCandidate {
    if (!input || typeof input !== 'object') {
      throw new KStoreError('K_BAD_DRAFT', 'draft must be an object')
    }
    const tag = normalizeKTag(input.tag)
    assertKTargetKind(input.targetKind)
    const targetKind: KTargetKind = input.targetKind
    const idx = this.loadIndex()
    if (!idx.tags.some((t) => t.tag === tag)) {
      throw new KStoreError('K_TAG_UNREGISTERED', `knowledge tag not registered: ${tag}（先 registerTag）`)
    }
    if (!isPlainObject(input.payload)) {
      throw new KStoreError('K_BAD_DRAFT', 'draft invalid: bad payload')
    }
    const item: DraftItem = toDraftItem({
      targetKind,
      ...(input.op !== undefined ? { op: input.op } : {}),
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      name: input.name,
      payload: input.payload,
      confidence: input.confidence,
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
    })
    const bad = validateDraftItem(item)
    if (bad) throw new KStoreError('K_BAD_DRAFT', `draft invalid: ${bad}`)
    if (input.op === 'update' && input.targetKind === 'Attribute' && !item.targetId) {
      throw new KStoreError('K_BAD_DRAFT', 'draft invalid: update requires targetId')
    }
    const queue = this.loadQueue()
    const key = kDraftKey({
      tag,
      targetKind: item.targetKind,
      ...(item.op !== undefined ? { op: item.op } : {}),
      ...(item.targetId !== undefined ? { targetId: item.targetId } : {}),
      name: item.name,
    })
    const sameKey = (c: KDraftCandidate): boolean =>
      kDraftKey({
        tag: c.tag,
        targetKind: c.targetKind,
        ...(c.op !== undefined ? { op: c.op } : {}),
        ...(c.targetId !== undefined ? { targetId: c.targetId } : {}),
        name: c.name,
        ...(c.sourceName !== undefined ? { sourceName: c.sourceName } : {}),
      }) === key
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
    const cand: KDraftCandidate = {
      ...item,
      targetKind,
      layer: 'O1',
      tag,
      id: kDraftCandidateId(retries === 0 ? key : `${key}|retry-${retries}`),
      sourceName: item.name,
      status: 'pending',
      forcedReview: item.confidence < 0.75,
      conclusionLike: isConclusionLike(item),
      provenance: input.provenance ?? {},
      createdAt: nowIso(),
    }
    queue.push(cand)
    this.saveQueue(queue)
    return cand
  }

  listCandidates(filter?: { tag?: string; status?: DraftStatus }): KDraftCandidate[] {
    const wantTag = filter?.tag !== undefined ? normalizeKTag(filter.tag) : undefined
    return this.loadQueue().filter(
      (c) => (!wantTag || c.tag === wantTag) && (!filter?.status || c.status === filter.status),
    )
  }

  getCandidate(id: string): KDraftCandidate {
    const c = this.loadQueue().find((x) => x.id === id)
    if (!c) throw new KStoreError('K_CANDIDATE_NOT_FOUND', `K candidate ${id} not found`)
    return c
  }

  /** 批准前编辑（仅 pending；改名同步 payload.name；改置信度/内容重算门禁标记）。 */
  updateCandidate(
    id: string,
    patch: { name?: string; payload?: Record<string, unknown>; rationale?: string; confidence?: number },
  ): KDraftCandidate {
    const queue = this.loadQueue()
    const c = queue.find((x) => x.id === id)
    if (!c) throw new KStoreError('K_CANDIDATE_NOT_FOUND', `K candidate ${id} not found`)
    if (c.status !== 'pending') {
      throw new KStoreError('K_CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
    }
    const next: KDraftCandidate = { ...c }
    if (patch.payload !== undefined) {
      if (!isPlainObject(patch.payload)) throw new KStoreError('K_BAD_DRAFT', 'payload must be an object')
      next.payload = patch.payload as Record<string, JsonValue>
    }
    if (patch.name !== undefined) {
      const explicitName =
        patch.payload !== undefined && Object.prototype.hasOwnProperty.call(patch.payload, 'name')
      const pay = next.payload
      if (
        !explicitName
        && pay
        && typeof pay === 'object'
        && (pay as Record<string, unknown>)['name'] === c.name
      ) {
        next.payload = { ...(pay as Record<string, unknown>), name: patch.name }
      }
      next.name = patch.name
    }
    if (patch.rationale !== undefined) next.rationale = patch.rationale
    if (patch.confidence !== undefined) {
      if (!Number.isFinite(patch.confidence) || patch.confidence < 0 || patch.confidence > 1) {
        throw new KStoreError('BAD_CONFIDENCE', 'confidence must be a number in [0,1]')
      }
      next.confidence = patch.confidence
    }
    const bad = validateDraftItem(
      toDraftItem({
        targetKind: next.targetKind,
        ...(next.op !== undefined ? { op: next.op } : {}),
        ...(next.targetId !== undefined ? { targetId: next.targetId } : {}),
        name: next.name,
        payload: next.payload,
        confidence: next.confidence,
        ...(next.rationale !== undefined ? { rationale: next.rationale } : {}),
      }),
    )
    if (bad) throw new KStoreError('K_BAD_DRAFT', `draft invalid after edit: ${bad}`)
    next.forcedReview = next.confidence < 0.75
    next.conclusionLike = isConclusionLike(next)
    Object.assign(c, next)
    this.saveQueue(queue)
    return c
  }

  reviewCandidate(
    id: string,
    action: 'approve' | 'reject' | 'merge',
    opts: { mergeIntoName?: string; reviewedBy?: string; approvalDigest?: string } = {},
  ): KDraftCandidate {
    const queue = this.loadQueue()
    const c = queue.find((x) => x.id === id)
    if (!c) throw new KStoreError('K_CANDIDATE_NOT_FOUND', `K candidate ${id} not found`)
    if (action === 'approve') {
      if (c.status !== 'pending') {
        throw new KStoreError('K_CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      if (c.conclusionLike) {
        throw new KStoreError(
          'CONCLUSION_BLOCKED',
          '结论性表述禁止进入知识本体（K 层无红线载体；红线仍只落业务包场景 forbiddenPhrases）',
        )
      }
      c.status = 'approved'
    } else if (action === 'reject') {
      if (c.status === 'merged') {
        throw new KStoreError('K_CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      if (c.status === 'approved' && c.reviewedBy !== undefined) {
        c.approvedBy = c.reviewedBy
        c.approvedAt = c.reviewedAt
      }
      c.status = 'rejected'
    } else {
      if (c.status !== 'pending') {
        throw new KStoreError('K_CANDIDATE_FINALIZED', `candidate ${id} already ${c.status}`)
      }
      if (!opts.mergeIntoName) {
        throw new KStoreError('MERGE_TARGET_REQUIRED', 'merge requires mergeIntoName')
      }
      c.status = 'merged'
      c.payload = { ...c.payload, mergeInto: opts.mergeIntoName }
    }
    if (opts.reviewedBy !== undefined) c.reviewedBy = String(opts.reviewedBy)
    if (opts.approvalDigest !== undefined) c.approvalDigest = String(opts.approvalDigest)
    c.reviewedAt = nowIso()
    this.saveQueue(queue)
    return c
  }

  /* ── 物化（approved → 新 K 版本；不可变快照） ─────────────────────────── */

  previewMaterialize(ids: string[]): KMaterializePreviewItem[] {
    const queue = this.loadQueue()
    const latest = this.latestManifest()
    let current: KnowledgeSnapshot = latest ? this.getVersion(latest.kver).snapshot : emptySnapshot()
    const tags = new Set(this.loadIndex().tags.map((t) => t.tag))
    const out: KMaterializePreviewItem[] = []
    for (const id of ids) {
      const c = queue.find((x) => x.id === id)
      if (!c) {
        out.push({ id, ok: false, error: `candidate ${id} not found`, targetKind: '-', name: '-', summary: '' })
        continue
      }
      try {
        const next = structuredClone(current)
        applyKDraftToSnapshot(next, c, tags)
        const issues = validateKnowledgeSnapshot(next, tags)
        if (issues.length > 0) {
          out.push({
            id,
            ok: false,
            error: issues.map((i) => `${i.code}@${i.where}: ${i.message}`).join('; '),
            targetKind: c.targetKind,
            name: c.name,
            summary: '',
          })
          continue
        }
        const delta = diffSnapshots(current, next)
        current = next
        const summary = c.targetKind === 'Attribute' ? `属性「${c.name}」→ ${delta.summary}` : delta.summary
        out.push({ id, ok: true, targetKind: c.targetKind, name: c.name, element: delta.element, summary })
      } catch (e) {
        out.push({
          id,
          ok: false,
          error: e instanceof KStoreError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e),
          targetKind: c.targetKind,
          name: c.name,
          summary: '',
        })
      }
    }
    return out
  }

  /**
   * 将 approved 的 K 草案物化为新的不可变 K 版本（只追加；ISSUED 旧版本不受影响）。
   * 每条候选独立应用+校验：失败进 skipped（候选保持 approved 可修复重试）。
   */
  materialize(ids: string[], opts: { createdBy?: string } = {}): KMaterializeResult {
    const queue = this.loadQueue()
    const tags = new Set(this.loadIndex().tags.map((t) => t.tag))
    const targets = ids.map((id) => {
      const c = queue.find((x) => x.id === id)
      if (!c) throw new KStoreError('K_CANDIDATE_NOT_FOUND', `K candidate ${id} not found`)
      return c
    })
    const applied: string[] = []
    const skipped: Array<{ id: string; reason: string }> = []
    const latest = this.latestManifest()
    let snapshot: KnowledgeSnapshot = latest ? this.getVersion(latest.kver).snapshot : emptySnapshot()
    let appliedAs = new Map<string, string>()
    for (const c of targets) {
      if (c.status !== 'approved') {
        skipped.push({ id: c.id, reason: `status=${c.status}，未经人审批准不得物化` })
        continue
      }
      const next = structuredClone(snapshot)
      try {
        const elementId = applyKDraftToSnapshot(next, c, tags)
        const issues = validateKnowledgeSnapshot(next, tags)
        if (issues.length > 0) {
          skipped.push({
            id: c.id,
            reason: issues.map((i) => `${i.code}@${i.where}: ${i.message}`).join('; '),
          })
          continue
        }
        snapshot = next
        appliedAs.set(c.id, elementId)
        applied.push(c.id)
      } catch (e) {
        skipped.push({
          id: c.id,
          reason: e instanceof KStoreError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e),
        })
      }
    }
    if (applied.length === 0) {
      return { applied, skipped, version: null }
    }
    const seq = this.allocateSeq()
    const manifest = this.writeNewVersion({
      seq,
      snapshot,
      parent: latest?.kver ?? null,
      ...(opts.createdBy !== undefined ? { createdBy: opts.createdBy } : {}),
      appliedDrafts: applied,
    })
    for (const c of queue) {
      if (!applied.includes(c.id)) continue
      c.status = 'merged'
      const elementId = appliedAs.get(c.id)
      if (elementId !== undefined) c.appliedAs = elementId
      c.appliedIn = manifest.kver
    }
    this.saveQueue(queue)
    const idx = this.loadIndex()
    idx.nextSeq = seq + 1
    this.saveIndex(idx)
    return { applied, skipped, version: manifest }
  }

  /**
   * 由（迁移/变换后的）快照直接创建新 DRAFT K 版本（批 5 migrate-k2 用）。
   * 先过 validateKnowledgeSnapshot 全量闸；不自动签发——ISSUED 仍走 transition 人工署名。
   */
  createVersionFromSnapshot(
    snapshot: KnowledgeSnapshot,
    opts: { createdBy?: string; note?: string } = {},
  ): KnowledgeVersionManifest {
    const tags = new Set(this.loadIndex().tags.map((t) => t.tag))
    const issues = validateKnowledgeSnapshot(snapshot, tags)
    if (issues.length > 0) {
      throw new KStoreError(
        'K_SNAPSHOT_INVALID',
        issues.map((i) => `${i.code}@${i.where}: ${i.message}`).join('; '),
      )
    }
    const latest = this.latestManifest()
    const seq = this.allocateSeq()
    const manifest = this.writeNewVersion({
      seq,
      snapshot,
      parent: latest?.kver ?? null,
      ...(opts.createdBy !== undefined ? { createdBy: opts.createdBy } : {}),
      appliedDrafts: [],
    })
    // 与 materialize 路径同口径：推进 nextSeq（评审 nit）
    const idx = this.loadIndex()
    if (seq + 1 > idx.nextSeq) {
      idx.nextSeq = seq + 1
      this.saveIndex(idx)
    }
    if (opts.note !== undefined && opts.note !== '') {
      manifest.note = opts.note
      writeFileSync(join(this.versionsDir, manifest.kver, K_VERSION_FILES.manifest), dumpYaml(manifest), 'utf8')
    }
    return manifest
  }
}

/** 供单测/工具面构造空快照使用。 */
export function emptyKnowledgeSnapshot(): KnowledgeSnapshot {
  return emptySnapshot()
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 批 5 ID 全量统一：K 快照迁移工具（纯函数）+ DRAFT 版本创建
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * 把 K 快照内 OBJ-/REL- 前缀整体重命名为 KOBJ-/R-（类型判定指引示例 KOBJ-ARC-PERSON / R-ARC-…）。
 * 覆盖 id、关系 from/to、refObject 及任意字符串字段内的 ID token；
 * 前置非字母判定防误伤（KOBJ- 不会被二次改写；CORREL- 等词中片段不命中）——幂等。
 */
export function renameKSnapshotIds(snapshot: KnowledgeSnapshot): KnowledgeSnapshot {
  const rename = (s: string): string =>
    s.replace(/(^|[^A-Za-z])OBJ-/g, '$1KOBJ-').replace(/(^|[^A-Za-z])REL-/g, '$1R-')
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return rename(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)]),
      )
    }
    return v
  }
  return walk(structuredClone(snapshot)) as KnowledgeSnapshot
}

/**
 * 为 K 快照登记来源锚点并回填 sourceRef（指引 §五：实体/属性/关系须命中已登记锚点）。
 * `objectAnchors` 以旧 id（OBJ-*）为键（迁移在 rename 之前/之后均可——此处按 KOBJ 反推旧 id）；
 * 属性缺省继承对象锚点（对象级粗粒度默认，人审可再细化），关系取 from 端对象锚点。
 */
export function applyKSourceAnchors(
  snapshot: KnowledgeSnapshot,
  anchors: readonly KnowledgeSource[],
  objectAnchors: Readonly<Record<string, string>>,
): KnowledgeSnapshot {
  const next = structuredClone(snapshot)
  const anchorIds = new Set(anchors.map((a) => a.id))
  next.sources = [...(next.sources ?? []).filter((s) => !anchorIds.has(s.id)), ...structuredClone([...anchors])]
  const anchorOf = (id: string): string | undefined => objectAnchors[id.replace(/^(KOBJ|R)-/, (m) => (m === 'KOBJ-' ? 'OBJ-' : 'REL-'))]
  for (const o of next.objects) {
    const anchor = anchorOf(o.id)
    if (anchor === undefined) continue
    o.sourceRef = anchor
    for (const a of o.attributes ?? []) {
      if (a.sourceRef === undefined) a.sourceRef = anchor
    }
  }
  for (const r of next.relations) {
    const anchor = anchorOf(r.from)
    if (anchor === undefined) continue
    r.sourceRef = anchor
    // 关系属性同口径继承关系级锚点（评审 P2：43 条关系属性此前漏回填）
    for (const a of r.attributes ?? []) {
      if (a.sourceRef === undefined) a.sourceRef = anchor
    }
  }
  return next
}
