/**
 * 业务本体包的文件系统存储与签发状态机（规范 §3.4 / §6）。
 *
 * 工作区布局：
 *   <workspace>/packages/<name>/<version>/
 *     package.yaml
 *     o1-objects/{object-types.yaml,relation-types.yaml,dictionaries/*.yaml}
 *     o2-behavior-rules/{behavior-types.yaml,rules/*.yaml,skill-templates/*.yaml}
 *     o3-scenarios/*.yaml
 *     bindings/{field-maps.yaml,api-sources.yaml,source-maps.yaml}
 *     fixtures/**          回放夹具（随包进派生指纹，api-to-plugin S2.5）
 *     derived/**            派生物（只读、可再生成）
 *     quality-report.json
 *
 * 状态机：DRAFT → IN_REVIEW → ISSUED。ISSUED 后源文件只读；
 * 要改须 fork 出新版本。签发端点仅人工调用（issuedBy 必填且不得为 agent/llm）。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  KnowledgeDualReport,
  KnowledgeRef,
  KnowledgeResolution,
  O1ApiSource,
  O1Dictionary,
  O1FieldMap,
  O1ObjectType,
  O1RelationType,
  O1SourceMap,
  O2BehaviorType,
  O2ExclusionRule,
  O2DerateRule,
  O2ScoreRule,
  O2SkillTemplate,
  O4AnalysisPlan,
  O5Query,
  O6Behavior,
  OntologyPackage,
  FeatureScaling,
  PackageDataSourceRef,
  PackageMeta,
  PackageStatus,
} from './types.js'
import { K_VERSION_FILES, K_SOURCE_FILES } from './types.js'
import { dumpYaml, loadYaml } from './yamlio.js'
import {
  buildKnowledgeDualReport,
  elementContentDigest,
  findKnowledgeRoot,
  knowledgeSeedIdsOf,
  mergeKnowledgeO1,
  pullKnowledgeClosure,
  readKIndexText,
  readKVersionTexts,
  resolveKnowledgeBinding,
} from './knowledge-ref.js'
import { OntoError } from './errors.js'

export class PackageStoreError extends OntoError {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = 'PackageStoreError'
  }
}

/**
 * 规范化路径：两侧必须同策略——对最近**存在**的祖先做 realpath（解析符号链接/junction），
 * 再把尚不存在的尾段按词法拼回。若 root 走 realpath 而目标直接 lexical resolve，
 * 数据目录经 junction 访问时 root 与目标落在不同命名空间，fresh 路径（create/fork
 * 新版本尚不存在）会被 isInsideDir 误判越界（round-13 major：junction 下误拒）。
 */
function canonPath(p: string): string {
  const abs = resolve(p)
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs // 已到根仍不可达（盘符根必存在，仅防御）
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/**
 * dir 必须严格落在 root 内（相对 root 有余段且首段非 `..`）；防 name/version 目录穿越。
 * 两侧经 canonPath 同策略规范化：workspace 内符号链接/junction 指向外部时拒绝
 * （逃逸目标不存在则解析最近存在祖先 + 词法尾段，与 root 侧口径一致）。
 */
export function isInsideDir(root: string, dir: string): boolean {
  const rel = relative(canonPath(root), canonPath(dir))
  if (rel === '' || isAbsolute(rel)) return false
  return rel.split(/[\\/]/)[0] !== '..'
}

/** 单段路径名校验：空/`.`/`..`/含分隔符均拒绝——防多级下钻与穿越（防逃出也防越界）。 */
function isPlainSegment(s: string): boolean {
  return s !== '' && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\')
}

/**
 * 归档/写源 rel 校验（importVersion 与 wire writeSource 同一口径）：
 * 绝对路径、盘符·ADS 冒号、空段/`.`/`..` 一律拒绝。
 * 冒号拒绝同时封死 NTFS ADS 隐藏流（`a:b.yaml` 落隐藏流，readdir/指纹双盲）。
 */
export function isSafeRelPath(rel: string): boolean {
  if (rel === '' || isAbsolute(rel)) return false
  return rel.split(/[\\/]/).every((s) => s.includes(':') ? false : isPlainSegment(s))
}

/** 源文件清单（派生 manifest 要登记指纹的全部源）。 */
export const SOURCE_FILE_LAYOUT = {
  meta: 'package.yaml',
  objectTypes: 'o1-objects/object-types.yaml',
  relationTypes: 'o1-objects/relation-types.yaml',
  dictionariesDir: 'o1-objects/dictionaries',
  behaviorTypes: 'o2-behavior-rules/behavior-types.yaml',
  scoreRules: 'o2-behavior-rules/rules/score-rules.yaml',
  exclusionRules: 'o2-behavior-rules/rules/exclusion-rules.yaml',
  derateRules: 'o2-behavior-rules/rules/derate-rules.yaml',
  featureScaling: 'o2-behavior-rules/feature-scaling.yaml',
  skillTemplatesDir: 'o2-behavior-rules/skill-templates',
  scenariosDir: 'o3-scenarios',
  // 类型判定指引新层（批 2/3/4 消费；目录缺失时 listSourceFiles 跳过，存量包零回归）
  analysisPlansDir: 'o4-analysis-plans',
  queriesDir: 'o5-queries',
  behaviorsDir: 'o6-behaviors',
  fieldMaps: 'bindings/field-maps.yaml',
  apiSources: 'bindings/api-sources.yaml',
  sourceMaps: 'bindings/source-maps.yaml',
  fixturesDir: 'fixtures',
} as const

export const DERIVED_DIR = 'derived'
export const QUALITY_REPORT_FILE = 'quality-report.json'

/* ═══════════════════════════════════════════════════════════════════════════
 * 低层读写
 * ═══════════════════════════════════════════════════════════════════════════ */

function readYamlFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  const text = readFileSync(path, 'utf8')
  const doc = loadYaml(text)
  if (doc === null || doc === undefined) return fallback
  return doc as T
}

function writeYamlFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, dumpYaml(value), 'utf8')
}

function listYamlFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort()
    .map((f) => join(dir, f))
}

/** 收集包版本目录下全部源文件的相对路径（排序稳定）。 */
export function listSourceFiles(versionDir: string): string[] {
  const rel: string[] = []
  const push = (p: string): void => {
    const full = join(versionDir, p)
    if (existsSync(full) && statSync(full).isFile()) rel.push(p)
  }
  push(SOURCE_FILE_LAYOUT.meta)
  push(SOURCE_FILE_LAYOUT.objectTypes)
  push(SOURCE_FILE_LAYOUT.relationTypes)
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.dictionariesDir))) {
    rel.push(`${SOURCE_FILE_LAYOUT.dictionariesDir}/${f.split(/[\\/]/).pop()}`)
  }
  push(SOURCE_FILE_LAYOUT.behaviorTypes)
  push(SOURCE_FILE_LAYOUT.scoreRules)
  push(SOURCE_FILE_LAYOUT.exclusionRules)
  // 批 4 新 O2 源入指纹（评审 P1：漏登记 = 改/删不触发 DERIVED_DRIFT；缺失文件 push 自动跳过，存量零漂移）
  push(SOURCE_FILE_LAYOUT.derateRules)
  push(SOURCE_FILE_LAYOUT.featureScaling)
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.skillTemplatesDir))) {
    rel.push(`${SOURCE_FILE_LAYOUT.skillTemplatesDir}/${f.split(/[\\/]/).pop()}`)
  }
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.scenariosDir))) {
    const base = f.split(/[\\/]/).pop() as string
    rel.push(`${SOURCE_FILE_LAYOUT.scenariosDir}/${base}`)
  }
  // O4/O5/O6 新层进指纹（缺目录跳过；出现文件即登记，防 DERIVED_DRIFT 漏检）
  for (const dir of [
    SOURCE_FILE_LAYOUT.analysisPlansDir,
    SOURCE_FILE_LAYOUT.queriesDir,
    SOURCE_FILE_LAYOUT.behaviorsDir,
  ]) {
    for (const f of listYamlFiles(join(versionDir, dir))) {
      rel.push(`${dir}/${f.split(/[\\/]/).pop()}`)
    }
  }
  push(SOURCE_FILE_LAYOUT.fieldMaps)
  push(SOURCE_FILE_LAYOUT.apiSources)
  push(SOURCE_FILE_LAYOUT.sourceMaps)
  // 回放夹具随包进指纹（api-to-plugin S2.5：冻结快照不被手改）；子目录递归
  const fixDir = join(versionDir, SOURCE_FILE_LAYOUT.fixturesDir)
  const walkFix = (base: string, prefix: string): void => {
    for (const name of readdirSync(base).sort()) {
      const full = join(base, name)
      const childRel = prefix === '' ? name : `${prefix}/${name}`
      if (statSync(full).isDirectory()) walkFix(full, childRel)
      else rel.push(`${SOURCE_FILE_LAYOUT.fixturesDir}/${childRel}`)
    }
  }
  if (existsSync(fixDir) && statSync(fixDir).isDirectory()) {
    walkFix(fixDir, '')
  }
  return rel
}

/** 读取单个源文件文本（相对版本目录）。读写成对围栏（tool-face-policy P2.1）：
 * rel 形态拒绝 + 落点 containment——manifest 等外部清单里的越界路径不读围栏外文件。 */
export function readSourceFile(versionDir: string, relPath: string): string {
  const full = join(versionDir, relPath)
  if (!isSafeRelPath(relPath) || !isInsideDir(versionDir, full)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', `invalid source path: ${relPath}`)
  }
  return readFileSync(full, 'utf8')
}

/** 写入单个源文件（带签发守卫）。 */
export function writeSourceFile(versionDir: string, relPath: string, text: string): void {
  assertWritable(versionDir)
  // 本体校验（tool-face-policy P2.1），与 importVersion 同一口径：
  // rel 形态拒绝 + 落点 containment（junction 子目录指外也不得写穿）。
  // 调用方不得自带路径口径；wire 层同口径校验保留为纵深防御。
  const full = join(versionDir, relPath)
  if (!isSafeRelPath(relPath) || !isInsideDir(versionDir, full)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', `invalid source path: ${relPath}`)
  }
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf8')
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 签发状态机守卫
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 读取包元数据（不加载全量模型）。 */
export function readPackageMeta(versionDir: string): PackageMeta {
  const doc = readYamlFile<Partial<PackageMeta>>(join(versionDir, SOURCE_FILE_LAYOUT.meta), {})
  if (!doc.name || !doc.version) {
    throw new PackageStoreError('PACKAGE_MALFORMED', 'missing package.yaml meta')
  }
  return {
    kind: 'BusinessOntologyPackage',
    name: doc.name,
    version: doc.version,
    domain: doc.domain ?? '',
    metaFrameworkVersion: doc.metaFrameworkVersion ?? '1.0',
    status: (doc.status as PackageStatus) ?? 'DRAFT',
    issueRecord: Array.isArray(doc.issueRecord) ? doc.issueRecord : [],
    externalRefs: Array.isArray(doc.externalRefs) ? doc.externalRefs : [],
    ...(doc.tenant ? { tenant: doc.tenant } : {}),
    ...(Array.isArray(doc.dataSources) ? { dataSources: doc.dataSources } : {}),
    ...(doc.knowledgeRef !== undefined ? { knowledgeRef: doc.knowledgeRef } : {}),
  }
}

/**
 * 回写 package.yaml：meta 平铺 + 保留已有顶层键（featureRecipes 等）。
 * transition/fork 只改状态位时不得丢掉 scenario-prep 包级字段。
 */
function writePackageYaml(versionDir: string, meta: PackageMeta, extra?: Record<string, unknown>): void {
  const existing = readYamlFile<Record<string, unknown>>(join(versionDir, SOURCE_FILE_LAYOUT.meta), {})
  const doc: Record<string, unknown> = { ...existing, ...meta }
  if (extra) Object.assign(doc, extra)
  // meta 已知键之外：featureRecipes 由 extra 或 existing 保留
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.meta), doc)
}

/** ISSUED 包只读守卫：任何源写入前调用。包尚不存在时视为可写（新建路径）。 */
export function assertWritable(versionDir: string): void {
  if (!existsSync(join(versionDir, SOURCE_FILE_LAYOUT.meta))) return
  const meta = readPackageMeta(versionDir)
  if (meta.status === 'ISSUED') {
    throw new PackageStoreError(
      'PACKAGE_READONLY',
      `package ${meta.name}@${meta.version} is ISSUED (read-only); fork a new version to edit`,
    )
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 包加载 / 保存
 * ═══════════════════════════════════════════════════════════════════════════ */

interface ObjectTypesDoc {
  objects?: O1ObjectType[]
}
interface RelationTypesDoc {
  relations?: O1RelationType[]
}
interface BehaviorsDoc {
  behaviors?: O2BehaviorType[]
}
interface ScoreRulesDoc {
  rules?: O2ScoreRule[]
}
interface ExclusionRulesDoc {
  rules?: O2ExclusionRule[]
}
interface SkillTemplatesDoc {
  templates?: O2SkillTemplate[]
  template?: O2SkillTemplate
}
interface ScenariosDoc {
  scenario?: unknown
}

/**
 * 场景卡键名归一：规范 §6.3 的 `output_contract`/`review_gate` 与
 * 内存模型的 `outputContract`/`reviewGate` 双向兼容。
 */
function normalizeScenario(raw: Record<string, unknown>): OntologyPackage['scenarios'][number] {
  const outputContract = (raw['outputContract'] ?? raw['output_contract'] ?? {
    mustInclude: [],
    forbiddenPhrases: [],
  }) as OntologyPackage['scenarios'][number]['outputContract']
  const reviewGate = (raw['reviewGate'] ?? raw['review_gate'] ?? {
    required: true,
    threshold: 0.75,
  }) as OntologyPackage['scenarios'][number]['reviewGate']
  return {
    id: String(raw['id'] ?? ''),
    name: String(raw['name'] ?? ''),
    goal: String(raw['goal'] ?? ''),
    boundary: String(raw['boundary'] ?? ''),
    inputs: (raw['inputs'] as OntologyPackage['scenarios'][number]['inputs']) ?? [],
    outputs: (raw['outputs'] as OntologyPackage['scenarios'][number]['outputs']) ?? { fields: [] },
    pipeline: (raw['pipeline'] as OntologyPackage['scenarios'][number]['pipeline']) ?? [],
    // v1.1 引用位：缺省 = 全部（不落键）；显式数组 = 限定范围
    ...(Array.isArray(raw['behaviorRefs']) ? { behaviorRefs: raw['behaviorRefs'] as string[] } : {}),
    ...(Array.isArray(raw['exclusionRefs']) ? { exclusionRefs: raw['exclusionRefs'] as string[] } : {}),
    ...(Array.isArray(raw['scoreRefs']) ? { scoreRefs: raw['scoreRefs'] as string[] } : {}),
    // O4/O5/平台角色引用位（类型判定指引）
    ...(Array.isArray(raw['flowRefs']) ? { flowRefs: raw['flowRefs'] as string[] } : {}),
    ...(Array.isArray(raw['queryRefs']) ? { queryRefs: raw['queryRefs'] as string[] } : {}),
    ...(Array.isArray(raw['roleRefs']) ? { roleRefs: raw['roleRefs'] as string[] } : {}),
    // scenario-prep S2.1：prep 归一保留错型，validate 报 PREP_INVALID
    ...(normalizeScenarioPrep(raw['prep']) !== undefined
      ? { prep: normalizeScenarioPrep(raw['prep'])! }
      : {}),
    // 随包默认报表页契约：错型保留，validate 报 REPORT_SURFACE_INVALID
    ...(raw['reportSurface'] !== undefined
      ? { reportSurface: raw['reportSurface'] as OntologyPackage['scenarios'][number]['reportSurface'] }
      : {}),
    outputContract,
    reviewGate,
    auditChecks: (raw['auditChecks'] as string[]) ?? [],
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * prep 键归一：**保留原始值形态**（含错型），由 validate 报 PREP_INVALID。
 * 曾按类型白名单静默丢弃 `hops:"2"` / 数值 direction 等 → 目录校验零错误（评审缺陷3）。
 */
export function normalizeScenarioPrep(
  raw: unknown,
): NonNullable<OntologyPackage['scenarios'][number]['prep']> | undefined {
  if (!isPlainObject(raw)) return undefined
  const out: NonNullable<OntologyPackage['scenarios'][number]['prep']> = {}
  if (isPlainObject(raw['expand'])) {
    const e = raw['expand']
    const expand: Record<string, unknown> = {}
    // 有键即透传（错型也收），validate 拦
    if ('hops' in e) expand['hops'] = e['hops']
    if ('direction' in e) expand['direction'] = e['direction']
    if ('relationTypes' in e) expand['relationTypes'] = e['relationTypes']
    out.expand = expand as NonNullable<NonNullable<OntologyPackage['scenarios'][number]['prep']>['expand']>
  }
  if ('features' in raw) out.features = raw['features'] as boolean
  return out
}

/** 场景卡落盘形态（规范 §6.3：output_contract / review_gate 用 snake_case）。
 * omitPipeline：flowRefs 命中 O4 计划的场景不回写 pipeline（步骤归计划，卡不内嵌）。 */
function scenarioToYaml(
  s: OntologyPackage['scenarios'][number],
  opts?: { omitPipeline?: boolean },
): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    goal: s.goal,
    boundary: s.boundary,
    inputs: s.inputs,
    outputs: s.outputs,
    ...(opts?.omitPipeline ? {} : { pipeline: s.pipeline }),
    ...(s.behaviorRefs ? { behaviorRefs: s.behaviorRefs } : {}),
    ...(s.exclusionRefs ? { exclusionRefs: s.exclusionRefs } : {}),
    ...(s.scoreRefs ? { scoreRefs: s.scoreRefs } : {}),
    ...(s.flowRefs ? { flowRefs: s.flowRefs } : {}),
    ...(s.queryRefs ? { queryRefs: s.queryRefs } : {}),
    ...(s.roleRefs ? { roleRefs: s.roleRefs } : {}),
    ...(s.prep ? { prep: s.prep } : {}),
    ...(s.reportSurface ? { reportSurface: s.reportSurface } : {}),
    output_contract: s.outputContract,
    review_gate: s.reviewGate,
    auditChecks: s.auditChecks,
  }
}
interface FieldMapsDoc {
  maps?: O1FieldMap[]
}
interface ApiSourcesDoc {
  sources?: O1ApiSource[]
}
interface SourceMapsDoc {
  maps?: O1SourceMap[]
}

interface LocalO1 {
  objects: O1ObjectType[]
  relations: O1RelationType[]
  dictionaries: O1Dictionary[]
}

interface LoadedKnowledgeInfo {
  local: LocalO1
  localIds: { objects: Set<string>; relations: Set<string>; dictionaries: Set<string> }
  /** K 快照定义的 ID 集合（保存时不得把未改动的 K 派生元素烘进包内 O1 源文件）。 */
  knowledgeIds: { objects: Set<string>; relations: Set<string>; dictionaries: Set<string> }
  /** K 快照元素（比对用：被人工改动的 K 元素作为本地覆盖落盘，冲突交校验上墙）。 */
  knowledge: { objects: O1ObjectType[]; relations: O1RelationType[]; dictionaries: O1Dictionary[] }
  resolution: KnowledgeResolution
  dual: KnowledgeDualReport
}

/** 仅对经 loadPackageDetailed 解析过 K 绑定的模型记录本地/K 归属（WeakMap 不外泄）。 */
const loadedKnowledgeByPkg = new WeakMap<OntologyPackage, LoadedKnowledgeInfo>()

export interface PackageKnowledgeInfo {
  resolution: KnowledgeResolution
  dual: KnowledgeDualReport
  local: LocalO1
}

/** 读取由 loadPackage/loadPackageDetailed 加载的包的 K 绑定信息（未绑定/非加载对象返回 undefined）。 */
export function packageKnowledgeOf(pkg: OntologyPackage): PackageKnowledgeInfo | undefined {
  const info = loadedKnowledgeByPkg.get(pkg)
  if (info === undefined) return undefined
  return { resolution: info.resolution, dual: info.dual, local: info.local }
}

export interface DetailedPackageLoad {
  pkg: OntologyPackage
  /** 包内本地 O1（合并 K 之前；双算比对与保存过滤用）。 */
  local: LocalO1
  /** K 绑定解析结果（未声明 knowledgeRef 时为 null；失败时 ok:false，包内解析已回退）。 */
  resolution: KnowledgeResolution | null
  dual: KnowledgeDualReport | null
}

/**
 * 加载一个包版本目录为内存模型（P2 双解析兼容）：
 * 声明 knowledgeRef 时先解析 K 快照——成功则「先包内后 K」合并 O1 并记录双算比对；
 * 失败回退包内解析（不中断旧路径；校验/派生/门禁另行显式上报）。
 */
export function loadPackageDetailed(versionDir: string): DetailedPackageLoad {
  const meta = readPackageMeta(versionDir)
  const local: LocalO1 = {
    objects:
      readYamlFile<ObjectTypesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.objectTypes), {}).objects ?? [],
    relations:
      readYamlFile<RelationTypesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.relationTypes), {}).relations ?? [],
    dictionaries: [],
  }
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.dictionariesDir))) {
    const doc = readYamlFile<Partial<O1Dictionary>>(f, {})
    if (doc.id) local.dictionaries.push(doc as O1Dictionary)
  }
  const behaviors = readYamlFile<BehaviorsDoc>(join(versionDir, SOURCE_FILE_LAYOUT.behaviorTypes), {})
    .behaviors ?? []
  const scoreRules = readYamlFile<ScoreRulesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.scoreRules), {})
    .rules ?? []
  const exclusionRules = readYamlFile<ExclusionRulesDoc>(
    join(versionDir, SOURCE_FILE_LAYOUT.exclusionRules),
    {},
  ).rules ?? []
  // DERATE 降权规则（批 4；文件缺省 = []）
  const derateRules = readYamlFile<{ rules?: O2DerateRule[] }>(
    join(versionDir, SOURCE_FILE_LAYOUT.derateRules),
    {},
  ).rules ?? []
  // feature-scaling.yaml（批 4）：文件存在即透传（错型由 validate 报 FEATURE_SCALING_INVALID，不静默丢）
  const fsRaw = readYamlFile<Record<string, unknown> | null>(
    join(versionDir, SOURCE_FILE_LAYOUT.featureScaling),
    null,
  )
  let featureScaling: FeatureScaling | undefined
  if (fsRaw !== null) {
    // 剥掉落盘用 kind 键（评审：往返不带多余键）
    const { kind: _kind, ...rest } = fsRaw
    featureScaling = rest as unknown as FeatureScaling
  }
  const skillTemplates: O2SkillTemplate[] = []
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.skillTemplatesDir))) {
    const doc = readYamlFile<SkillTemplatesDoc>(f, {})
    if (doc.template) skillTemplates.push(doc.template)
    if (Array.isArray(doc.templates)) skillTemplates.push(...doc.templates)
  }
  const scenarios = []
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.scenariosDir))) {
    const doc = readYamlFile<Record<string, unknown>>(f, {})
    const raw = doc['scenario']
    if (raw) scenarios.push(normalizeScenario(raw as Record<string, unknown>))
  }
  const fieldMaps = readYamlFile<FieldMapsDoc>(join(versionDir, SOURCE_FILE_LAYOUT.fieldMaps), {})
    .maps ?? []
  const apiSources = readYamlFile<ApiSourcesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.apiSources), {})
    .sources ?? []
  const sourceMaps = readYamlFile<SourceMapsDoc>(join(versionDir, SOURCE_FILE_LAYOUT.sourceMaps), {})
    .maps ?? []
  // package.yaml 顶层 featureRecipes（scenario-prep S2.2）。
  // 有键即透传（非数组也收）——错型由 validate 报 FEATURE_RECIPE_INVALID，不静默丢（评审缺陷3）。
  const metaDoc = readYamlFile<Record<string, unknown>>(join(versionDir, SOURCE_FILE_LAYOUT.meta), {})
  const featureRecipes = 'featureRecipes' in metaDoc
    ? (metaDoc['featureRecipes'] as OntologyPackage['featureRecipes'])
    : undefined

  let resolution: KnowledgeResolution | null = null
  let dual: KnowledgeDualReport | null = null
  let o1: LocalO1 = local
  let pulled: Set<string> | null = null
  if (meta.knowledgeRef !== undefined) {
    resolution = resolveKnowledgeBinding(versionDir, meta)
    if (resolution !== null && resolution.ok) {
      // 引用闭包（P4 多域 K 收口）：包只消费它引用的 K 元素——种子 = 包内容 ID 引用 ∩ K，
      // 再沿 K 元素自身引用传递；未被引用的 K 元素不进合并视图（防跨域知识泄漏进包视图）。
      const seeds = knowledgeSeedIdsOf({
        behaviors,
        scoreRules,
        exclusionRules,
        skillTemplates,
        scenarios,
        fieldMaps,
        apiSources,
        sourceMaps,
        featureRecipes,
        externalRefs: meta.externalRefs ?? [],
        objects: local.objects,
        relations: local.relations,
        dictionaries: local.dictionaries,
      })
      pulled = pullKnowledgeClosure(seeds, resolution.snapshot)
      dual = buildKnowledgeDualReport(local, resolution.snapshot, pulled)
      o1 = mergeKnowledgeO1(local, resolution.snapshot, pulled)
    }
  }

  // O4 分析计划（类型判定指引批 2）：加载 + load 期解析——flowRefs 命中计划的场景，
  // 内存 pipeline 共享计划步骤数组（消费点/派生/wire/客户端统一读 pipeline；
  // knowledge 接线 splice 同时写进计划）。缺目录 = 零回归。
  const analysisPlans: O4AnalysisPlan[] = []
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.analysisPlansDir))) {
    const doc = readYamlFile<Record<string, unknown>>(f, {})
    const raw = doc['plan']
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      analysisPlans.push(raw as O4AnalysisPlan)
    }
  }
  const planById = new Map(analysisPlans.map((p) => [p.id, p]))
  for (const sc of scenarios) {
    if (sc.flowRefs === undefined || sc.flowRefs.length === 0) continue
    // 评审 P1：sceneRef 一致性 + steps 数组守卫（坏计划不炸 load，由 validate 报 PLAN_INVALID）
    const hit = sc.flowRefs
      .map((fid) => planById.get(fid))
      .find((p) => p !== undefined && (p.sceneRef === undefined || p.sceneRef === sc.id))
    if (hit !== undefined && Array.isArray(hit.steps)) {
      sc.pipeline = hit.steps as unknown as OntologyPackage['scenarios'][number]['pipeline']
    }
  }

  // O6 行为模型（类型判定指引批 3）：o6-behaviors/ 每行为一文件；缺目录 = 零回归
  const o6Behaviors: O6Behavior[] = []
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.behaviorsDir))) {
    const doc = readYamlFile<Record<string, unknown>>(f, {})
    const raw = doc['behavior']
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      o6Behaviors.push(raw as O6Behavior)
    }
  }

  // O5 查询（类型判定指引批 4）：o5-queries/ 每查询一文件；缺目录 = 零回归
  const queries: O5Query[] = []
  for (const f of listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.queriesDir))) {
    const doc = readYamlFile<Record<string, unknown>>(f, {})
    const raw = doc['query']
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      queries.push(raw as O5Query)
    }
  }

  const pkg: OntologyPackage = {
    meta,
    objects: o1.objects,
    relations: o1.relations,
    dictionaries: o1.dictionaries,
    behaviors,
    o6Behaviors,
    scoreRules,
    exclusionRules,
    derateRules,
    skillTemplates,
    scenarios,
    analysisPlans,
    queries,
    ...(featureScaling !== undefined ? { featureScaling } : {}),
    fieldMaps,
    apiSources,
    sourceMaps,
    ...(featureRecipes !== undefined ? { featureRecipes } : {}),
  }
  if (resolution !== null && resolution.ok && dual !== null) {
    const keep = (id: string): boolean => pulled === null || pulled.has(id)
    const pulledObjects = resolution.snapshot.objects.filter((o) => keep(o.id))
    const pulledRelations = resolution.snapshot.relations.filter((r) => keep(r.id))
    const pulledDicts = resolution.snapshot.dicts.filter((d) => keep(d.id))
    loadedKnowledgeByPkg.set(pkg, {
      local,
      localIds: {
        objects: new Set(local.objects.map((o) => o.id)),
        relations: new Set(local.relations.map((r) => r.id)),
        dictionaries: new Set(local.dictionaries.map((d) => d.id)),
      },
      knowledgeIds: {
        objects: new Set(pulledObjects.map((o) => o.id)),
        relations: new Set(pulledRelations.map((r) => r.id)),
        dictionaries: new Set(pulledDicts.map((d) => d.id)),
      },
      knowledge: {
        objects: pulledObjects,
        relations: pulledRelations,
        dictionaries: pulledDicts,
      },
      resolution,
      dual,
    })
  }
  return { pkg, local, resolution, dual }
}

/** 加载一个包版本目录为内存模型（含 knowledgeRef 双解析合并）。 */
export function loadPackage(versionDir: string): OntologyPackage {
  return loadPackageDetailed(versionDir).pkg
}

/** 将内存模型写回包版本目录（全量覆写源文件；ISSUED 拒绝）。 */
export function savePackage(versionDir: string, pkg: OntologyPackage): void {
  assertWritable(versionDir)
  // 包内本地 O1 过滤（P2 双解析）：K 派生的元素不烘进 package 源文件；
  // 本地元素（含对本地元素的人工修改）与新元素照常写盘。
  const info = loadedKnowledgeByPkg.get(pkg)
  // wire 往返（JSON 失联 WeakMap）回退：按内容比对 K 快照——与 K 一致的元素不写回包内（避免把快照烘进包源）；
  // 磁盘上已存在的包内本地元素（迁移期双轨保留）即使在内容上一致也照常保留。
  let noWeakKnowledge: { objects: O1ObjectType[]; relations: O1RelationType[]; dictionaries: O1Dictionary[] } | null = null
  let onDiskIds: { objects: Set<string>; relations: Set<string>; dictionaries: Set<string> } | null = null
  if (info === undefined && pkg.meta.knowledgeRef !== undefined) {
    const kres = resolveKnowledgeBinding(versionDir, pkg.meta)
    if (kres !== null && kres.ok) {
      noWeakKnowledge = {
        objects: kres.snapshot.objects,
        relations: kres.snapshot.relations,
        dictionaries: kres.snapshot.dicts,
      }
      onDiskIds = {
        objects: new Set(
          (readYamlFile<ObjectTypesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.objectTypes), {}).objects ?? []).map(
            (o) => o.id,
          ),
        ),
        relations: new Set(
          (readYamlFile<RelationTypesDoc>(join(versionDir, SOURCE_FILE_LAYOUT.relationTypes), {}).relations ?? []).map(
            (r) => r.id,
          ),
        ),
        dictionaries: new Set(
          listYamlFiles(join(versionDir, SOURCE_FILE_LAYOUT.dictionariesDir))
            .map((f) => readYamlFile<Partial<O1Dictionary>>(f, {}).id)
            .filter((id): id is string => typeof id === 'string' && id !== ''),
        ),
      }
    }
  }
  const localOnly = <T extends { id: string }>(
    els: T[],
    localIds: Set<string> | undefined,
    knowledgeIds: Set<string> | undefined,
    kSnapshot: readonly T[] | undefined,
    diskIds: Set<string> | undefined,
  ): T[] => {
    if (kSnapshot === undefined) return els
    const kById = new Map(kSnapshot.map((el) => [el.id, el]))
    if (localIds !== undefined && knowledgeIds !== undefined) {
      return els.filter((el) => {
        if (localIds.has(el.id) || !knowledgeIds.has(el.id)) return true
        // 未改动的 K 派生元素不烘进包源；被改动的作为本地覆盖落盘（双算校验会上墙冲突）
        const kEl = kById.get(el.id)
        return kEl !== undefined && elementContentDigest(el) !== elementContentDigest(kEl)
      })
    }
    if (knowledgeIds === undefined && diskIds === undefined) return els
    return els.filter((el) => {
      if (diskIds?.has(el.id) === true) return true
      const kEl = kById.get(el.id)
      if (kEl === undefined) return true
      return elementContentDigest(el) !== elementContentDigest(kEl)
    })
  }
  const objectsOut = localOnly(
    pkg.objects,
    info?.localIds.objects,
    info?.knowledgeIds.objects,
    info?.knowledge.objects ?? noWeakKnowledge?.objects,
    onDiskIds?.objects,
  )
  const relationsOut = localOnly(
    pkg.relations,
    info?.localIds.relations,
    info?.knowledgeIds.relations,
    info?.knowledge.relations ?? noWeakKnowledge?.relations,
    onDiskIds?.relations,
  )
  const dictionariesOut = localOnly(
    pkg.dictionaries,
    info?.localIds.dictionaries,
    info?.knowledgeIds.dictionaries,
    info?.knowledge.dictionaries ?? noWeakKnowledge?.dictionaries,
    onDiskIds?.dictionaries,
  )
  // package.yaml = meta 平铺 + 可选 featureRecipes（同文件自动进派生 sourceDigest）。
  const metaDoc: Record<string, unknown> = { ...pkg.meta }
  if (pkg.featureRecipes !== undefined && pkg.featureRecipes.length > 0) {
    metaDoc['featureRecipes'] = pkg.featureRecipes
  } else {
    delete metaDoc['featureRecipes']
  }
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.meta), metaDoc)
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.objectTypes), {
    kind: 'O1ObjectTypes',
    objects: objectsOut,
  })
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.relationTypes), {
    kind: 'O1RelationTypes',
    relations: relationsOut,
  })
  const dictDir = join(versionDir, SOURCE_FILE_LAYOUT.dictionariesDir)
  rmSync(dictDir, { recursive: true, force: true })
  for (const d of dictionariesOut) {
    writeYamlFile(join(dictDir, `${d.id}.yaml`), { kind: 'O1Dictionary', ...d })
  }
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.behaviorTypes), {
    kind: 'O2BehaviorTypes',
    behaviors: pkg.behaviors,
  })
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.scoreRules), {
    kind: 'O2ScoreRules',
    rules: pkg.scoreRules,
  })
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.exclusionRules), {
    kind: 'O2ExclusionRules',
    rules: pkg.exclusionRules,
  })
  const sklDir = join(versionDir, SOURCE_FILE_LAYOUT.skillTemplatesDir)
  rmSync(sklDir, { recursive: true, force: true })
  for (const s of pkg.skillTemplates) {
    writeYamlFile(join(sklDir, `${s.id}.yaml`), { kind: 'O2SkillTemplate', template: s })
  }
  const scnDir = join(versionDir, SOURCE_FILE_LAYOUT.scenariosDir)
  rmSync(scnDir, { recursive: true, force: true })
  const planIds = new Set((pkg.analysisPlans ?? []).map((p) => p.id))
  for (const sc of pkg.scenarios) {
    // flowRefs 命中计划 → 步骤归 o4-analysis-plans/，卡不回写 pipeline
    const bound = (sc.flowRefs ?? []).some((fid) => planIds.has(fid))
    writeYamlFile(join(scnDir, `${sc.id}.yaml`), {
      kind: 'O3ScenarioCard',
      scenario: scenarioToYaml(sc, { omitPipeline: bound }),
    })
  }
  // 评审 P1：bound 场景的 pipeline 被替换（wire JSON 往返 / ScenarioCard update 赋新数组）时，
  // 以场景 pipeline 回写计划 steps——单一事实源不静默丢编辑（同一引用则跳过）。
  // 空 pipeline 不覆盖计划（「卡不内嵌步骤 → 内存 pipeline 为空」是合法的手工构造形态，计划为准）。
  // 步骤编辑一律走场景 pipeline；计划侧 steps 单改会被保存回写覆盖（当前无活编辑面，勿新增计划侧步骤编辑入口）。
  for (const sc of pkg.scenarios) {
    if (sc.flowRefs === undefined || sc.flowRefs.length === 0) continue
    const plan = (pkg.analysisPlans ?? []).find(
      (p) => sc.flowRefs?.includes(p.id) && (p.sceneRef === undefined || p.sceneRef === sc.id),
    )
    if (plan === undefined || !Array.isArray(sc.pipeline) || sc.pipeline.length === 0) continue
    if ((sc.pipeline as unknown) === (plan.steps as unknown)) continue
    if (JSON.stringify(sc.pipeline) !== JSON.stringify(plan.steps)) {
      plan.steps = structuredClone(sc.pipeline) as unknown as typeof plan.steps
    }
  }
  const planDir = join(versionDir, SOURCE_FILE_LAYOUT.analysisPlansDir)
  rmSync(planDir, { recursive: true, force: true })
  for (const p of pkg.analysisPlans ?? []) {
    writeYamlFile(join(planDir, `${p.id}.yaml`), { kind: 'O4AnalysisPlan', plan: p })
  }
  const o6Dir = join(versionDir, SOURCE_FILE_LAYOUT.behaviorsDir)
  rmSync(o6Dir, { recursive: true, force: true })
  for (const b of pkg.o6Behaviors ?? []) {
    writeYamlFile(join(o6Dir, `${b.id}.yaml`), { kind: 'O6Behavior', behavior: b })
  }
  const queryDir = join(versionDir, SOURCE_FILE_LAYOUT.queriesDir)
  rmSync(queryDir, { recursive: true, force: true })
  for (const q of pkg.queries ?? []) {
    writeYamlFile(join(queryDir, `${q.id}.yaml`), { kind: 'O5Query', query: q })
  }
  // DERATE 与 feature-scaling：非空/在场才写，空则清文件——存量包字节稳定（派生指纹零漂移）
  const derateFile = join(versionDir, SOURCE_FILE_LAYOUT.derateRules)
  if ((pkg.derateRules ?? []).length > 0) {
    writeYamlFile(derateFile, { kind: 'O2DerateRules', rules: pkg.derateRules })
  } else {
    rmSync(derateFile, { force: true })
  }
  const fsFile = join(versionDir, SOURCE_FILE_LAYOUT.featureScaling)
  if (pkg.featureScaling !== undefined) {
    writeYamlFile(fsFile, { kind: 'FeatureScaling', ...pkg.featureScaling })
  } else {
    rmSync(fsFile, { force: true })
  }
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.fieldMaps), {
    kind: 'O1FieldMaps',
    maps: pkg.fieldMaps,
  })
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.apiSources), {
    kind: 'O1ApiSources',
    sources: pkg.apiSources,
  })
  writeYamlFile(join(versionDir, SOURCE_FILE_LAYOUT.sourceMaps), {
    kind: 'O1SourceMaps',
    maps: pkg.sourceMaps,
  })
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 工作区操作：创建 / fork / 签发 / 导入导出
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 工作区根（含 packages/ 子目录）。 */
export class PackageWorkspace {
  readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
    mkdirSync(this.packagesDir, { recursive: true })
  }

  get packagesDir(): string {
    return join(this.root, 'packages')
  }

  /**
   * 解析包版本目录。优先 `packages/<name>/<version>`；
   * 若目录键与 meta.name 不一致（如按域命名的目录），按 meta.name 扫描回退。
   * name/version 必须是单段且落在 packagesDir 内——多级下钻与穿越输入 fail-loud。
   */
  versionDir(name: string, version: string): string {
    if (!isPlainSegment(name) || !isPlainSegment(version)) {
      throw new PackageStoreError('PACKAGE_MALFORMED', `invalid package path: ${name}@${version}`)
    }
    const direct = join(this.packagesDir, name, version)
    if (!isInsideDir(this.packagesDir, direct)) {
      throw new PackageStoreError('PACKAGE_MALFORMED', `invalid package path: ${name}@${version}`)
    }
    if (existsSync(join(direct, SOURCE_FILE_LAYOUT.meta))) return direct
    for (const v of this.listVersions()) {
      if (v.name === name && v.version === version) {
        // 扫描回退的 dir 由 readdir 拼出（词法必在包内），仍过一次 realpath 兜底：
        // packages 内 junction 指向外部时拒绝返回逃逸路径。
        if (!isInsideDir(this.packagesDir, v.dir)) {
          throw new PackageStoreError('PACKAGE_MALFORMED', `invalid package path: ${name}@${version}`)
        }
        return v.dir
      }
    }
    return direct
  }

  /** 列出全部包版本（name + version + status）。 */
  listVersions(): Array<{ name: string; version: string; status: PackageStatus; domain: string; dir: string }> {
    const out: Array<{ name: string; version: string; status: PackageStatus; domain: string; dir: string }> = []
    if (!existsSync(this.packagesDir)) return out
    for (const name of readdirSync(this.packagesDir).sort()) {
      const nameDir = join(this.packagesDir, name)
      if (!statSync(nameDir).isDirectory()) continue
      for (const version of readdirSync(nameDir).sort()) {
        const dir = join(nameDir, version)
        if (!statSync(dir).isDirectory()) continue
        if (!existsSync(join(dir, SOURCE_FILE_LAYOUT.meta))) continue
        try {
          const meta = readPackageMeta(dir)
          out.push({ name: meta.name, version: meta.version, status: meta.status, domain: meta.domain, dir })
        } catch {
          /* skip malformed */
        }
      }
    }
    return out
  }

  /** 创建新包（首个版本，状态 DRAFT）。 */
  createPackage(meta: {
    name: string
    version: string
    domain: string
    metaFrameworkVersion?: string
    tenant?: string
    dataSources?: PackageDataSourceRef[]
    knowledgeRef?: KnowledgeRef
  }): string {
    const dir = this.versionDir(meta.name, meta.version)
    if (existsSync(join(dir, SOURCE_FILE_LAYOUT.meta))) {
      throw new PackageStoreError('PACKAGE_EXISTS', `${meta.name}@${meta.version} already exists`)
    }
    mkdirSync(dir, { recursive: true })
    const full: PackageMeta = {
      kind: 'BusinessOntologyPackage',
      name: meta.name,
      version: meta.version,
      domain: meta.domain,
      metaFrameworkVersion: meta.metaFrameworkVersion ?? '1.0',
      status: 'DRAFT',
      issueRecord: [],
      externalRefs: [],
      ...(meta.tenant ? { tenant: meta.tenant } : {}),
      ...(meta.dataSources && meta.dataSources.length > 0 ? { dataSources: meta.dataSources } : {}),
      ...(meta.knowledgeRef !== undefined ? { knowledgeRef: meta.knowledgeRef } : {}),
    }
    const pkg: OntologyPackage = {
      meta: full,
      objects: [],
      relations: [],
      dictionaries: [],
      behaviors: [],
      scoreRules: [],
      exclusionRules: [],
      skillTemplates: [],
      scenarios: [],
      analysisPlans: [],
      o6Behaviors: [],
      queries: [],
      derateRules: [],
      fieldMaps: [],
      apiSources: [],
      sourceMaps: [],
    }
    savePackage(dir, pkg)
    return dir
  }

  /**
   * fork 出新版本：复制整棵源树到新版本目录，状态回到 DRAFT。
   * 已签发版本保持只读。
   */
  forkVersion(
    name: string,
    fromVersion: string,
    toVersion: string,
  ): string {
    const src = this.versionDir(name, fromVersion)
    if (!existsSync(join(src, SOURCE_FILE_LAYOUT.meta))) {
      throw new PackageStoreError('PACKAGE_NOT_FOUND', `${name}@${fromVersion} not found`)
    }
    const dst = this.versionDir(name, toVersion)
    if (existsSync(join(dst, SOURCE_FILE_LAYOUT.meta))) {
      throw new PackageStoreError('PACKAGE_EXISTS', `${name}@${toVersion} already exists`)
    }
    copyDir(src, dst)
    // 新版本：状态 DRAFT、版本号更新；issueRecord 保留历史沿革。
    // 保留 package.yaml 顶层 featureRecipes（scenario-prep S2.2）。
    const meta = readPackageMeta(dst)
    meta.version = toVersion
    meta.status = 'DRAFT'
    writePackageYaml(dst, meta)
    return dst
  }

  /** 状态迁移：DRAFT → IN_REVIEW → ISSUED。 */
  transition(name: string, version: string, to: PackageStatus, issuedBy?: string, note?: string): void {
    const dir = this.versionDir(name, version)
    const meta = readPackageMeta(dir)
    const order: PackageStatus[] = ['DRAFT', 'IN_REVIEW', 'ISSUED']
    const fromIdx = order.indexOf(meta.status)
    const toIdx = order.indexOf(to)
    if (fromIdx < 0 || toIdx < 0) {
      throw new PackageStoreError('PACKAGE_BAD_STATUS', `unknown status target ${to}`)
    }
    if (toIdx <= fromIdx) {
      throw new PackageStoreError(
        'PACKAGE_BAD_TRANSITION',
        `cannot transition ${meta.status} → ${to} (state machine is DRAFT → IN_REVIEW → ISSUED)`,
      )
    }
    if (toIdx - fromIdx > 1) {
      throw new PackageStoreError(
        'PACKAGE_BAD_TRANSITION',
        `cannot skip states: ${meta.status} → ${to}`,
      )
    }
    meta.status = to
    if (to === 'ISSUED') {
      // 签发 = 人审通过：issuedBy 必须是人工身份（§3.4）。
      if (!issuedBy || !issuedBy.trim()) {
        throw new PackageStoreError('PACKAGE_ISSUE_REQUIRES_HUMAN', 'issue requires issuedBy (human)')
      }
      // 词边界（与 validate.ts NON_HUMAN_CERTIFIER 同源）：llm-bot / agent-x 等复合自称同拒
      if (/\b(agent|llm|ai|bot|system)\b/i.test(issuedBy.trim())) {
        throw new PackageStoreError(
          'PACKAGE_ISSUE_REQUIRES_HUMAN',
          'agent/LLM may not call the issue endpoint (§3.4)',
        )
      }
      // K 签发态门禁（三层本体收口）：绑定 knowledgeRef 的包签发前，其 K 版本必须可解析且已 ISSUED——
      // 未签发 K 不得进入「已签发」面（K 治理状态机的消费端落点；K 解析失败同样拒签，fail-closed）。
      if (meta.knowledgeRef !== undefined) {
        const kres = resolveKnowledgeBinding(dir, meta)
        if (kres === null || !kres.ok) {
          throw new PackageStoreError(
            'KNOWLEDGE_REF_UNRESOLVED',
            `包绑定 knowledgeRef 但 K 快照不可解析（${kres === null ? 'missing knowledgeRef' : `${kres.code}: ${kres.reason}`}）：`
              + '签发前须恢复 K 快照（knowledge/），或移除 knowledgeRef 后重派生',
          )
        }
        if (kres.binding.status !== 'ISSUED') {
          throw new PackageStoreError(
            'KNOWLEDGE_REF_UNISSUED',
            `包绑定的 K 版本 ${kres.binding.kver} 尚未签发（${kres.binding.status}）：`
              + '先完成 K 签发（CLI k transition --to IN_REVIEW/ISSUED，或工作台知识本体治理面），再签发本包',
          )
        }
      }
      meta.issueRecord.push({
        version,
        issuedAt: new Date().toISOString(),
        issuedBy: issuedBy.trim(),
        note,
      })
    }
    // 保留 package.yaml 顶层 featureRecipes 等非 meta 键
    writePackageYaml(dir, meta)
  }

  /** 导出为单文件 JSON 归档（全部源文件 + 元数据；绑定 knowledgeRef 时随行携带 K 快照与索引）。 */
  exportVersion(name: string, version: string): {
    format: 'dsh-onto-package/1'
    meta: PackageMeta
    files: Record<string, string>
    knowledge?: PackageArchiveKnowledge
  } {
    const dir = this.versionDir(name, version)
    if (!existsSync(join(dir, SOURCE_FILE_LAYOUT.meta))) {
      throw new PackageStoreError('PACKAGE_NOT_FOUND', `${name}@${version} not found`)
    }
    const files: Record<string, string> = {}
    for (const rel of listSourceFiles(dir)) {
      files[rel] = readSourceFile(dir, rel)
    }
    // P-2 附属文件：backlog.md（v1.1 待办）可读可导，但不入 listSourceFiles——
    // 不进派生摘要与 loadgate（改待办不触发 DERIVED_DRIFT）；fork 整目录复制天然携带。
    const backlog = join(dir, 'backlog.md')
    if (existsSync(backlog) && statSync(backlog).isFile()) {
      files['backlog.md'] = readSourceFile(dir, 'backlog.md')
    }
    const meta = readPackageMeta(dir)
    const knowledge = archiveKnowledgeOf(dir, meta)
    return {
      format: 'dsh-onto-package/1',
      meta,
      files,
      ...(knowledge !== undefined ? { knowledge } : {}),
    }
  }

  /** 从 JSON 归档导入（同名同版本已存在则拒绝，保持幂等；随行 K 快照按需落盘）。 */
  importVersion(archive: {
    meta: PackageMeta
    files: Record<string, string>
    knowledge?: PackageArchiveKnowledge
  }): string {
    const { name, version } = archive.meta
    const dir = this.versionDir(name, version)
    if (existsSync(join(dir, SOURCE_FILE_LAYOUT.meta))) {
      throw new PackageStoreError('PACKAGE_EXISTS', `${name}@${version} already exists`)
    }
    // 随行 K 形状先校验（与包文件同一「先校验后落盘」纪律：恶意归档整体拒绝，不留半写状态）。
    if (archive.knowledge !== undefined) assertArchivedKnowledge(archive.knowledge)
    // 两遍式：先全量校验 rel，再建目录落盘——恶意归档在校验期整体拒绝，不留半写状态。
    const files: Array<{ full: string; text: string }> = []
    for (const [rel, text] of Object.entries(archive.files)) {
      // rel 来自 wire 归档 JSON（外部输入）：绝对路径 / 盘符·ADS 冒号 / 多级下钻
      // 一律拒绝，落盘前再验包含（round-13：原实现 join(dir, rel) 直写可逃出版本目录）。
      if (!isSafeRelPath(rel) || !isInsideDir(dir, join(dir, rel))) {
        throw new PackageStoreError('PACKAGE_MALFORMED', `invalid archive path: ${rel}`)
      }
      files.push({ full: join(dir, rel), text })
    }
    mkdirSync(dir, { recursive: true })
    for (const f of files) {
      mkdirSync(dirname(f.full), { recursive: true })
      writeFileSync(f.full, f.text, 'utf8')
    }
    if (archive.knowledge !== undefined) installArchivedKnowledge(dir, archive.knowledge)
    return dir
  }
}

function copyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'derived' || entry.name === QUALITY_REPORT_FILE) continue
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else writeFileSync(to, readFileSync(from))
  }
}

/* ── 归档随行 K 快照（三层本体收口：绑定包 JSON 归档自包含，可跨部署搬运） ── */

/** 归档随行的 K 快照：索引原文 + k-<seq> → { 文件名: 原文 }（manifest + 四源文件）。 */
export interface PackageArchiveKnowledge {
  /** knowledge/index.yaml 原文（源工作区有索引时随行）。 */
  index?: string
  /** kver → { 文件名: 原文 }。 */
  versions: Record<string, Record<string, string>>
}

/** 取绑定包的随行 K 快照；未绑定 / K 不可解析时不随行（回退口径：导入方按包内 O1 解析并由校验上墙）。 */
function archiveKnowledgeOf(versionDir: string, meta: PackageMeta): PackageArchiveKnowledge | undefined {
  if (meta.knowledgeRef === undefined) return undefined
  const kres = resolveKnowledgeBinding(versionDir, meta)
  if (kres === null || !kres.ok) return undefined
  const kroot = findKnowledgeRoot(versionDir)
  if (kroot === null) return undefined
  const texts = readKVersionTexts(kroot, kres.binding.kver)
  if (texts === null) return undefined
  const index = readKIndexText(kroot)
  return { versions: { [kres.binding.kver]: texts }, ...(index !== null ? { index } : {}) }
}

// 允许集 = manifest + 七源（批 1）；4 源旧版本归档（子集）同样合法
const ARCHIVE_K_FILES = new Set<string>([K_VERSION_FILES.manifest, ...K_SOURCE_FILES])

/** 随行 K 形状校验（wire 归档 JSON 属外部输入；导入前整体拒绝，不留半写状态）。 */
function assertArchivedKnowledge(knowledge: PackageArchiveKnowledge): void {
  if (typeof knowledge !== 'object' || knowledge === null || Array.isArray(knowledge)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', 'archive knowledge must be an object')
  }
  if (knowledge.index !== undefined && typeof knowledge.index !== 'string') {
    throw new PackageStoreError('PACKAGE_MALFORMED', 'archive knowledge.index must be a string')
  }
  if (typeof knowledge.versions !== 'object' || knowledge.versions === null || Array.isArray(knowledge.versions)) {
    throw new PackageStoreError('PACKAGE_MALFORMED', 'archive knowledge.versions must be an object')
  }
  for (const [kver, files] of Object.entries(knowledge.versions)) {
    if (!/^k-\d+$/.test(kver)) {
      throw new PackageStoreError('PACKAGE_MALFORMED', `invalid archive knowledge version: ${kver}`)
    }
    if (typeof files !== 'object' || files === null || Array.isArray(files)) {
      throw new PackageStoreError('PACKAGE_MALFORMED', `archive knowledge.versions[${kver}] must be an object`)
    }
    const names = Object.keys(files)
    const bad = names.filter(
      (n) => !ARCHIVE_K_FILES.has(n) || typeof (files as Record<string, unknown>)[n] !== 'string',
    )
    if (names.length === 0 || bad.length > 0) {
      throw new PackageStoreError(
        'PACKAGE_MALFORMED',
        `invalid archive knowledge files for ${kver}: ${bad.length > 0 ? bad.join(', ') : '(empty)'}`,
      )
    }
  }
}

/** 目标缺失时落索引：源索引随行优先（activeVersion 指向不存在版本时置空，不虚构活跃版本）；否则按随行版本写最小索引。 */
function archivedIndexDoc(knowledge: PackageArchiveKnowledge, kroot: string, maxSeq: number): Record<string, unknown> {
  if (knowledge.index !== undefined) {
    try {
      const parsed = loadYaml(knowledge.index)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const doc = parsed as Record<string, unknown>
        const active = typeof doc['activeVersion'] === 'string' ? doc['activeVersion'] : null
        if (active !== null && !existsSync(join(kroot, 'versions', active))) doc['activeVersion'] = null
        return doc
      }
    } catch {
      /* 源索引不可解析 → 落最小索引 */
    }
  }
  let namespace = 'default'
  for (const files of Object.values(knowledge.versions)) {
    try {
      const m = loadYaml(files[K_VERSION_FILES.manifest] ?? '')
      if (m !== null && typeof m === 'object' && !Array.isArray(m)) {
        const ns = (m as Record<string, unknown>)['namespace']
        if (typeof ns === 'string' && ns !== '') {
          namespace = ns
          break
        }
      }
    } catch {
      /* 下一个 */
    }
  }
  return {
    kind: 'KnowledgeIndex',
    namespace,
    activeVersion: null,
    nextSeq: maxSeq + 1,
    tags: [],
    updatedAt: new Date().toISOString(),
  }
}

/** 随行 K 快照落盘：目标缺版本才写（K 快照不可变——已存在不同内容不覆盖，差异交 validate/loadgate 上墙）。 */
function installArchivedKnowledge(versionDir: string, knowledge: PackageArchiveKnowledge): void {
  const entries = Object.entries(knowledge.versions)
  if (entries.length === 0 && knowledge.index === undefined) return
  const wsRoot = resolve(versionDir, '..', '..', '..')
  const kroot = findKnowledgeRoot(versionDir) ?? join(wsRoot, 'knowledge')
  let maxSeq = 0
  for (const [kver, files] of entries) {
    maxSeq = Math.max(maxSeq, Number(kver.slice(2)))
    const vdir = join(kroot, 'versions', kver)
    if (existsSync(vdir)) continue
    mkdirSync(vdir, { recursive: true })
    for (const [n, text] of Object.entries(files)) writeFileSync(join(vdir, n), text, 'utf8')
  }
  const idxPath = join(kroot, 'index.yaml')
  if (existsSync(idxPath)) return
  mkdirSync(kroot, { recursive: true })
  writeFileSync(idxPath, dumpYaml(archivedIndexDoc(knowledge, kroot, maxSeq)), 'utf8')
}
