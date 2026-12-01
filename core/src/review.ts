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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRunReport, type RunReport } from './report.js'
import {
  isRunRecord,
  isSafeRunId,
  ruleBasisDigest,
  RUNS_DIR,
  type RunExportManifest,
  type RunRecord,
} from './runstore.js'
import { PackageStoreError } from './store.js'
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
    [k: string]: unknown
  }>
  proposals: unknown[]
  actions: unknown[]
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
  if (!isSafeRunId(runId)) {
    throw new PackageStoreError('INVALID_ARGS', `runId 非法（须为单段安全路径）: ${String(runId)}`)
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

/** 包内文件名必须平面、无分隔符（清单成员名直拼 runId，防路径段注入）。 */
function isFlatName(name: string): boolean {
  return name !== '' && !/[\\/]/.test(name) && name !== '.' && name !== '..' && !name.includes('\0')
}

/**
 * 外部审计包导入：纯落盘——逐字节照写 `runs/imports/<runId>/`，不补服务端数据。
 * runId 从 `<runId>-manifest.json`（权威）或唯一 `<runId>.json` 文件名推定；
 * 全部文件名须带该 runId 前缀，否则 INVALID_ARGS。同 runId 重导入 = 整目录替换
 * （确定性覆盖，不留旧成员）。
 */
export function importAuditPackageFiles(root: string, files: AuditPackageFileInput[]): AuditImportResult {
  if (!Array.isArray(files) || files.length === 0) {
    throw new PackageStoreError('INVALID_ARGS', '导入文件为空')
  }
  for (const f of files) {
    if (f === null || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.content !== 'string') {
      throw new PackageStoreError('INVALID_ARGS', '导入文件须为 { name, content } 文本项')
    }
    if (!isFlatName(f.name)) {
      throw new PackageStoreError('INVALID_ARGS', `包内文件名非法（须为平面文件名）: ${f.name}`)
    }
  }
  // runId 推定：manifest 权威；否则唯一 <runId>.json
  const names = files.map((f) => f.name)
  const manifestNames = names.filter((n) => n.endsWith('-manifest.json'))
  let runId: string | undefined
  if (manifestNames.length > 1) {
    throw new PackageStoreError('INVALID_ARGS', `多份 manifest：${manifestNames.join(', ')}`)
  }
  if (manifestNames.length === 1) {
    const body = JSON.parse(files.find((f) => f.name === manifestNames[0])!.content) as { runId?: unknown }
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
  const { dir, locator } = auditImportsDir(root, id)
  // 确定性重导入：整目录替换（旧成员不残留——游离成员检查不被历史污染）
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const written = [...names].sort()
  for (const f of files) {
    writeFileSync(join(dir, f.name), f.content, 'utf8')
  }
  return { runId: id, locator, files: written }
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

function isManifestShape(v: unknown, runId: string): v is RunExportManifest {
  if (v === null || typeof v !== 'object') return false
  const m = v as Partial<RunExportManifest>
  return m.kind === 'RunExportManifest'
    && m.runId === runId
    && Array.isArray(m.files)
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
  const onDisk = readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile()).sort()

  // manifest（自述件，不自列于 files）
  const manifestName = `${id}-manifest.json`
  const manifestRaw = existsSync(join(dir, manifestName)) ? readJson(join(dir, manifestName)) : null
  const manifestOk = isManifestShape(manifestRaw, id)
  const manifest = manifestOk ? manifestRaw : null
  if (manifestRaw !== null && !manifestOk) {
    notes.push(`manifest 坏形（缺 kind/runId/files/fingerprints.ruleFingerprint 或 runId 不符）: ${manifestName}`)
  }

  // 对账表：登记成员 + 自述件 + 游离件
  const files: AuditReviewFileRow[] = []
  const listed = new Map<string, string>()
  for (const e of manifest?.files ?? []) listed.set(e.name, e.sha256)
  for (const name of onDisk) {
    if (name === manifestName) {
      files.push({ name, role: 'manifest', present: true, sha256: sha256Of(readFileSync(join(dir, name))), ok: true })
      continue
    }
    if (name === `${id}-manifest.sig.json`) {
      files.push({ name, role: 'signature', present: true, sha256: sha256Of(readFileSync(join(dir, name))), ok: true })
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
  const reportRaw = existsSync(join(dir, `${id}-report.json`)) ? readJson(join(dir, `${id}-report.json`)) : null
  const report = reportRaw !== null && typeof reportRaw === 'object' ? (reportRaw as RunReport) : null
  if (report === null) notes.push(`缺 ${id}-report.json（RunReport）或其坏形`)
  const chainRaw = existsSync(join(dir, `${id}-chain.json`)) ? readJson(join(dir, `${id}-chain.json`)) : null
  const chain: AuditReviewChain | null =
    chainRaw !== null && typeof chainRaw === 'object'
      ? {
          decisions: Array.isArray((chainRaw as { decisions?: unknown }).decisions)
            ? ((chainRaw as { decisions: AuditReviewChain['decisions'] }).decisions)
            : [],
          proposals: Array.isArray((chainRaw as { proposals?: unknown }).proposals)
            ? (chainRaw as { proposals: unknown[] }).proposals
            : [],
          actions: Array.isArray((chainRaw as { actions?: unknown }).actions)
            ? (chainRaw as { actions: unknown[] }).actions
            : [],
        }
      : null
  if (chain === null) notes.push(`缺 ${id}-chain.json（治理链）——无人审决定可复核（可选成员）`)

  const membersOk = files.filter((f) => f.role === 'member').every((f) => f.ok)
  const unlisted = files.filter((f) => f.role === 'unlisted')
  const ruleFpOk =
    run !== null && manifest !== null && ruleBasisDigest(run) === manifest.fingerprints.ruleFingerprint
  const reportSame =
    run !== null && report !== null && JSON.stringify(buildRunReport(run)) === JSON.stringify(report)
  if (!reportSame && run !== null && report !== null) {
    notes.push(`报表不同源：${id}-report.json 与 run.json 重投影不一致（数值以 run.json 为准）`)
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
  const closureRows = (audit?.checks ?? []).filter((c) => CLOSURE_CHECKS.includes(c.check))
  const auditClosed =
    audit !== undefined &&
    closureRows.length === CLOSURE_CHECKS.length &&
    closureRows.every((c) => c.closed === true) &&
    (audit.forbiddenPhraseHits ?? []).length === 0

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
      detail: 'manifest.json#/fingerprints/ruleFingerprint 对 run.json#/result/ruleHitLog 重算',
    },
    {
      name: 'report-same-source',
      ok: reportSame,
      detail: `${id}-report.json 对 run.json 纯投影重算逐字段一致`,
    },
    {
      name: 'audit-closure',
      ok: auditClosed,
      detail: 'run.json#/result/audit：O1/O2/O3_CLOSED 全闭合且禁语扫描零命中（附加审计项状态见人审面，不作包缺陷）',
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
      detail: 'run.json#/mappingReceipt（provenance/sourceAnchor/诊断计数）',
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
