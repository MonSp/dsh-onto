/**
 * B 层 → K 层绑定解析（ontology-three-layer P2）：package.yaml knowledgeRef 的双解析兼容。
 *
 * - **先包内后 K**：包内 O1（对象/关系/字典）优先；K 快照补齐包内缺失的 ID。
 * - **双算比对**：同 ID 两边都有时比对内容摘要——一致计 identical，不一致计 conflicts（校验上墙）。
 * - **回滚策略**：K 层不可用/版本缺失/快照篡改时返回 ok:false，调用方回退包内解析（不中断旧路径）；
 *   校验另报 error、派生 manifest / loadgate 做跨层指纹校验（fail-closed）。
 *
 * 本模块只依赖 fs/path/crypto/yamlio/types（不引 store/kstore，避免与 loadPackage 形成环）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { extractIdRefs } from './ids.js'
import type {
  KnowledgeBindingInfo,
  KnowledgeDualConflict,
  KnowledgeDualReport,
  KnowledgeRef,
  KnowledgeResolution,
  KnowledgeRule,
  KnowledgeSnapshot,
  KnowledgeSource,
  KnowledgeTerm,
  KnowledgeVersionManifest,
  KnowledgeBehavior,
  O1Dictionary,
  O1ObjectType,
  O1RelationType,
  PackageMeta,
} from './types.js'
import { K_VERSION_FILES, K_SOURCE_FILES } from './types.js'
import { loadYaml } from './yamlio.js'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 稳定 JSON（键排序、忽略 undefined）：元素内容摘要的确定性口径。 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 元素内容摘要（比对口径：剥除包装字段 kind，键序稳定）。 */
export function elementContentDigest(el: unknown): string {
  // 字典从包内单文件加载会带包装字段 kind（O1Dictionary），K 快照不保留包装键——比对时剥除顶层 kind
  if (isPlainObject(el)) {
    const { kind: _kind, ...rest } = el as Record<string, unknown>
    return sha256Hex(stableJson(rest))
  }
  return sha256Hex(stableJson(el))
}

/**
 * 从包版本目录反推 K 索引目录（`<dataRoot>/knowledge`）：
 * 1. `<wsRoot>/knowledge`（core/CLI/测试布局：wsRoot/packages/<name>/<version>）；
 * 2. `<dirname(wsRoot)>/knowledge`（host profile 布局：dataDir/workspace/packages/... 而 K 在 dataDir/knowledge）。
 * 找不到返回 null（不创建任何目录）。
 */
export function findKnowledgeRoot(versionDir: string): string | null {
  const dir = resolve(versionDir)
  const wsRoot = resolve(dir, '..', '..', '..')
  const candidates = [join(wsRoot, 'knowledge')]
  const parent = dirname(wsRoot)
  if (parent !== wsRoot) candidates.push(join(parent, 'knowledge'))
  for (const c of candidates) {
    if (existsSync(join(c, 'index.yaml')) || existsSync(join(c, 'versions'))) return c
  }
  return null
}

interface KIndexDoc {
  namespace: string
  activeVersion: string | null
}

function readKIndex(kroot: string): KIndexDoc | null {
  const p = join(kroot, 'index.yaml')
  if (!existsSync(p)) return null
  try {
    const doc = loadYaml(readFileSync(p, 'utf8'))
    if (!isPlainObject(doc)) return null
    return {
      namespace: typeof doc['namespace'] === 'string' && doc['namespace'] !== '' ? doc['namespace'] : 'default',
      activeVersion:
        typeof doc['activeVersion'] === 'string' && doc['activeVersion'] !== '' ? doc['activeVersion'] : null,
    }
  } catch {
    return null
  }
}

function readManifestDoc(path: string): KnowledgeVersionManifest | null {
  if (!existsSync(path)) return null
  try {
    const doc = loadYaml(readFileSync(path, 'utf8'))
    if (
      !isPlainObject(doc)
      || doc['kind'] !== 'KnowledgeVersionManifest'
      || typeof doc['kver'] !== 'string'
      || typeof doc['seq'] !== 'number'
      || typeof doc['contentDigest'] !== 'string'
      || !Array.isArray(doc['sources'])
      || (doc['status'] !== 'DRAFT' && doc['status'] !== 'IN_REVIEW' && doc['status'] !== 'ISSUED')
    ) {
      return null
    }
    return doc as unknown as KnowledgeVersionManifest
  } catch {
    return null
  }
}

function readKVersionSnapshot(vdir: string): KnowledgeSnapshot {
  const readArr = <T>(file: string, key: string): T[] => {
    const p = join(vdir, file)
    if (!existsSync(p)) return []
    try {
      const doc = loadYaml(readFileSync(p, 'utf8'))
      if (!isPlainObject(doc)) return []
      const arr = doc[key]
      return Array.isArray(arr) ? (arr as T[]) : []
    } catch {
      return []
    }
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

/**
 * 解析 package.yaml 的 knowledgeRef 并校验 K 快照完整性（内容指纹/源文件指纹/命名空间）。
 * 返回 null 表示包未声明 knowledgeRef；ok:false 时调用方回退包内解析。
 */
export function resolveKnowledgeBinding(
  versionDir: string,
  meta: Pick<PackageMeta, 'knowledgeRef'>,
  opts: { knowledgeRoot?: string } = {},
): KnowledgeResolution | null {
  const rawRef = meta.knowledgeRef as unknown
  if (rawRef === undefined) return null
  if (
    !isPlainObject(rawRef)
    || typeof rawRef['version'] !== 'string'
    || rawRef['version'].trim() === ''
    || (rawRef['namespace'] !== undefined && (typeof rawRef['namespace'] !== 'string' || rawRef['namespace'].trim() === ''))
  ) {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_INVALID',
      reason: 'knowledgeRef 须为 { version: "kver:<…>", namespace?: string }',
    }
  }
  const kref = rawRef as unknown as KnowledgeRef
  const kroot = opts.knowledgeRoot ?? findKnowledgeRoot(versionDir)
  if (kroot === null) {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_UNRESOLVED',
      reason: `未找到 K 索引（knowledge/index.yaml；引用 ${kref.version}）`,
    }
  }
  const index = readKIndex(kroot)
  if (index === null) {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_UNRESOLVED',
      reason: 'K 索引不可读（knowledge/index.yaml）',
    }
  }
  const versionsDir = join(kroot, 'versions')
  const versionDirs = existsSync(versionsDir)
    ? readdirSync(versionsDir).filter((n) => /^k-\d+$/.test(n)).sort()
    : []

  const body = kref.version.trim().startsWith('kver:')
    ? kref.version.trim().slice('kver:'.length).trim()
    : kref.version.trim()
  let kver: string | null = null
  if (/^k-\d+$/.test(body)) {
    kver = body
  } else if (/^\d+$/.test(body)) {
    kver = `k-${Number(body)}`
  } else if (/^[0-9a-f]{64}$/.test(body)) {
    for (const name of versionDirs) {
      const m = readManifestDoc(join(versionsDir, name, K_VERSION_FILES.manifest))
      if (m !== null && m.contentDigest === body) {
        kver = m.kver
        break
      }
    }
    if (kver === null) {
      return {
        ok: false,
        code: 'KNOWLEDGE_REF_UNRESOLVED',
        reason: `未找到内容摘要对应的 K 版本: ${body.slice(0, 12)}…`,
      }
    }
  } else {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_INVALID',
      reason: `kver 引用语法非法（须 kver:<seq|digest> / k-<seq> / <seq> / 64hex）: ${kref.version}`,
    }
  }
  if (!/^k-\d+$/.test(kver) || !versionDirs.includes(kver)) {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_UNRESOLVED',
      reason: `K 版本不存在: ${kref.version}`,
    }
  }
  const vdir = join(versionsDir, kver)
  const manifest = readManifestDoc(join(vdir, K_VERSION_FILES.manifest))
  if (manifest === null) {
    return {
      ok: false,
      code: 'K_VERSION_DRIFT',
      reason: `K 版本 manifest 不可读或损坏: ${kver}`,
    }
  }
  // 快照完整性（同 KStore.verifyVersion 口径，批 1 声明式）：
  // manifest.sources 是版本内容权威声明（4 源旧版本 / 7 源新版本均按声明校验），
  // K_SOURCE_FILES 是允许集；磁盘上允许集内但未声明的源文件 = 漂移。
  const declaredPaths = new Set(manifest.sources.map((s) => s.path))
  // 评审 P1：基础四源必备 + 禁重复 path（防 manifest 自证删源）
  if (declaredPaths.size !== manifest.sources.length) {
    return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照 manifest 源清单存在重复 path: ${kver}` }
  }
  for (const f of [K_VERSION_FILES.objects, K_VERSION_FILES.relations, K_VERSION_FILES.terms, K_VERSION_FILES.dicts]) {
    if (!declaredPaths.has(f)) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照缺基础源声明: ${kver}/${f}` }
    }
  }
  for (const s of manifest.sources) {
    if (!(K_SOURCE_FILES as readonly string[]).includes(s.path)) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照声明了允许集外源文件: ${kver}/${s.path}` }
    }
    const p = join(vdir, s.path)
    if (!existsSync(p)) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照缺少源文件: ${kver}/${s.path}` }
    }
    let sha: string
    try {
      sha = sha256Hex(readFileSync(p, 'utf8'))
    } catch {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照源文件不可读: ${kver}/${s.path}` }
    }
    if (sha !== s.sha256) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照源指纹不符: ${kver}/${s.path}` }
    }
  }
  for (const f of K_SOURCE_FILES) {
    if (!declaredPaths.has(f) && existsSync(join(vdir, f))) {
      return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照存在未声明源文件: ${kver}/${f}` }
    }
  }
  const digest = sha256Hex(manifest.sources.map((s) => `${s.path}:${s.sha256}`).join('\n'))
  if (digest !== manifest.contentDigest) {
    return { ok: false, code: 'K_VERSION_DRIFT', reason: `K 快照内容摘要不符: ${kver}` }
  }
  const namespace = manifest.namespace !== undefined && manifest.namespace !== '' ? manifest.namespace : index.namespace
  if (kref.namespace !== undefined && kref.namespace !== namespace) {
    return {
      ok: false,
      code: 'KNOWLEDGE_REF_INVALID',
      reason: `knowledgeRef.namespace（${kref.namespace}）与 K 版本命名空间（${namespace}）不一致`,
    }
  }
  const binding: KnowledgeBindingInfo = {
    version: kref.version,
    kver,
    namespace,
    contentDigest: manifest.contentDigest,
    status: manifest.status,
  }
  return { ok: true, binding, snapshot: readKVersionSnapshot(vdir) }
}

/**
 * 引用闭包（P4 多域 K 收口）：包只消费**它引用**的 K 元素——
 * 种子 = 包内容里的 ID 引用 ∩ K 快照；再沿 K 元素自身引用传递
 * （对象属性 enumValuesRef/refObject/值对象字段 → 字典/对象；关系端点 → 对象）。
 * 未被引用的 K 元素不进合并视图（租户 K 是共享命名空间，包视图不倾倒全域知识）。
 */
export function pullKnowledgeClosure(seeds: Iterable<string>, snapshot: KnowledgeSnapshot): Set<string> {
  const objects = new Map(snapshot.objects.map((o) => [o.id, o]))
  const relations = new Map(snapshot.relations.map((r) => [r.id, r]))
  const leafIds = new Set<string>([...snapshot.dicts.map((d) => d.id), ...snapshot.terms.map((t) => t.id)])
  const pulled = new Set<string>()
  const queue: string[] = [...seeds]
  const attrRefs = (attrs: readonly { enumValuesRef?: string; refObject?: string }[] | undefined): void => {
    for (const a of attrs ?? []) {
      if (a.enumValuesRef !== undefined) queue.push(a.enumValuesRef)
      if (a.refObject !== undefined) queue.push(a.refObject)
    }
  }
  while (queue.length > 0) {
    const id = queue.pop() as string
    if (pulled.has(id)) continue
    const o = objects.get(id)
    if (o !== undefined) {
      pulled.add(id)
      attrRefs(o.attributes)
      for (const vo of o.valueObjects ?? []) attrRefs(vo.attributes)
      continue
    }
    const r = relations.get(id)
    if (r !== undefined) {
      pulled.add(id)
      queue.push(r.from, r.to)
      attrRefs(r.attributes)
      continue
    }
    if (leafIds.has(id)) pulled.add(id)
    // 非 K 元素（RULE-/SCN-/BHV- 等）忽略：种子可能来自包业务层引用
  }
  return pulled
}

/** 从包内容（含本地 O1）抽取可能指向 K 的 ID 引用种子。 */
export function knowledgeSeedIdsOf(content: unknown): string[] {
  try {
    return extractIdRefs(JSON.stringify(content) ?? '')
  } catch {
    return []
  }
}

/** 双算比对：包内本地 O1 与 K 快照逐 ID 比对（同 ID 比内容摘要；不一致进 conflicts）。 */
export function buildKnowledgeDualReport(
  local: { objects: O1ObjectType[]; relations: O1RelationType[]; dictionaries: O1Dictionary[] },
  snapshot: KnowledgeSnapshot,
  pulled?: ReadonlySet<string>,
): KnowledgeDualReport {
  const report: KnowledgeDualReport = {
    local: { objects: local.objects.map((o) => o.id), relations: local.relations.map((r) => r.id), dictionaries: local.dictionaries.map((d) => d.id) },
    fromKnowledge: { objects: [], relations: [], dictionaries: [] },
    identical: [],
    conflicts: [],
    linked: [],
  }
  const includeFromK = (id: string): boolean => pulled === undefined || pulled.has(id)
  const compare = (
    kind: KnowledgeDualConflict['kind'],
    localEls: readonly unknown[],
    kEls: readonly unknown[],
    fromKey: 'objects' | 'relations' | 'dictionaries',
  ): void => {
    const localById = new Map<string, unknown>()
    const localByLink = new Map<string, unknown>()
    for (const el of localEls) {
      const id = (el as { id?: string }).id
      if (typeof id === 'string') localById.set(id, el)
      // 批 5：元素级 knowledgeRef 链接配对（KOBJ/R 世界）；无链接维持同 id 配对（k-1 兼容）
      const kref = (el as { knowledgeRef?: string }).knowledgeRef
      if (typeof kref === 'string' && kref !== '') localByLink.set(kref, el)
    }
    const kIds = new Set<string>()
    for (const el of kEls) {
      const id = (el as { id?: string }).id
      if (typeof id !== 'string') continue
      kIds.add(id)
      const viaId = localById.get(id)
      const localEl = viaId ?? localByLink.get(id)
      if (localEl === undefined) {
        if (includeFromK(id)) report.fromKnowledge[fromKey].push(id)
        continue
      }
      if (viaId === undefined) {
        // 纯链接配对（B knowledgeRef → K 新 id）：链接即消费，不做全文摘要比对
        report.linked?.push(id)
        continue
      }
      const pd = elementContentDigest(localEl)
      const kd = elementContentDigest(el)
      if (pd === kd) {
        report.identical.push(id)
      } else {
        report.conflicts.push({ id, kind, packageDigest: pd, knowledgeDigest: kd })
      }
    }
  }
  compare('object', local.objects, snapshot.objects, 'objects')
  compare('relation', local.relations, snapshot.relations, 'relations')
  compare('dictionary', local.dictionaries, snapshot.dicts, 'dictionaries')
  return report
}

/**
 * 先包内后 K 合并 O1（包内元素保持原顺序在前，K 补齐引用闭包内缺失的 ID）。
 * `pulled` 缺省 = K 全量（旧行为；调用方应传 pullKnowledgeClosure 结果收口跨域泄漏）。
 */
export function mergeKnowledgeO1(
  local: { objects: O1ObjectType[]; relations: O1RelationType[]; dictionaries: O1Dictionary[] },
  snapshot: KnowledgeSnapshot,
  pulled?: ReadonlySet<string>,
): { objects: O1ObjectType[]; relations: O1RelationType[]; dictionaries: O1Dictionary[] } {
  const lObj = new Set(local.objects.map((o) => o.id))
  const lRel = new Set(local.relations.map((r) => r.id))
  const lDict = new Set(local.dictionaries.map((d) => d.id))
  // 批 5：被本地元素 knowledgeRef 链接的 K 元素不再作为「缺失补齐」注入（链接即消费，防双对象）
  const linked = new Set<string>()
  for (const el of [...local.objects, ...local.relations]) {
    const kref = (el as { knowledgeRef?: string }).knowledgeRef
    if (typeof kref === 'string' && kref !== '') linked.add(kref)
  }
  const want = (id: string): boolean => pulled === undefined || pulled.has(id)
  return {
    objects: [...local.objects, ...snapshot.objects.filter((o) => !lObj.has(o.id) && !linked.has(o.id) && want(o.id))],
    relations: [...local.relations, ...snapshot.relations.filter((r) => !lRel.has(r.id) && !linked.has(r.id) && want(r.id))],
    dictionaries: [...local.dictionaries, ...snapshot.dicts.filter((d) => !lDict.has(d.id) && want(d.id))],
  }
}

/** 快照来自 K 的 ID 集合（供合并后模型过滤 K 元素引用告警，避免把共享知识记成 B 的未引用）。 */
export function knowledgeFromIds(dual: KnowledgeDualReport | null): Set<string> {
  const out = new Set<string>()
  if (dual === null) return out
  for (const id of dual.fromKnowledge.objects) out.add(id)
  for (const id of dual.fromKnowledge.relations) out.add(id)
  for (const id of dual.fromKnowledge.dictionaries) out.add(id)
  return out
}

/* ── 归档随行（三层本体收口：绑定包的 JSON 归档携带 K 快照，导出/导入自包含） ── */

/** 读某 K 版本全部文本文件（manifest + manifest.sources 声明的全部源；4 源/7 源版本均覆盖）。
 * kver 非法、声明越界或缺文件返回 null。 */
export function readKVersionTexts(kroot: string, kver: string): Record<string, string> | null {
  if (!/^k-\d+$/.test(kver)) return null
  const vdir = join(kroot, 'versions', kver)
  const m = readManifestDoc(join(vdir, K_VERSION_FILES.manifest))
  if (m === null) return null
  const allowed = new Set<string>([K_VERSION_FILES.manifest, ...K_SOURCE_FILES])
  const out: Record<string, string> = {}
  for (const f of [K_VERSION_FILES.manifest, ...m.sources.map((s) => s.path)]) {
    if (!allowed.has(f)) return null
    const p = join(vdir, f)
    if (!existsSync(p)) return null
    out[f] = readFileSync(p, 'utf8')
  }
  return out
}

/** 读 K 索引原文（归档随行导出用）；不存在返回 null。 */
export function readKIndexText(kroot: string): string | null {
  const p = join(kroot, 'index.yaml')
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}
