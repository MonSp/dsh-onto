/**
 * 审计包导入与复核投影（raas 信号②「审计包导入 + 复核面」）。
 *
 * 独立性三条件（设计红线，见 docs/compose/spec/raas-delivery-plan.zh.md 补记 3）：
 * ① 导入 = 纯落盘、复核 = 纯读包：importAuditPackageFiles 逐字节照写
 *    `runs/imports/<runId>/`；buildAuditReviewView 只读该目录——工作区同名 run
 *    不回填，缺失即显示缺失；
 * ② 检查行可复现：全部确定性计算（逐文件 sha256 对账 / ruleBasisDigest 重算 /
 *    报表同源重投影），逐行 detail 带字段路径依据，任一项可在平台外重做；
 * ③ 信任根带外：trustRoot 由调用方按次传入，本模块不读配置、不内置公钥——
 *    未提供时验签显式「未执行」（signatureOk=null），不冒充通过。
 */
import { createHash } from 'node:crypto'
import type { JsonValue } from './types.js'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRunReport, type RunReport } from './report.js'
import {
  canonicalJson,
  isRunRecord,
  isSafeRunId,
  ruleBasisDigest,
  RUNS_DIR,
  type RunExportManifest,
  type RunRecord,
} from './runstore.js'
import { isSafeRelPath, PackageStoreError } from './store.js'
import { verifyAuditPackage, type TrustRoot, type VerifyCheck } from './trust.js'

/** 导入包落点（workspace 相对）：`runs/imports/<runId>/`（不与 runs/*.json 混放，不入运行历史）。 */
export const RUNS_IMPORTS_DIR = 'imports'

/** 导入文件（name=包内文件名，content=文本内容；审计包成员均为 JSON 文本）。 */
export interface AuditPackageFileInput {
  name: string
  content: string
}

/** 导入回执（locator 为 workspace 相对目录）。 */
export interface AuditImportResult {
  runId: string
  locator: string
  files: string[]
}

/** 复核对账表一行（清单①的可复现依据）。 */
export interface AuditReviewFileRow {
  name: string
  /** member=manifest 登记成员；manifest/signature=自述件；unlisted=游离未登记。 */
  role: 'member' | 'manifest' | 'signature' | 'unlisted'
  present: boolean
  /** 实测 sha256（present 时）。 */
  sha256?: string
  /** manifest.files 登记值（未登记无此值）。 */
  listedSha256?: string
  ok: boolean
}

/** 治理链投影（chain.json 内容；决定形状做最小结构视图，其余原样透传）。 */
export interface AuditReviewChain {
  decisions: Array<{
    decisionId?: string
    decision?: string
    reviewer?: string
    reason?: string
    ruleFingerprint?: string
    snapshotDigest?: string
    createdAt?: string
  }>
  proposals: JsonValue[]
  actions: JsonValue[]
}

/** 复核视图（纯读包投影：对账表 + 可复核检查行 + 验签检查行 + 包内原文件解析）。 */
export interface AuditReviewView {
  runId: string
  /** P1b 签名块是否存在（signed=可验签口径候选；未签=P1a 可复核口径）。 */
  signed: boolean
  files: AuditReviewFileRow[]
  /** P1a 可复核检查行（确定性；与复核指南 §4 清单同构）。 */
  checks: VerifyCheck[]
  reviewOk: boolean
  /** P1b 验签检查行（信任根带外按次传入；未传 → 空，signatureOk=null 显式未执行）。 */
  signatureChecks: VerifyCheck[]
  signatureOk: boolean | null
  manifest: RunExportManifest | null
  run: RunRecord | null
  report: RunReport | null
  chain: AuditReviewChain | null
  notes: string[]
}

function requireSafeRunId(runId: unknown): string {
  // 拒点开头（`.meta`/`.tmp-`/`.old-` 为换入命名空间保留前缀）：读写两侧同口径
  if (!isSafeRunId(runId) || String(runId).startsWith('.')) {
    throw new PackageStoreError('INVALID_ARGS', `runId 非法（单段安全路径、拒点开头保留前缀）: ${String(runId)}`)
  }
  return runId
}

/** 导入目录（workspace 相对 locator + 绝对目录）。 */
export function auditImportsDir(root: string, runId: string): { dir: string; locator: string } {
  const id = requireSafeRunId(runId)
  return {
    dir: join(root, RUNS_DIR, RUNS_IMPORTS_DIR, id),
    locator: `${RUNS_DIR}/${RUNS_IMPORTS_DIR}/${id}`,
  }
}

/**
 * 包内文件名围栏：平面文件名 + isSafeRelPath（拒 `:`——封死 NTFS ADS 旁路流，
 * 同 store.ts ADS 威胁模型）+ Windows 非法符/控制符 + 点开头保留前缀（`.tmp-`/
 * `.old-`/`.meta` 为换入命名空间，不得与 runId 撞名）+ 尾点尾空格（Win32 归一化
 * 同族覆盖）+ 保留设备名（写入期才失败会毁导入）。
 */
function isFlatName(name: string): boolean {
  return name !== ''
    && !/[\\/\x00-\x1f]/.test(name)
    && !/[?*<>|"]/.test(name)
    && !name.startsWith('.')
    && !/[. ]$/.test(name)
    && !/^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
    && isSafeRelPath(name)
}

/**
 * 导入输入校验 + runId 推定（纯校验不落盘；wire 层 strict 归属预检复用）。
 * runId 从 `<runId>-manifest.json`（权威）或唯一 `<runId>.json` 文件名推定；
 * 全部文件名须带该 runId 前缀。manifest 坏 JSON → PACKAGE_MALFORMED。
 */
export function detectAuditPackageRunId(files: AuditPackageFileInput[]): string {
  if (!Array.isArray(files) || files.length === 0) {
    throw new PackageStoreError('INVALID_ARGS', '导入文件为空')
  }
  const seen = new Set<string>()
  for (const f of files) {
    if (f === null || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.content !== 'string') {
      throw new PackageStoreError('INVALID_ARGS', '导入文件须为 { name, content } 文本项')
    }
    if (!isFlatName(f.name)) {
      throw new PackageStoreError('INVALID_ARGS', `包内文件名非法（平面文件名，拒 ADS 流/Windows 非法符）: ${f.name}`)
    }
    // 重复名后写覆盖会虚列回执（Win32 大小写归一 + 尾点/尾空格归一同族，统一按小写判重）
    const key = f.name.toLowerCase()
    if (seen.has(key)) {
      throw new PackageStoreError('INVALID_ARGS', `重复的包内文件名（含大小写/归一同族）: ${f.name}`)
    }
    seen.add(key)
  }
  // runId 推定：manifest 权威；否则唯一 <runId>.json
  const names = files.map((f) => f.name)
  const manifestNames = names.filter((n) => n.endsWith('-manifest.json'))
  let runId: string | undefined
  if (manifestNames.length > 1) {
    throw new PackageStoreError('INVALID_ARGS', `多份 manifest：${manifestNames.join(', ')}`)
  }
  if (manifestNames.length === 1) {
    let body: { runId?: unknown }
    try {
      body = JSON.parse(files.find((f) => f.name === manifestNames[0])!.content) as { runId?: unknown }
    } catch {
      throw new PackageStoreError('PACKAGE_MALFORMED', `manifest 不是合法 JSON: ${manifestNames[0]}`)
    }
    // JSON 字面量 null/数组等非对象形同 PACKAGE_MALFORMED（不得裸抛属性访问）
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new PackageStoreError('PACKAGE_MALFORMED', `manifest 非对象形: ${manifestNames[0]}`)
    }
    runId = typeof body.runId === 'string' ? body.runId : undefined
    if (runId === undefined) {
      throw new PackageStoreError('INVALID_ARGS', 'manifest 缺 runId')
    }
    if (!names.includes(`${runId}-manifest.json`)) {
      throw new PackageStoreError('INVALID_ARGS', `manifest runId 与文件名不符: ${runId}`)
    }
  } else {
    // 裸 <runId>.json：候选 = 去 .json 后过 isSafeRunId（runId 本身含连字符，不可按“无连字符”筛）
    const ids = names
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -'.json'.length))
      .filter((id) => isSafeRunId(id))
    if (ids.length !== 1) {
      throw new PackageStoreError('INVALID_ARGS', '无法推定 runId（缺 manifest 且无唯一 <runId>.json）')
    }
    runId = ids[0]
  }
  const id = requireSafeRunId(runId)
  for (const n of names) {
    if (n !== `${id}.json` && !n.startsWith(`${id}-`)) {
      throw new PackageStoreError('INVALID_ARGS', `文件名不属该 runId（${id}）: ${n}`)
    }
  }
  return id
}

/** 换入/归属元数据命名空间（runs/imports/.meta/）：点开头为围栏保留前缀（runId 拒点开头），
 *  与包目录/成员名永不撞名——tmp/old/sidecar 均落此，杜绝「换入清理递归删他人活导入」。 */
const IMPORT_META_DIR = '.meta'

function auditImportMetaRoot(root: string): string {
  return join(root, RUNS_DIR, RUNS_IMPORTS_DIR, IMPORT_META_DIR)
}

/**
 * 外部审计包导入：纯落盘——逐字节照写 `runs/imports/<runId>/`，不补服务端数据。
 * 同 runId 重导入 = 整目录替换：临时目录写全后旧目录改名让位再换入——
 * 写入期失败不毁旧导入；让位/换入失败回滚旧导入；tmp/old 残骸尽力清（.meta 命名空间内）。
 */
export function importAuditPackageFiles(root: string, files: AuditPackageFileInput[]): AuditImportResult {
  const id = detectAuditPackageRunId(files)
  const { dir, locator } = auditImportsDir(root, id)
  const metaRoot = auditImportMetaRoot(root)
  const tmp = join(metaRoot, `.tmp-${id}`)
  const old = join(metaRoot, `.old-${id}`)
  rmSync(tmp, { recursive: true, force: true })
  rmSync(old, { recursive: true, force: true })
  mkdirSync(metaRoot, { recursive: true })
  try {
    mkdirSync(tmp, { recursive: true })
    for (const f of files) {
      writeFileSync(join(tmp, f.name), f.content, 'utf8')
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true })
    throw e
  }
  // 旧导入先改名让位（可回滚），换入成功后再删旧
  const hadOld = existsSync(dir)
  try {
    if (hadOld) renameSync(dir, old)
    renameSync(tmp, dir)
  } catch (e) {
    if (hadOld && existsSync(old) && !existsSync(dir)) renameSync(old, dir)
    rmSync(tmp, { recursive: true, force: true })
    throw e
  }
  rmSync(old, { recursive: true, force: true })
  return { runId: id, locator, files: [...files.map((f) => f.name)].sort() }
}

/** 导入归属 sidecar（平台侧元数据，不入包目录、不进复核对账面）：strict 隔离用。 */
export function auditImportBindingPath(root: string, runId: string): string {
  const id = requireSafeRunId(runId)
  return join(auditImportMetaRoot(root), `${id}.binding.json`)
}

export function writeAuditImportBinding(root: string, runId: string, binding: string): void {
  mkdirSync(auditImportMetaRoot(root), { recursive: true })
  writeFileSync(auditImportBindingPath(root, runId), `${JSON.stringify({ accessBinding: binding }, null, 2)}\n`, 'utf8')
}

/** 读导入归属；缺失/坏形 → null（strict 判归属时 fail-closed）。 */
export function readAuditImportBinding(root: string, runId: string): string | null {
  const file = auditImportBindingPath(root, runId)
  if (!existsSync(file)) return null
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { accessBinding?: unknown }
    return typeof doc.accessBinding === 'string' ? doc.accessBinding : null
  } catch {
    return null
  }
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function readJson(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** run 内形守卫（元素级，gap-4 同口径延伸到内形）：外部包 run 只过 isRunRecord 浅形，
 *  坏内形不得让 ruleBasisDigest/buildRunReport 重算裸抛——按「不可复算」口径落检查行。 */
function runInnerShapeOk(run: RunRecord): boolean {
  const res = run.result as unknown
  if (res === null || typeof res !== 'object') return false
  const r = res as Record<string, unknown>
  if (!Array.isArray(r.ruleHitLog) || !Array.isArray(r.candidates)) return false
  if (!r.ruleHitLog.every((l) => l !== null && typeof l === 'object')) return false
  if (r.audit === null || typeof r.audit !== 'object') return false
  const audit = r.audit as Record<string, unknown>
  if (!Array.isArray(audit.checks) || !Array.isArray(audit.forbiddenPhraseHits)) return false
  if (!audit.checks.every((c) => c !== null && typeof c === 'object')) return false
  if (!audit.forbiddenPhraseHits.every((h) => h !== null && typeof h === 'object')) return false
  if (run.datasetSummary === null || typeof run.datasetSummary !== 'object') return false
  return r.candidates.every((c) => {
    if (c === null || typeof c !== 'object') return false
    const cand = c as Record<string, unknown>
    return Array.isArray(cand.hitRuleIds)
      && Array.isArray(cand.evidenceChains)
      && Array.isArray(cand.narrative)
      && Array.isArray(cand.pendingChecks)
      && cand.evidenceChains.every((e) => e !== null && typeof e === 'object')
      && cand.pendingChecks.every((p) => p !== null && typeof p === 'object')
  })
}

function isManifestShape(v: unknown, runId: string): v is RunExportManifest {
  if (v === null || typeof v !== 'object') return false
  const m = v as Partial<RunExportManifest>
  return m.kind === 'RunExportManifest'
    && m.runId === runId
    && Array.isArray(m.files)
    // 元素形守卫（gap-4 同口径）：坏元素不得在对账循环裸抛
    && m.files.every((e) => e !== null && typeof e === 'object'
      && typeof (e as { name?: unknown }).name === 'string'
      && typeof (e as { sha256?: unknown }).sha256 === 'string')
    && typeof m.fingerprints?.ruleFingerprint === 'string'
}

/**
 * 复核投影（纯读包）：只读 `runs/imports/<runId>/`——工作区同名 run 不回填。
 * trustRoot 带外按次传入；未传 → 验签显式未执行（signatureOk=null）。
 */
export function buildAuditReviewView(
  root: string,
  runId: unknown,
  opts?: { trustRoot?: TrustRoot },
): AuditReviewView {
  const id = requireSafeRunId(runId)
  const { dir } = auditImportsDir(root, id)
  if (!existsSync(dir)) {
    throw new PackageStoreError('NOT_FOUND', `未导入的审计包: ${id}`)
  }
  const notes: string[] = []
  const files: AuditReviewFileRow[] = []
  // 枚举含非普通文件条目（子目录/链接）：lstat 不跟随链接（断链不抛、链接计入游离件），
  // 枚举期 fs 竞态兜底不裸抛——一并计入游离件，不得逃过 no-unlisted-members
  const onDisk: string[] = []
  for (const n of readdirSync(dir)) {
    try {
      if (lstatSync(join(dir, n)).isFile()) onDisk.push(n)
      else files.push({ name: n, role: 'unlisted', present: true, ok: false })
    } catch {
      files.push({ name: n, role: 'unlisted', present: true, ok: false })
    }
  }
  onDisk.sort()

  // manifest（自述件，不自列于 files）
  const manifestName = `${id}-manifest.json`
  const manifestRaw = existsSync(join(dir, manifestName)) ? readJson(join(dir, manifestName)) : null
  const manifestOk = isManifestShape(manifestRaw, id)
  const manifest = manifestOk ? manifestRaw : null
  if (manifestRaw !== null && !manifestOk) {
    notes.push(`manifest 坏形（缺 kind/runId/files/fingerprints.ruleFingerprint 或 runId 不符）: ${manifestName}`)
  }

  // 对账表：登记成员 + 自述件 + 游离件
  const listed = new Map<string, string>()
  for (const e of manifest?.files ?? []) listed.set(e.name, e.sha256)
  // manifest/sig 自列于 files = 清单格式缺陷（导出口径「签名/manifest 不自列」）
  const selfListed = [manifestName, `${id}-manifest.sig.json`].filter((n) => listed.has(n))
  if (selfListed.length > 0) {
    notes.push(`manifest.json#/files 不得自列 ${selfListed.join('、')}（manifest/sig 不自列）`)
  }
  for (const name of onDisk) {
    if (name === manifestName) {
      files.push({
        name,
        role: 'manifest',
        present: true,
        sha256: sha256Of(readFileSync(join(dir, name))),
        ok: !listed.has(name),
      })
      continue
    }
    if (name === `${id}-manifest.sig.json`) {
      files.push({
        name,
        role: 'signature',
        present: true,
        sha256: sha256Of(readFileSync(join(dir, name))),
        ok: !listed.has(name),
      })
      continue
    }
    const listedSha = listed.get(name)
    const sha = sha256Of(readFileSync(join(dir, name)))
    if (listedSha === undefined) {
      files.push({ name, role: 'unlisted', present: true, sha256: sha, ok: false })
      continue
    }
    files.push({ name, role: 'member', present: true, sha256: sha, listedSha256: listedSha, ok: sha === listedSha })
  }
  for (const [name, listedSha] of listed) {
    if (!onDisk.includes(name)) {
      files.push({ name, role: 'member', present: false, listedSha256: listedSha, ok: false })
    }
  }
  files.sort((a, b) => (a.name < b.name ? -1 : 1))

  // 包内解析（坏形/缺失显式落 notes，不回填工作区）
  const runRaw = existsSync(join(dir, `${id}.json`)) ? readJson(join(dir, `${id}.json`)) : null
  const run = runRaw !== null && isRunRecord(runRaw) ? runRaw : null
  if (run === null) notes.push(`缺 ${id}.json（RunRecord）或其坏形——计算过程无法复核`)
  const runInnerOk = run !== null && runInnerShapeOk(run)
  const reportRaw = existsSync(join(dir, `${id}-report.json`)) ? readJson(join(dir, `${id}-report.json`)) : null
  const report = reportRaw !== null && typeof reportRaw === 'object' ? (reportRaw as RunReport) : null
  if (report === null) notes.push(`缺 ${id}-report.json（RunReport）或其坏形`)
  const chainRaw = existsSync(join(dir, `${id}-chain.json`)) ? readJson(join(dir, `${id}-chain.json`)) : null
  const chain: AuditReviewChain | null =
    chainRaw !== null && typeof chainRaw === 'object'
      ? {
          decisions: Array.isArray((chainRaw as { decisions?: unknown }).decisions)
            // 元素形守卫（gap-4 同口径）：坏元素兜成空对象进视图，绑定检查如实 fail，不裸抛
            ? (chainRaw as { decisions: unknown[] }).decisions.map((d) =>
                (d !== null && typeof d === 'object' ? d : {}) as AuditReviewChain['decisions'][number])
            : [],
          proposals: Array.isArray((chainRaw as { proposals?: unknown }).proposals)
            ? (chainRaw as { proposals: unknown[] }).proposals as JsonValue[]
            : [],
          actions: Array.isArray((chainRaw as { actions?: unknown }).actions)
            ? (chainRaw as { actions: unknown[] }).actions as JsonValue[]
            : [],
        }
      : null
  if (chain === null) notes.push(`缺 ${id}-chain.json（治理链）——无人审决定可复核（可选成员）`)

  const membersOk = files.filter((f) => f.role !== 'unlisted').every((f) => f.ok)
  const unlisted = files.filter((f) => f.role === 'unlisted')
  let ruleFpOk = false
  let reportSame = false
  if (runInnerOk) {
    if (manifest !== null) {
      try {
        ruleFpOk = ruleBasisDigest(run!) === manifest.fingerprints.ruleFingerprint
      } catch {
        ruleFpOk = false
      }
    }
    if (report !== null) {
      // 键序无关比较：canonicalJson（对象键递归排序）；先 JSON 往返归一——
      // 显式 undefined 值键在序列化中不存在，不得被 canonicalJson 编为 null 误判不同源。
      let compared = false
      try {
        reportSame =
          canonicalJson(JSON.parse(JSON.stringify(buildRunReport(run!)))) === canonicalJson(report)
        compared = true
      } catch {
        reportSame = false
      }
      // 归因区分：重投影抛错是「不可复算」，不是「不同源」
      if (compared && !reportSame) {
        notes.push(`报表不同源：${id}-report.json 与 run.json 重投影不一致（数值以 run.json 为准）`)
      }
      if (!compared) {
        notes.push('report 重投影抛错——不可复算（与「不同源」区分归因）')
      }
    }
  } else if (run !== null) {
    notes.push('run.json 内形坏（candidates/ruleHitLog/audit 等元素形不符）——计算过程不可复算')
  }
  const decisions = chain?.decisions ?? []
  const decisionsBound =
    decisions.length === 0 ||
    decisions.every((d) => typeof d.reviewer === 'string' && d.reviewer !== ''
      && typeof d.ruleFingerprint === 'string' && d.ruleFingerprint !== '')
  const mapping = (run?.mappingReceipt ?? null) !== null
  const audit = run?.result?.audit
  // 三层闭合锚定 O1/O2/O3_CLOSED + 禁语零命中（与引擎 audit.passed 同口径）；
  // DATA_TRUST/FEATURE_RECOMPUTED 等附加项「未闭合」是诚实数据态，在人审面如实展示，不作包缺陷。
  const CLOSURE_CHECKS = ['O1_CLOSED', 'O2_CLOSED', 'O3_CLOSED']
  // 并入内形降级路径：坏内形不得让 filter 裸抛（gap-4 同口径）
  const closureRows = runInnerOk
    ? (audit?.checks ?? []).filter((c) => CLOSURE_CHECKS.includes(c.check))
    : []
  const auditClosed =
    runInnerOk &&
    closureRows.length === CLOSURE_CHECKS.length &&
    closureRows.every((c) => c.closed === true) &&
    (audit?.forbiddenPhraseHits ?? []).length === 0

  // score-recompute（drill-F1 降权可复算）：clamp(ΣruleHitLog.score × weightFactor) = riskScore。
  // 旧记录缺 weightFactor 且求和不符 → 「不可复算」如实归因，不冒充一致。
  let scoreRecomputeOk = false
  let scoreRecomputeDetail = 'run.json 缺失或内形坏——分数不可复算（见 notes）'
  if (runInnerOk && run !== null) {
    const sumBy = new Map<string, number>()
    // 形守卫（二轮审查#1）：h.score 非有限数会被 + 串接/Number 强转——单条假报一致、
    // 多条串接后 toFixed 裸抛。坏形出检查行，不裸抛、不冒充一致。
    let logShapeOk = true
    for (const h of run.result.ruleHitLog) {
      if (typeof h.candidateId !== 'string' || typeof h.score !== 'number' || !Number.isFinite(h.score)) {
        logShapeOk = false
        break
      }
      sumBy.set(h.candidateId, (sumBy.get(h.candidateId) ?? 0) + h.score)
    }
    const bad: string[] = []
    let downweighted = 0
    if (!logShapeOk) {
      bad.push('ruleHitLog 元素形坏，不可复算（candidateId 须为字符串、score 须为有限数）')
    }
    // 反向归属闭合（四轮审查#1）：诚实运行中每条 ruleHitLog 必归属某输出候选（引擎 1:1 产出），
    // 游离流水（含 candidateId 键型错配）= 删候选/篡改的确定性痕迹——同构文件面 no-unlisted-members。
    if (logShapeOk) {
      const candIdSet = new Set(run.result.candidates.map((c) => c.candidateId))
      const orphans = run.result.ruleHitLog.filter((h) => !candIdSet.has(h.candidateId))
      if (orphans.length > 0) {
        const keys = [...new Set(orphans.map((h) => h.candidateId))].join('、')
        bad.push(`游离计分流水 ${orphans.length} 条（candidateId 不属任何候选：${keys}）`)
      }
    }
    for (const c of logShapeOk ? run.result.candidates : []) {
      // 形守卫（本地审查#2）：riskScore 非有限数不得冒充复算一致——null 会被减法强转 0
      if (typeof c.riskScore !== 'number' || !Number.isFinite(c.riskScore)) {
        bad.push(`${c.candidateId} riskScore 形坏，不可复算`)
        continue
      }
      const sum = sumBy.get(c.candidateId) ?? 0
      // 三分态（三轮审查#1）：缺省 / 完好 / 形坏——形坏一律判缺陷（不得当缺省静默容忍），
      // 归因如实区分「形坏」与「缺失/未随包」（同块 riskScore/元素形坏口径）
      const factorOk = typeof c.weightFactor === 'number' && Number.isFinite(c.weightFactor)
      const factorMalformed = c.weightFactor !== undefined && !factorOk
      const hitsArr = Array.isArray(c.exclusionHits) ? c.exclusionHits : null
      const hitsMalformed = c.exclusionHits !== undefined && hitsArr === null
      if (factorMalformed) {
        bad.push(`${c.candidateId} weightFactor 形坏，不可复算（须为有限数）`)
        continue
      }
      if (hitsMalformed) {
        bad.push(`${c.candidateId} exclusionHits 形坏，不可复算（须为数组）`)
        continue
      }
      const hasFactor = factorOk
      if (hasFactor && (c.weightFactor as number) !== 1) downweighted += 1
      // 降权记录对账（本地审查#1）：exclusionHits 因子连乘须等于 weightFactor，矛盾即缺陷
      const hits = hitsArr
      if (hits !== null) {
        const hitsOk = hits.every(
          (h) => h != null && typeof h.ruleId === 'string' && typeof h.factor === 'number' && Number.isFinite(h.factor),
        )
        if (!hitsOk) {
          bad.push(`${c.candidateId} 降权记录自相矛盾（exclusionHits 元素形坏）`)
          continue
        }
        const product = hits.reduce((f, h) => f * h.factor, 1)
        if (hasFactor && Math.abs(product - (c.weightFactor as number)) > 1e-12) {
          bad.push(`${c.candidateId} 降权记录自相矛盾（ΠexclusionHits.factor=${product.toFixed(4)}≠weightFactor=${c.weightFactor}）`)
          continue
        }
        if (!hasFactor && hits.length > 0) {
          bad.push(`${c.candidateId} 降权记录自相矛盾（exclusionHits 在场但 weightFactor 缺失）`)
          continue
        }
      } else if (hasFactor && (c.weightFactor as number) !== 1) {
        bad.push(`${c.candidateId} 降权记录自相矛盾（weightFactor≠1 但 exclusionHits 缺失）`)
        continue
      }
      const expected = Math.min(1, Math.max(0, sum * (hasFactor ? (c.weightFactor as number) : 1)))
      if (Math.abs(expected - c.riskScore) <= 1e-9) continue
      if (!hasFactor) {
        bad.push(`${c.candidateId} 降权因子未随包，不可复算（ΣruleHitLog=${sum.toFixed(4)}≠riskScore=${c.riskScore}）`)
      } else {
        bad.push(`${c.candidateId} 复算不一致（Σ×weightFactor=${expected.toFixed(4)}≠riskScore=${c.riskScore}）`)
      }
    }
    scoreRecomputeOk = bad.length === 0
    scoreRecomputeDetail = scoreRecomputeOk
      ? `clamp(ΣruleHitLog.score × weightFactor) = riskScore 逐候选一致（${run.result.candidates.length} 候选 / ${run.result.ruleHitLog.length} 条流水全归属，降权 ${downweighted}）`
      : bad.join('；')
  }

  const checks: VerifyCheck[] = [
    {
      name: 'manifest-shape',
      ok: manifestOk,
      detail: `${manifestName}#/kind,runId,files,fingerprints.ruleFingerprint 形守卫`,
    },
    {
      name: 'members-intact',
      ok: manifest !== null && membersOk,
      detail: 'manifest.json#/files 逐文件 sha256 对照（缺文件/改字节即不符）',
    },
    {
      name: 'no-unlisted-members',
      ok: unlisted.length === 0,
      detail: unlisted.length === 0 ? '无游离未登记成员' : `未登记成员: ${unlisted.map((f) => f.name).join(', ')}`,
    },
    {
      name: 'rule-fingerprint-recompute',
      ok: ruleFpOk,
      detail: runInnerOk
        ? 'manifest.json#/fingerprints/ruleFingerprint 对 run.json#/result/ruleHitLog 重算'
        : 'run.json 缺失或内形坏——指纹不可复算（见 notes）',
    },
    {
      name: 'score-recompute',
      ok: scoreRecomputeOk,
      detail: scoreRecomputeDetail,
    },
    {
      name: 'report-same-source',
      ok: reportSame,
      detail: runInnerOk && report !== null
        ? `${id}-report.json 对 run.json 纯投影重算逐字段一致`
        : 'run/report 缺失或内形坏——同源性不可核（见 notes）',
    },
    {
      name: 'audit-closure',
      ok: auditClosed,
      detail: runInnerOk
        ? 'run.json#/result/audit：O1/O2/O3_CLOSED 全闭合且禁语扫描零命中（附加审计项状态见人审面，不作包缺陷）'
        : 'run.json 缺失或内形坏——三层闭合不可核（见 notes）',
    },
    {
      name: 'human-decision-covered',
      ok: decisionsBound,
      detail: decisions.length === 0
        ? 'chain 决定为空（本轮无人审决定）'
        : `${decisions.length} 条决定 reviewer/ruleFingerprint 齐全（chain.json#/decisions[]）`,
    },
    {
      name: 'mapping-receipt',
      ok: mapping,
      detail: mapping
        ? 'run.json#/mappingReceipt（provenance/sourceAnchor/诊断计数）'
        : '缺 run.json#/mappingReceipt——数据来源不可指认（数据层证据缺，复核指南 §4⑤ 不满足；未声明来源的诚实不落键态亦然）',
    },
  ]

  // 验签（P1b）：信任根带外按次传入；未传显式「未执行」，不冒充通过
  const signed = onDisk.includes(`${id}-manifest.sig.json`)
  let signatureChecks: VerifyCheck[] = []
  let signatureOk: boolean | null = null
  if (opts?.trustRoot !== undefined && opts.trustRoot !== null) {
    const vr = verifyAuditPackage(dir, opts.trustRoot, { runId: id })
    signatureChecks = vr.checks
    signatureOk = vr.ok
  } else if (signed) {
    notes.push('验签未执行：信任根（trust-root.json）为带外文件，未随包提供——可验签口径不成立')
  } else {
    notes.push(`未签包（P1a 可复核口径；P1b 可验签需 ${id}-manifest.sig.json）`)
  }

  return {
    runId: id,
    signed,
    files,
    checks,
    reviewOk: checks.every((c) => c.ok),
    signatureChecks,
    signatureOk,
    manifest,
    run,
    report,
    chain,
    notes,
  }
}
