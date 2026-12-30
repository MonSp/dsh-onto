#!/usr/bin/env node
/**
 * dsh-onto CLI —— 业务本体建模平台命令行入口（规范 §11.1.8）。
 *
 *   dsh-onto package create --name aml-analysis --version 1.0.0 --domain AML [--root <ws>]
 *   dsh-onto package list [--root <ws>]
 *   dsh-onto package fork --name N --from V --to V2 [--root <ws>]
 *   dsh-onto package review --name N --version V          # DRAFT → IN_REVIEW
 *   dsh-onto package issue --name N --version V --by <human> [--note ...]   仅人工
 *   dsh-onto package export --name N --version V --out F.json
 *   dsh-onto package import --in F.json
 *   dsh-onto validate <versionDir>                        # quality-report.json
 *   dsh-onto review-metrics [--package N] [--data-dir D]  # 审核/认证/签发计量聚合（JSON + 摘要）
 *   dsh-onto derive <versionDir>                          # derived/** + manifest
 *   dsh-onto gate <versionDir>                            # 加载门禁（DERIVED_DRIFT）
 *   dsh-onto run <versionDir> <scenarioId> --data run.json [--out result.json]
 *   dsh-onto runs list|show <runId>|compare <a> <b>|export <runId> [--root <ws>]
 *   dsh-onto knowledge upload --package P --type T --name N --file F [--root <ws>]
 *   dsh-onto knowledge parse --source <id> [--llm heuristic|deepseek] [--root <ws>]
 *   dsh-onto knowledge queue [--package P] [--root <ws>]
 *   dsh-onto knowledge review --id <cid> --action approve|reject|merge [--merge-into NAME]
 *   dsh-onto knowledge materialize --dir <versionDir> --ids a,b,c [--root <ws>]
 *   dsh-onto k tag register --tag T [--description ...] [--by ...]
 *   dsh-onto k draft --file <draft.json> [--tag T]
 *   dsh-onto k review --id <cid> --action approve|reject|merge
 *   dsh-onto k materialize --ids a,b,c          # approved K 草案 → 新不可变 K 版本
 *   dsh-onto k versions | k show --version <kver>
 *   dsh-onto k transition --version <kver> --to IN_REVIEW|ISSUED [--by <human>]
 *   dsh-onto migrate-k --dir <versionDir> [--root <ws>] [--tag <TAG>] [--by <who>] [--dry-run]
 *       （存量包内 O1 → K 草案提案：入 K 队列走人审；K 已有且一致跳过、不一致出 update 对齐提案）
 *   dsh-onto exp recall --dir <versionDir> --scenario <SCN> --data run.json [--top-k N] [--threshold T]
 *   dsh-onto exp annotate --dir <versionDir> --run <runId> --outcome success|partial|failure|pending-human
 *                         [--reason R] [--counterexample [true|false]] [--reused-from <runId>] [--review-focus a,b]
 *   dsh-onto exp diff --dir <versionDir> --scenario <SCN> --data run.json --source <runId>
 *   dsh-onto exp list
 *   dsh-onto exp abstract --dir <versionDir> [--min-cluster N] [--include-prior-versions] [--data-dir <knowledgeRoot>]
 *   dsh-onto exp compress [--retain-days N] [--apply]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DERIVED_FILES, derivePackage } from './derive.js'
import {
  abstractCounterexampleDrafts,
  abstractSkillDrafts,
  buildDiffTable,
  buildTaskSignature,
  compressExperiences,
  experienceFromRun,
  isLegacySignature,
  listExperienceNotes,
  loadExperienceNote,
  retrieveSimilar,
  saveExperienceNote,
  upgradeLegacySignature,
} from './experience.js'
import { KnowledgeStore } from './knowledge.js'
import { KStore, emptyKnowledgeSnapshot, normalizeKTag } from './kstore.js'
import { elementContentDigest } from './knowledge-ref.js'
import { DeepSeekLlm, HeuristicLlm } from './llm.js'
import { verifyDerived } from './loadgate.js'
import { collectReviewMetrics } from './review-metrics.js'
import { buildGeneralizationReport, listExposures, recordExposure, unitKeyOf, type GeneralizationQuestionRef, type GeneralizationReport } from './generalization.js'
import { buildRepairProposal, type RepairProposal } from './repair.js'
import { draftsFromExploration, exploreSourceRows, probeRows, suggestSourceMaps } from './explore.js'
import {
  buildAblationTable,
  buildRunRecord,
  compareRunRecords,
  datasetDigest,
  deriveJudgeObservation,
  exportAuditPackage,
  goldenDigest,
  judgeAnswer,
  judgeRun,
  listEvalLedger,
  listGoldenAccess,
  listRunRecords,
  loadRunRecord,
  readGolden,
  reportEvalMetrics,
  saveGolden,
  saveRunRecord,
  type AblationTag,
  type AnswerJudgeGolden,
  type EvalAttachment,
  type EvalJudgmentEntry,
  type RunRecord,
} from './runstore.js'
import { generateTrustKeyPair, signAuditPackage, signPackageManifest, verifyAuditPackage, type TrustRoot } from './trust.js'
import { runScenario } from './scenario.js'
import {
  extractPageItems,
  extractSnapshotRows,
  fetchShapeRows,
  previewSourceMaps,
  readPath,
  shapeCollectionKeys,
} from './sourcemap.js'
import { runReplay } from './replay.js'
import { generatePlugin } from './scaffold.js'
import { changeImpact } from './features.js'
import { loadPackage, loadPackageDetailed, PackageWorkspace, readPackageMeta, savePackage } from './store.js'
import type { ApiShape, DraftStatus, KTargetKind, OntologyPackage, RuntimeDataset, SourceType, JsonValue } from './types.js'
import { SOURCE_TYPES } from './types.js'
import { buildQualityReport, writeQualityReport, assertIssueReady, certifyElement } from './validate.js'
import { parseArgs as nodeParseArgs } from 'node:util'

interface Args {
  _: string[]
  flags: Record<string, string | boolean>
}

/**
 * 已知旗标语义表（node:util parseArgs）：
 * - boolean：裸写开关（仅 `=== true` 消费）；
 * - string：取值旗标（含可选值旗标 counterexample——裸写回退 true，与旧解析器一致）。
 */
const OPTIONS: Record<string, { type: 'string' | 'boolean' }> = {
  ablation: { type: 'string' },
  action: { type: 'string' },
  against: { type: 'string' },
  apply: { type: 'boolean' },
  by: { type: 'string' },
  candidate: { type: 'string' },
  check: { type: 'boolean' },
  collections: { type: 'string' },
  confidence: { type: 'string' },
  'core-dir': { type: 'string' },
  counterexample: { type: 'string' },
  data: { type: 'string' },
  'data-dir': { type: 'string' },
  description: { type: 'string' },
  dir: { type: 'string' },
  domain: { type: 'string' },
  'dry-run': { type: 'boolean' },
  element: { type: 'string' },
  'eval-cached-tokens': { type: 'string' },
  'eval-completion-tokens': { type: 'string' },
  'eval-dataset-sha': { type: 'string' },
  'eval-environment': { type: 'string' },
  'eval-model': { type: 'string' },
  'eval-prompt-tokens': { type: 'string' },
  'eval-steps': { type: 'string' },
  'evaluator-version': { type: 'string' },
  expected: { type: 'string' },
  file: { type: 'string' },
  fixture: { type: 'string' },
  force: { type: 'boolean' },
  from: { type: 'string' },
  golden: { type: 'string' },
  help: { type: 'boolean' },
  'harness-dir': { type: 'string' },
  id: { type: 'string' },
  ids: { type: 'string' },
  in: { type: 'string' },
  'include-prior-versions': { type: 'boolean' },
  json: { type: 'boolean' },
  'key-id': { type: 'string' },
  'knowledge-namespace': { type: 'string' },
  'knowledge-ref': { type: 'string' },
  llm: { type: 'string' },
  'merge-into': { type: 'string' },
  metrics: { type: 'string' },
  'min-cluster': { type: 'string' },
  missing: { type: 'string' },
  mode: { type: 'string' },
  name: { type: 'string' },
  'no-features': { type: 'boolean' },
  'no-rules': { type: 'boolean' },
  'no-skills': { type: 'boolean' },
  note: { type: 'string' },
  observed: { type: 'string' },
  out: { type: 'string' },
  outcome: { type: 'string' },
  package: { type: 'string' },
  'payload-file': { type: 'string' },
  profile: { type: 'string' },
  protocol: { type: 'string' },
  'published-by': { type: 'string' },
  purpose: { type: 'string' },
  q: { type: 'string' },
  questions: { type: 'string' },
  queue: { type: 'boolean' },
  rationale: { type: 'string' },
  reason: { type: 'string' },
  records: { type: 'string' },
  repair: { type: 'string' },
  'retain-days': { type: 'string' },
  'reused-from': { type: 'string' },
  'review-focus': { type: 'string' },
  root: { type: 'string' },
  run: { type: 'string' },
  'runtime-dir': { type: 'string' },
  samples: { type: 'string' },
  scenario: { type: 'string' },
  'scope-types': { type: 'string' },
  'sign-key': { type: 'string' },
  'sign-key-id': { type: 'string' },
  source: { type: 'string' },
  status: { type: 'string' },
  strict: { type: 'boolean' },
  tag: { type: 'string' },
  target: { type: 'string' },
  threshold: { type: 'string' },
  timeout: { type: 'string' },
  to: { type: 'string' },
  'top-k': { type: 'string' },
  trust: { type: 'string' },
  type: { type: 'string' },
  url: { type: 'string' },
  version: { type: 'string' },
  'write-expected': { type: 'boolean' },
}

/**
 * 解析 argv → 位置子命令 + 旗标（node:util parseArgs；strict:false 保持旧解析器
 * 「未知旗标不报错」语义，allowPositionals 保持位置子命令透传）。
 *
 * 与旧自研解析器的已知差异（仓内全部调用方均不触发，详见 commit message）：
 * `--k=v` 语法、`-h`/单短选项、`--` 透传、未知旗标带值时值落位置参数。
 */
function parseArgs(argv: string[]): Args {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    options: OPTIONS,
    strict: false,
    allowPositionals: true,
  })
  const flags: Record<string, string | boolean> = {}
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) flags[key] = value as string | boolean
  }
  return { _: positionals, flags }
}

function flagStr(args: Args, name: string, fallback?: string): string {
  const v = args.flags[name]
  if (typeof v === 'string') return v
  if (fallback !== undefined) return fallback
  fail(`missing required --${name}`)
  return ''
}

/** 需要路径值的 flag：给了 flag 却没给值（解析成布尔）→ 显式报错，不静默忽略。 */
function flagFileArg(args: Args, name: string): string | undefined {
  const v = args.flags[name]
  if (v === undefined) return undefined
  if (typeof v !== 'string' || v === '') fail(`--${name} 需要路径值（如 --${name} <file>）`)
  return v
}

/** 可选值 flag（非路径值）：裸写（解析成布尔）或空串 → 显式报错，不静默当未传。 */
function optionalFlagValue(args: Args, name: string): string | undefined {
  const v = args.flags[name]
  if (v === undefined) return undefined
  if (typeof v !== 'string' || v === '') fail(`--${name} 需要值（如 --${name} <value>）`)
  return v
}

/** 读 JSON 文件（容 BOM：PS 5.1 `Set-Content` 默认带 BOM，裸 JSON.parse 会 SyntaxError 炸栈）。 */
function readJsonFile<T>(path: string): T {
  const text = readFileSync(path, 'utf8')
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T
}

/** 消融标记（吸收清单 P0-2）：--ablation <axis>:<variant>（axis ∈ rules|skills|features|package）。 */
function parseAblationFlag(args: Args): AblationTag | undefined {
  const raw = args.flags['ablation']
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw === '') fail('--ablation 需要 <axis>:<variant>（如 --ablation skills:no-skills）')
  const at = raw.indexOf(':')
  const axis = at > 0 ? raw.slice(0, at) : ''
  const variant = at > 0 ? raw.slice(at + 1) : ''
  if (!(['rules', 'skills', 'features', 'package'] as const).includes(axis as AblationTag['axis']) || variant === '') {
    fail('--ablation 形如 <axis>:<variant>，axis ∈ rules|skills|features|package')
  }
  return { axis: axis as AblationTag['axis'], variant }
}

/**
 * 评测自报（数字链路补环）：--metrics <file.json>（EvalAttachment 整体）+ 逐项 flag
 * （--eval-steps / --eval-prompt-tokens / --eval-cached-tokens / --eval-completion-tokens /
 * --eval-model / --eval-environment / --eval-dataset-sha / --evaluator-version，flag 覆盖文件）。
 * 形制 fail-loud：指标须非负有限数、meta 须非空字符串。
 */
function parseEvalAttachment(args: Args): EvalAttachment | undefined {
  const file = flagFileArg(args, 'metrics')
  const att: EvalAttachment = file === undefined ? {} : readJsonFile<EvalAttachment>(file)
  const metrics: Record<string, unknown> = { ...(att.metrics ?? {}) }
  const num = (flag: string, key: 'steps' | 'promptTokens' | 'cachedTokens' | 'completionTokens'): void => {
    const v = args.flags[flag]
    if (v === undefined) return
    if (typeof v !== 'string' || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) {
      fail(`--${flag} 须为非负数`)
    }
    metrics[key] = Number(v)
  }
  num('eval-steps', 'steps')
  num('eval-prompt-tokens', 'promptTokens')
  num('eval-cached-tokens', 'cachedTokens')
  num('eval-completion-tokens', 'completionTokens')
  const meta: Record<string, unknown> = { ...(att.meta ?? {}) }
  const str = (flag: string, key: 'model' | 'environment' | 'datasetSha256' | 'evaluatorVersion'): void => {
    const v = args.flags[flag]
    if (v === undefined) return
    if (typeof v !== 'string' || v === '') fail(`--${flag} 需要值`)
    meta[key] = v
  }
  str('eval-model', 'model')
  str('eval-environment', 'environment')
  str('eval-dataset-sha', 'datasetSha256')
  str('evaluator-version', 'evaluatorVersion')
  for (const [k, v] of Object.entries(metrics)) {
    // 键白名单双端收口（core reportEvalMetrics 同表）：表外键拒收，不落 in-band/台账
    if (!['steps', 'promptTokens', 'cachedTokens', 'completionTokens'].includes(k)) fail(`eval metrics 表外键拒收: ${k}`)
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(`eval metrics ${k} 须为非负有限数`)
  }
  for (const [k, v] of Object.entries(meta)) {
    if (!['model', 'environment', 'datasetSha256', 'evaluatorVersion'].includes(k)) fail(`eval meta 表外键拒收: ${k}`)
    if (typeof v !== 'string' || v === '') fail(`eval meta ${k} 须为非空字符串`)
  }
  const out: EvalAttachment = {}
  if (Object.keys(metrics).length > 0) out.metrics = metrics as EvalAttachment['metrics']
  if (Object.keys(meta).length > 0) out.meta = meta as EvalAttachment['meta']
  return Object.keys(out).length > 0 ? out : undefined
}

function fail(message: string, code = 1): never {
  console.error(`dsh-onto: ${message}`)
  process.exit(code)
}

function workspaceOf(args: Args): PackageWorkspace {
  const root = typeof args.flags['root'] === 'string' ? args.flags['root'] : resolve(process.cwd(), 'workspace')
  return new PackageWorkspace(root)
}

function knowledgeOf(args: Args): KnowledgeStore {
  const root = typeof args.flags['root'] === 'string' ? args.flags['root'] : resolve(process.cwd(), 'workspace')
  return new KnowledgeStore(root)
}

function kStoreOf(args: Args): KStore {
  const root = typeof args.flags['root'] === 'string' ? args.flags['root'] : resolve(process.cwd(), 'workspace')
  return new KStore(root)
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 命令分发
 * ═══════════════════════════════════════════════════════════════════════════ */

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const [group, sub] = args._

  switch (group) {
    case 'package':
      return cmdPackage(sub, args)
    case 'validate':
      return cmdValidate(args)
    case 'review-metrics':
      return cmdReviewMetrics(args)
    case 'derive':
      return cmdDerive(args)
    case 'gate':
      return cmdGate(args)
    case 'run':
      return cmdRun(args)
    case 'runs':
      return cmdRuns(sub, args)
    case 'trust':
      return cmdTrust(sub, args)
    case 'source':
      return cmdSource(sub, args)
    case 'replay':
      return cmdReplay(args)
    case 'plugin':
      return cmdPlugin(sub, args)
    case 'knowledge':
      return cmdKnowledge(sub, args)
    case 'k':
      return cmdK(sub, args)
    case 'migrate-k':
      return cmdMigrateK(args)
    case 'exp':
      return cmdExp(sub, args)
    case 'help':
    case undefined:
      return help()
    default:
      fail(`unknown command ${group}`)
  }
}

function help(): void {
  console.log(USAGE)
}

const USAGE = `dsh-onto — 业务本体建模平台 CLI
  package create [--knowledge-ref kver:<…>] [--knowledge-namespace NS]|list|fork|review|issue|certify|export|import|impact --target <feature|element>
  validate <versionDir>
  review-metrics [--package <name>] [--data-dir <knowledgeRoot>]
      （stdout=结构化 JSON（含 summary/gaps 字段）；人读摘要回显 stderr）
  derive <versionDir> [--sign-key F --sign-key-id K]
  gate <versionDir> [--trust <trust-root.json>]
  run <versionDir> <scenarioId> --data run.json [--out result.json]
      [--no-rules] [--no-skills] [--no-features] [--ablation <axis>:<variant>]
  runs list|show <runId>|compare <runIdA> <runIdB>|ablation <runId...>|export <runId> [--sign-key F --sign-key-id K]|verify [<runId>] [--dir <exportDir>] --trust <trust-root.json>
  runs unit --dir <versionDir> --scenario <SCN> --data dataset.json
  runs expose --q <qId> --golden <goldenId> --purpose train|feedback|repair --by <who> [--package <name@version>] [--repair <repairId>] [--note <text>]
  runs generalization <runId...> --questions <dir> [--protocol <protocol.json>]
  runs repair propose --dir <versionDir> --run <runId> --golden <goldenId> --by <who> [--candidate <id>] [--data dataset.json] [--queue] [--data-dir <dir>] [--out <file>]
      （缺数推导顺序：同 goldenSha256 的台账判定 > --data 的 dataset×requiredData > run 缺数留痕）
  trust keygen --out <dir> [--key-id K] [--published-by X]
  source probe --dir <versionDir> [--url U | --data F] [--collections a,b] [--samples N]
  source explore --dir <versionDir> [--data <file> | --url <url>] [--source <sourceId>]
         [--collections a,b] [--samples N] [--json] [--out <report.json>] [--queue [--root <ws>] [--data-dir <dir>]]
      （--source 仅选择 apiSource/shape（不是取数地址）；snapshot shape 的 --collections 不裁剪 probe 集合；
        --queue 仅当产生有效 SourceMap 草案时才将样本作为 SCHEMA_API 原料入库并入队（无有效草案时 queued=[]、不写原料库、不建 knowledge 目录））
  source map init|preview --dir <versionDir> [--url U | --data F] [--json] [--strict] [--force]
  replay --dir <versionDir> --scenario <SCN> [--fixture F] [--expected F] [--check]
         [--scope-types A,B] [--against <versionDir>] [--write-expected]
  plugin generate --dir <versionDir> --scenario <SCN> [--source <SRC>] [--fixture <file>] --out <dir> [--force] [--profile P]
    （省略 --source = dataset 模式：纯内容包走内联 dataset 通道；--fixture 显式指定运行夹具）
  knowledge upload|parse|queue|review|materialize
  k index | k tags | k tag register --tag T [--description ...] [--by ...]
  k draft --file <json> [--tag T] | k update --id <cid> [--name N] [--confidence C] [--rationale R] [--payload-file F]
  k queue [--tag T] [--status pending|approved|merged|rejected]
  k review --id <cid> --action approve|reject|merge [--merge-into NAME] [--by <who>]
  k preview --ids a,b | k materialize --ids a,b [--by <who>]
  k versions | k show --version <kver|kver:…>
  k transition --version <kver> --to IN_REVIEW|ISSUED [--by <human>] [--note <text>]
  migrate-k --dir <versionDir> [--tag <TAG>] [--by <who>] [--dry-run]
      （存量包内 O1 → K 草案提案，走 K 队列人审；已一致跳过、不一致出 update 对齐提案）
  exp recall|annotate|diff|list|abstract|compress
通用: --root <workspaceDir>（默认 ./workspace）
`

function cmdPackage(sub: string | undefined, args: Args): void {
  const ws = workspaceOf(args)
  switch (sub) {
    case 'create': {
      const knowledgeRefVersion = optionalFlagValue(args, 'knowledge-ref')
      const knowledgeNamespace = optionalFlagValue(args, 'knowledge-namespace')
      const dir = ws.createPackage({
        name: flagStr(args, 'name'),
        version: flagStr(args, 'version', '1.0.0'),
        domain: flagStr(args, 'domain'),
        ...(knowledgeRefVersion !== undefined
          ? {
              knowledgeRef: {
                version: knowledgeRefVersion,
                ...(knowledgeNamespace !== undefined ? { namespace: knowledgeNamespace } : {}),
              },
            }
          : {}),
      })
      print({ ok: true, dir })
      return
    }
    case 'list': {
      print(ws.listVersions())
      return
    }
    case 'impact': {
      // 元素变更影响面（吸收清单 P2）：装载工作区全包 → featureSources 反向索引出影响面。
      const target = flagStr(args, 'target')
      if (target.trim() === '') fail('--target 需要非空特征名/元素 ID（空 target 会误命中全部表达式）')
      const pkgs: OntologyPackage[] = []
      for (const v of ws.listVersions()) {
        try {
          pkgs.push(loadPackage(v.dir))
        } catch {
          /* skip malformed */
        }
      }
      print(changeImpact(target, pkgs))
      return
    }
    case 'fork': {
      const dir = ws.forkVersion(flagStr(args, 'name'), flagStr(args, 'from'), flagStr(args, 'to'))
      print({ ok: true, dir })
      return
    }
    case 'review': {
      const dir = ws.versionDir(flagStr(args, 'name'), flagStr(args, 'version'))
      ws.transition(flagStr(args, 'name'), flagStr(args, 'version'), 'IN_REVIEW')
      // 状态写盘改 package.yaml → 重派生，防送审即 DERIVED_DRIFT。
      // 与 backend 同口径：半成功态（已送审、派生失败）须受控上墙，不裸抛栈。
      try {
        derivePackage(dir)
      } catch (e) {
        fail(
          `状态已迁移到 IN_REVIEW，但重派生失败（可手动 dsh-onto derive）：${e instanceof Error ? e.message : String(e)}`,
        )
      }
      print({ ok: true, status: 'IN_REVIEW' })
      return
    }
    case 'issue': {
      // 签发 = 人审通过；issuedBy 必须是人工身份（§3.4）
      const dir = ws.versionDir(flagStr(args, 'name'), flagStr(args, 'version'))
      // 签发门禁：0 错 + 场景/规则非空 + 派生 + 加载门禁（空壳/坏包不得签发）。
      const gate = assertIssueReady(dir)
      ws.transition(
        flagStr(args, 'name'),
        flagStr(args, 'version'),
        'ISSUED',
        flagStr(args, 'by'),
        typeof args.flags['note'] === 'string' ? args.flags['note'] : undefined,
      )
      // issueRecord/状态位改写 package.yaml → 再派生，签完即可加载。
      // 门禁内已 derive 过一次；此处必须再 derive（状态位变了），失败同样受控上墙。
      try {
        derivePackage(dir)
      } catch (e) {
        fail(
          `状态已迁移到 ISSUED，但重派生失败（可手动 dsh-onto derive）：${e instanceof Error ? e.message : String(e)}`,
        )
      }
      print({ ok: true, status: 'ISSUED', gate })
      return
    }
    case 'certify': {
      // 元素级认证（吸收清单 P0-3）：人工给对象/规则/模板盖章——digest 绑定内容，编辑即失效
      const dir = ws.versionDir(flagStr(args, 'name'), flagStr(args, 'version'))
      const elementId = flagStr(args, 'element')
      const pkg = loadPackage(dir)
      const el = [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates]
        .find((x) => x.id === elementId)
      if (el === undefined) fail(`元素不存在: ${elementId}（仅支持 OBJ-*/RULE-*/SKL-*）`)
      // savePackage 内含 ISSUED 只读守卫（assertWritable）——签发后改须 fork 新版本
      Object.assign(el, certifyElement(el, flagStr(args, 'by'), {
        ...(typeof args.flags['note'] === 'string' ? { note: args.flags['note'] } : {}),
      }))
      savePackage(dir, pkg)
      // 认证位写盘改源文件 → 重派生，防盖章即 DERIVED_DRIFT（与 issue/review 同口径）
      try {
        derivePackage(dir)
      } catch (e) {
        fail(`认证已写入，但重派生失败（可手动 dsh-onto derive）：${e instanceof Error ? e.message : String(e)}`)
      }
      print({ ok: true, element: elementId, certification: (el as { certification?: unknown }).certification })
      return
    }
    case 'export': {
      const archive = ws.exportVersion(flagStr(args, 'name'), flagStr(args, 'version'))
      const out = flagStr(args, 'out')
      writeFileSync(out, `${JSON.stringify(archive, null, 2)}\n`, 'utf8')
      print({ ok: true, out, files: Object.keys(archive.files).length })
      return
    }
    case 'import': {
      const archive = JSON.parse(readFileSync(flagStr(args, 'in'), 'utf8')) as {
        meta: Parameters<PackageWorkspace['importVersion']>[0]['meta']
        files: Record<string, string>
      }
      const dir = ws.importVersion(archive)
      print({ ok: true, dir })
      return
    }
    default:
      fail(`unknown package subcommand ${String(sub)}`)
  }
}

function cmdValidate(args: Args): void {
  const dir = args._[1]
  if (!dir) fail('validate requires <versionDir>')
  const report = writeQualityReport(resolve(dir))
  print(report)
  if (report.errors.length > 0) process.exit(2)
}

/**
 * 审核计量聚合（review-metrics 批次一）：签发 / 元素认证 / 草案人审 / 质量报告
 * 四路已记录字段 → 稳定 JSON 形状（后续报表页/面板同源消费）。
 * stdout 恒为纯 JSON（含 summary/gaps 字段）；人读摘要回显 stderr，不污染机器解析。
 * 只读不写：不落盘、不重算质量报告（missing/unreadable 如实上墙）。
 */
function cmdReviewMetrics(args: Args): void {
  const ws = workspaceOf(args)
  const only = typeof args.flags['package'] === 'string' && args.flags['package'] !== ''
    ? args.flags['package']
    : undefined
  const dataDir = typeof args.flags['data-dir'] === 'string' ? resolve(args.flags['data-dir']) : undefined
  let result
  try {
    result = collectReviewMetrics(ws, {
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(only !== undefined ? { package: only } : {}),
      now: new Date().toISOString(),
    })
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
  print(result)
  for (const line of result.summary) console.error(line)
}

function cmdDerive(args: Args): void {
  const dir = args._[1]
  if (!dir) fail('derive requires <versionDir>')
  const versionDir = resolve(dir)
  const manifest = derivePackage(versionDir)
  const out: Record<string, unknown> = {
    ok: true,
    sources: manifest.sources.length,
    derived: manifest.derived.length,
    sourceDigest: manifest.sourceDigest,
  }
  // §2.2 他证链：--sign-key 私钥 PEM + --sign-key-id 同传 → 签 derived/manifest.yaml
  const signKey = flagStr(args, 'sign-key', '')
  const signKeyId = flagStr(args, 'sign-key-id', '')
  if (signKey !== '' || signKeyId !== '') {
    if (signKey === '' || signKeyId === '') fail('derive --sign-key 与 --sign-key-id 须同传')
    const pem = readFileSync(resolve(signKey), 'utf8')
    const sig = signPackageManifest(versionDir, { privateKeyPem: pem, keyId: signKeyId })
    out.signature = { keyId: sig.keyId, file: DERIVED_FILES.manifestSig }
  }
  print(out)
}

function cmdGate(args: Args): void {
  const dir = args._[1]
  if (!dir) fail('gate requires <versionDir>')
  // §2.2 他证链：--trust <trust-root.json> → 门禁另验 derived/manifest 签名（fail-closed）
  const trustFile = flagStr(args, 'trust', '')
  let trustRoot: TrustRoot | undefined
  if (trustFile !== '') {
    try {
      trustRoot = JSON.parse(readFileSync(resolve(trustFile), 'utf8')) as TrustRoot
    } catch {
      fail('trust-root.json 不可读/非合法 JSON')
    }
  }
  const result = verifyDerived(resolve(dir), trustRoot === undefined ? undefined : { trustRoot })
  print(result)
  if (!result.ok) process.exit(2)
}

/** versionDir（<ws>/packages/<name>/<version>）上溯 workspace root；结构不符返回 null。 */
function workspaceRootOfVersionDir(versionDir: string): string | null {
  const packagesDir = dirname(dirname(versionDir))
  if (basename(packagesDir) !== 'packages') return null
  return dirname(packagesDir)
}

/* ═══════════════════════════════════════════════════════════════════════════
 * source（api-to-plugin S2.2）：probe / map init / map preview
 * ═══════════════════════════════════════════════════════════════════════════ */

interface SampleRows {
  rows: Record<string, Array<Record<string, unknown>>>
  origin: string
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    fail(`采样请求失败 ${url}：${e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status !== 200) fail(`采样请求拒绝 ${url}（${res.status}）`)
  return res.json().catch(() => ({}))
}

/** 采样取行：--data 离线快照 或 --url 在线 GET（collections 只取首页直到 --samples 上限）。 */
async function sampleRows(args: Args, shape: ApiShape, collections: string[], samples: number): Promise<SampleRows> {
  const dataPath = args.flags['data']
  if (typeof dataPath === 'string') {
    const body = JSON.parse(readFileSync(resolve(dataPath), 'utf8')) as unknown
    if (shape.mode === 'snapshot') {
      return { rows: extractSnapshotRows(body, shape), origin: `file:${dataPath}` }
    }
    const rows: SampleRows['rows'] = {}
    const src = body as Record<string, unknown>
    for (const c of collections) {
      const v = src[c]
      rows[c] = Array.isArray(v)
        ? (v.filter((x) => x !== null && typeof x === 'object') as Array<Record<string, unknown>>)
        : extractPageItems(v, shape.itemsPath)
    }
    return { rows, origin: `file:${dataPath}` }
  }
  const baseUrl = flagStr(args, 'url').replace(/\/$/, '')
  const timeoutMs = Number(args.flags['timeout'] ?? 8000)
  const rows = await fetchShapeRows({
    shape,
    collections,
    samples,
    request: (pathWithQuery) => fetchJson(`${baseUrl}${pathWithQuery}`, timeoutMs),
  })
  return { rows, origin: `url:${baseUrl}` }
}

function collectionsFor(pkg: ReturnType<typeof loadPackage>, shape: ApiShape, args: Args): string[] {
  const flag = args.flags['collections']
  if (typeof flag === 'string' && flag !== '') {
    return flag.split(',').map((s) => s.trim()).filter((s) => s !== '')
  }
  const fromMaps = [...new Set((pkg.sourceMaps ?? []).map((m) => m.collection))]
  if (fromMaps.length > 0) return fromMaps
  const fromShape = [...shapeCollectionKeys(shape)]
  if (fromShape.length > 0) return fromShape
  fail('无法确定集合：请给 --collections a,b（或先写 source-maps / shape.collectionPaths）')
  return []
}

function shapeOf(pkg: ReturnType<typeof loadPackage>, args: Args): ApiShape {
  const sourceId = args.flags['source']
  const src =
    typeof sourceId === 'string' && sourceId !== ''
      ? pkg.apiSources.find((s) => s.id === sourceId)
      : pkg.apiSources.find((s) => s.shape !== undefined) ?? pkg.apiSources[0]
  if (src === undefined) fail('包内没有 apiSources')
  if (src.shape === undefined) fail(`${src.id} 未声明 shape（api-sources.yaml 形态块）`)
  return src.shape
}

function cmdSource(sub: string | undefined, args: Args): void {
  void (async () => {
    const dir = flagStr(args, 'dir')
    const versionDir = resolve(dir)
    const pkg = loadPackage(versionDir)
    const shape = shapeOf(pkg, args)
    const samples = Number(args.flags['samples'] ?? 50)

    if (sub === 'probe') {
      const collections = collectionsFor(pkg, shape, args)
      const { rows, origin } = await sampleRows(args, shape, collections, samples)
      print({ origin, shape: shape.mode, collections, probe: probeRows(rows) })
      return
    }

    if (sub === 'explore') {
      // T1 机器辅助构建入口：数据探查（只读）→ 源映射建议/属性覆盖/预览诊断；
      // `--queue` 才把样本体作为 SCHEMA_API 原料入原料库并把 SourceMap 草案入 pending 队列（仍不写包）。
      const outPath = flagFileArg(args, 'out')
      const dataDirFlag = optionalFlagValue(args, 'data-dir')
      const collections = collectionsFor(pkg, shape, args)
      const { rows, origin } = await sampleRows(args, shape, collections, samples)
      const totalRows = Object.values(rows).reduce((n, rs) => n + rs.length, 0)
      if (totalRows === 0) {
        fail('样本为空：未从数据中提取到任何集合行（0 行；请检查 --data/--url 样本内容或 snapshot shape.collectionPaths）')
      }
      const report = exploreSourceRows(pkg, rows)
      const full = { origin, ...report }
      if (outPath !== undefined) {
        writeFileSync(resolve(outPath), `${JSON.stringify(full, null, 2)}\n`, 'utf8')
      }
      let extra: Record<string, unknown> = {}
      if (args.flags['queue'] === true) {
        const draftItems = draftsFromExploration(report)
        if (draftItems.length === 0) {
          // 无有效草案时不写原料库、不建 knowledge 目录（仅 queued=[]）
          extra = { queued: [] }
        } else {
          const root = typeof args.flags['root'] === 'string' ? resolve(args.flags['root']) : resolve(process.cwd(), 'workspace')
          const dataDir = dataDirFlag !== undefined ? resolve(dataDirFlag) : root
          const knowledge = new KnowledgeStore(dataDir)
          const rec = knowledge.uploadSource({
            packageId: pkg.meta.name,
            sourceType: 'SCHEMA_API',
            name: `源探查样本：${origin}`,
            content: JSON.stringify(rows),
          })
          const queued = draftItems.map((draft) => {
            const c = knowledge.addDraft({
              packageId: pkg.meta.name,
              item: draft,
              provenance: { sourceId: rec.id },
            })
            return { id: c.id, name: c.name, kind: c.targetKind, forcedReview: c.forcedReview, confidence: c.confidence }
          })
          extra = { sourceId: rec.id, queued }
        }
      }
      if (args.flags['json'] === true) {
        print({ ...full, ...extra })
      } else {
        print({
          origin,
          shapeVersion: report.shapeVersion,
          probe: report.probe,
          suggestions: report.suggestions,
          alreadyMappedCollections: report.alreadyMappedCollections,
          emptyCollections: report.emptyCollections,
          diagnostics: report.preview.diagnostics,
          coverage: report.coverage,
          gaps: report.gaps,
          ...extra,
        })
      }
      return
    }

    if (sub === 'map') {
      const mode = args._[2]
      if (mode === 'init') {
        const collections = collectionsFor(pkg, shape, args)
        const { rows } = await sampleRows(args, shape, collections, samples)
        // 旧直接写包生成器（整文件重写、非增量）：恢复返工前口径，忽略既有对象映射跳过
        const sug = suggestSourceMaps(pkg, rows, { includeMapped: true })
        const maps = sug.suggestions.map((s) => ({
          id: `SM-${pkg.meta.domain.toUpperCase().slice(0, 12)}-${s.collection.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 16)}`,
          collection: s.map.collection,
          objectType: s.map.objectType,
          idTemplate: s.map.idTemplate,
          ...(s.map.timeField !== undefined ? { timeField: s.map.timeField } : {}),
        }))
        const outRel = 'bindings/source-maps.yaml'
        const outFile = resolve(versionDir, outRel)
        if (existsSync(outFile) && args.flags['force'] !== true) {
          fail(`${outRel} 已存在；覆盖请加 --force`)
        }
        writeFileSync(
          outFile,
          `kind: O1SourceMaps\nmaps:\n${maps.map((m) => yamlMapEntry(m)).join('')}`,
          'utf8',
        )
        print({
          wrote: outRel,
          maps: maps.map((m) => ({ id: m.id, collection: m.collection, objectType: m.objectType })),
          unmatchedCollections: sug.unmatchedCollections,
          unmatchedObjectTypes: sug.unmatchedObjectTypes,
          next: '编辑 bindings/source-maps.yaml 后跑 source map preview',
        })
        return
      }
      if (mode === 'preview') {
        const collections = collectionsFor(pkg, shape, args)
        const { rows, origin } = await sampleRows(args, shape, collections, samples)
        const result = previewSourceMaps(pkg, rows)
        if (args.flags['json'] === true) {
          print({ origin, ...result })
        } else {
          print({
            origin,
            counts: result.counts,
            businessWindow: result.businessWindow,
            diagnostics: result.diagnostics,
            evidence: result.evidence,
          })
        }
        const hasError = result.diagnostics.some((d) => d.level === 'error')
        if (hasError && args.flags['strict'] === true) process.exit(2)
        return
      }
      fail('source map 需要子命令 init|preview')
      return
    }

    fail('source 需要子命令 probe|explore|map（map init|map preview）')
  })().catch((e) => {
    fail(e instanceof Error ? e.message : String(e))
  })
}

/** 单条 source-map 的最小 YAML（手写以保注释友好；条目少且结构稳定）。 */
function yamlMapEntry(m: Record<string, unknown>): string {
  const lines = [`  - id: ${m['id']}`]
  for (const [k, v] of Object.entries(m)) {
    if (k === 'id') continue
    if (typeof v === 'string') lines.push(`    ${k}: ${v}`)
    else lines.push(`    ${k}: ${JSON.stringify(v)}`)
  }
  return `${lines.join('\n')}\n`
}

/* ═══════════════════════════════════════════════════════════════════════════
 * replay（api-to-plugin S2.5）：随包快照回放 / 基线对照 / 版本切换 diff
 * ═══════════════════════════════════════════════════════════════════════════ */

function cmdReplay(args: Args): void {
  const dir = flagStr(args, 'dir')
  const scenarioId = flagStr(args, 'scenario')
  const scopeFlag = args.flags['scope-types']
  const againstFlag = args.flags['against']
  const fixtureArg = flagFileArg(args, 'fixture')
  const expectedArg = flagFileArg(args, 'expected')
  try {
    const report = runReplay({
      versionDir: resolve(dir),
      scenarioId,
      ...(fixtureArg !== undefined ? { fixturePath: resolve(fixtureArg) } : {}),
      ...(expectedArg !== undefined ? { expectedPath: resolve(expectedArg) } : {}),
      ...(typeof scopeFlag === 'string' && scopeFlag !== ''
        ? { scopeTypes: scopeFlag.split(',').map((s) => s.trim()).filter((s) => s !== '') }
        : {}),
      ...(typeof args.flags['source'] === 'string' ? { sourceId: args.flags['source'] } : {}),
      ...(typeof againstFlag === 'string' ? { againstDir: resolve(againstFlag) } : {}),
      check: args.flags['check'] === true,
      writeExpected: args.flags['write-expected'] === true,
    })
    print(report)
    if (report.comparison !== undefined && !report.comparison.ok) process.exit(2)
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * plugin（api-to-plugin S2.4）：脚手架生成最小 DSH 插件（生成 ≠ 签发）
 * ═══════════════════════════════════════════════════════════════════════════ */

function cmdPlugin(sub: string | undefined, args: Args): void {
  if (sub !== 'generate') fail('plugin 需要子命令 generate')
  try {
    const fixtureArg = flagFileArg(args, 'fixture')
    const result = generatePlugin({
      versionDir: resolve(flagStr(args, 'dir')),
      scenarioId: flagStr(args, 'scenario'),
      ...(typeof args.flags['source'] === 'string' ? { sourceId: args.flags['source'] } : {}),
      ...(fixtureArg !== undefined ? { fixturePath: resolve(fixtureArg) } : {}),
      outDir: resolve(flagStr(args, 'out')),
      force: args.flags['force'] === true,
      ...(typeof args.flags['profile'] === 'string' ? { profileName: args.flags['profile'] } : {}),
      ...(typeof args.flags['core-dir'] === 'string' ? { coreDir: resolve(args.flags['core-dir']) } : {}),
      ...(typeof args.flags['runtime-dir'] === 'string' ? { runtimeDir: resolve(args.flags['runtime-dir']) } : {}),
      ...(typeof args.flags['harness-dir'] === 'string' ? { harnessDir: resolve(args.flags['harness-dir']) } : {}),
    })
    print({
      ok: true,
      outDir: result.outDir,
      files: result.files,
      warnings: result.warnings,
      next: 'cd <out> && pnpm install && pnpm run build && node --test tests/*.test.mjs；部署模板见 scripts/ 与 .env.example',
    })
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
}


function cmdRun(args: Args): void {
  const dir = args._[1]
  const scenarioId = args._[2]
  if (!dir || !scenarioId) fail('run requires <versionDir> <scenarioId>')
  const dataPath = flagStr(args, 'data')
  // 入口策略（M1-B，Agent/wire/CLI 同一口径）：文件供数打 provenance=file（不得自称 connector）
  const fileText = readFileSync(dataPath, 'utf8')
  const dataset: RuntimeDataset = {
    ...(JSON.parse(fileText) as RuntimeDataset),
    provenance: 'file',
  }
  const versionDir = resolve(dir)
  const analysisMode = flagStr(args, 'mode', 'explore') === 'formal' ? 'formal' : 'explore'
  // 消融轴（吸收清单 P0-2）：--no-rules/--no-skills/--no-features 内存消融 + --ablation <axis>:<variant> 标记
  const ablation = parseAblationFlag(args)
  // 评测自报（数字链路补环）：--metrics/--eval-* → RunRecord.eval（in-band；后报走 runs eval 台账）
  const evalAttachment = parseEvalAttachment(args)
  const result = runScenario(versionDir, scenarioId, dataset, {
    analysisMode,
    ...(args.flags['no-skills'] === true ? { skillRefs: [] } : {}),
    ...(args.flags['no-features'] === true ? { features: false } : {}),
    ...(args.flags['no-rules'] === true ? { ruleConfig: { scoring: [], exclusion: [] } } : {}),
  })
  // 运行留痕（run-insight S2.1）：root 由 versionDir 上溯、--root 显式覆盖；不可达跳过不破坏既有契约。
  let runRecord: string | null = null
  try {
    const root =
      typeof args.flags['root'] === 'string' ? resolve(args.flags['root']) : workspaceRootOfVersionDir(versionDir)
    if (root !== null) {
      const meta = readPackageMeta(versionDir)
      const pkg = loadPackage(versionDir)
      const scenario = pkg.scenarios.find((s) => s.id === scenarioId)
      const redlines = [
        ...new Set(
          [
            ...result.audit.forbiddenPhraseHits.map((h) => h.phrase),
            ...(scenario?.outputContract.forbiddenPhrases ?? []),
          ].filter((p) => typeof p === 'string' && p !== ''),
        ),
      ]
      const rec = buildRunRecord({
        package: { name: meta.name, version: meta.version },
        dataset: result.effectiveDataset ?? dataset,
        inputDataset: dataset,
        result,
        redlines,
        versionDir,
        // P0-2：实际生效的分析模式随 RunRecord 落库（可处置门/模式门判据）
        analysisMode,
        mappingEvidence: {
          mappingApplied: false,
          sourceAnchor: {
            // 只落基名（fileSha256 是锚点）——审计包对外流转不带调用方机器绝对路径（评审 gap-5）
            fileLocator: basename(dataPath),
            fileSha256: createHash('sha256').update(fileText).digest('hex'),
          },
        },
        ...(ablation !== undefined ? { ablation } : {}),
        ...(evalAttachment !== undefined ? { eval: evalAttachment } : {}),
      })
      saveRunRecord(root, rec)
      runRecord = result.runId
      // S5.4.2 运行回写：经验初稿随 RunRecord 落盘（与 wire/Agent 同口径）。
      // 学习层不否决运行交付：写回失败不抹掉已保存的 RunRecord、不误报 not saved
      // （缺卡由复核桥接 recordReviewDecision 补建自愈）
      try {
        saveExperienceNote(root, experienceFromRun(rec, pkg))
      } catch (e) {
        console.error(
          `warn: run ${rec.runId} saved, but experience draft not written (${e instanceof Error ? e.message : String(e)}) — it will be created on review backfill`,
        )
      }
    }
  } catch (e) {
    runRecord = null
    // 落盘失败（磁盘满/权限/结构异常）显式告警，不与「结构不可达跳过」混为一谈。
    console.error(`warn: run record not saved (${e instanceof Error ? e.message : String(e)})`)
  }
  const out = typeof args.flags['out'] === 'string' ? args.flags['out'] : null
  if (out) {
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    print({
      ok: result.audit.passed,
      runId: result.runId,
      candidates: result.candidates.length,
      excluded: result.excluded.length,
      humanReviewRequired: result.humanReviewRequired,
      forbiddenPhraseHits: result.audit.forbiddenPhraseHits.length,
      runRecord: runRecord ?? 'skipped',
      out,
    })
  } else {
    print(result)
  }
  if (!result.audit.passed) process.exit(3)
}

/** 运行记录组（run-insight S2.6）：list / show / compare / export —— CLI 人审面（完整短语）。 */
function cmdRuns(sub: string | undefined, args: Args): void {
  // root 只按字符串 resolve：不在入口构造 PackageWorkspace（其构造会 mkdir <root>/packages，
  // 让 runs unit / generalization 等只读子命令在全新 root 上产生目录副作用）。
  const root = typeof args.flags['root'] === 'string' ? resolve(args.flags['root']) : resolve(process.cwd(), 'workspace')
  switch (sub) {
    case 'list': {
      print({
        runs: listRunRecords(root).map((r) => ({
          runId: r.runId,
          scenarioId: r.scenarioId,
          package: r.package,
          datasetDigest: r.datasetDigest.slice(0, 12),
          auditPassed: r.result.audit.passed === true,
          startedAt: r.startedAt,
          savedAt: r.savedAt,
        })),
      })
      return
    }
    case 'show': {
      const runId = args._[2]
      if (!runId) fail('runs show requires <runId>')
      print(loadRunRecord(root, runId))
      return
    }
    case 'compare': {
      const a = args._[2]
      const b = args._[3]
      if (!a || !b) fail('runs compare requires <runIdA> <runIdB>')
      print(compareRunRecords(loadRunRecord(root, a), loadRunRecord(root, b), listEvalLedger(root)))
      return
    }
    case 'ablation': {
      // 消融对照表（吸收清单 P0-2）：多 run 出表（首行通常为基线）——评测台账后报的
      // 步数/token 与金标判定一并聚合（accuracy 无判定如实 null 不虚构）
      const ids = args._.slice(2)
      if (ids.length === 0) fail('runs ablation requires <runId...>')
      print({ table: buildAblationTable(ids.map((id) => loadRunRecord(root, id)), listEvalLedger(root)) })
      return
    }
    case 'eval': {
      // 步数/token 报点（数字链路补环）：评测编排后报 → 评测台账（同 runId 同源后报取最新）。
      // --source measured|self-reported（缺省 self-reported）：实测来源仅评测编排标注，
      // 合并侧 measured 不被自报覆盖（防虚报对账）。
      const runId = args._[2]
      if (!runId) fail('runs eval requires <runId>')
      const att = parseEvalAttachment(args)
      if (att === undefined || att.metrics === undefined) {
        fail('runs eval requires metrics（--metrics <file> 或 --eval-steps/--eval-*-tokens）')
      }
      const source = args.flags['source'] ?? 'self-reported'
      if (source !== 'measured' && source !== 'self-reported') {
        fail('runs eval --source 须为 measured | self-reported')
      }
      print(reportEvalMetrics(root, runId, att.metrics, att.meta, { source }))
      return
    }
    case 'judge': {
      // 金标判定（数字链路补环）：readGolden 读取即审计 → judgeAnswer（缺数非错答）→ 台账留痕
      const runId = args._[2]
      const goldenId = args._[3]
      if (!runId || !goldenId) fail('runs judge requires <runId> <goldenId>')
      // 编排幂等（评测编排可重跑不灌水 accuracy）：同 runId+goldenId 已判定且金标同版本
      // （文件指纹一致）→ 跳过不重复留痕；--force 显式重判（判定逐条计数语义不变）。
      const sha = goldenDigest(root, goldenId)
      const prior = listEvalLedger(root).filter(
        (e) => e.kind === 'judgment' && e.runId === runId && e.goldenId === goldenId,
      )
      if (
        args.flags['force'] === undefined
        && sha !== undefined
        && prior.some((e) => e.kind === 'judgment' && e.goldenSha256 === sha)
      ) {
        print({ runId, goldenId, skipped: 'already-judged（同金标同版本已判定；--force 重判）', judgments: prior.length })
        return
      }
      const recordsPath = flagFileArg(args, 'records')
      const dataPath = flagFileArg(args, 'data')
      const observedPath = flagFileArg(args, 'observed')
      const missingRaw = args.flags['missing']
      const observed: {
        records?: ReadonlyArray<Record<string, unknown>>
        missing?: string[]
        dataset?: RuntimeDataset
      } = observedPath === undefined ? {} : readJsonFile(observedPath)
      if (recordsPath !== undefined) {
        observed.records = readJsonFile(recordsPath)
      }
      if (dataPath !== undefined) {
        observed.dataset = readJsonFile(dataPath)
      }
      if (typeof missingRaw === 'string') {
        observed.missing = missingRaw.split(',').map((s) => s.trim()).filter((s) => s !== '')
      }
      const out = judgeRun(root, {
        runId,
        goldenId,
        by: flagStr(args, 'by'),
        ...(typeof args.flags['purpose'] === 'string' ? { purpose: args.flags['purpose'] } : {}),
        observed,
      })
      print({ runId, goldenId, goldenSha256: out.entry.goldenSha256, ...out.result })
      return
    }
    case 'golden': {
      // 金标入口（数字链路补环）：带外存取 + 读取审计（runs golden <save|show|access>）
      const sub = args._[2]
      if (sub === 'save') {
        const file = flagFileArg(args, 'file')
        if (file === undefined) fail('runs golden save requires --file <golden.json>')
        const golden = readJsonFile<Parameters<typeof saveGolden>[1]>(file)
        print({ ok: true, locator: saveGolden(root, golden), humanReviewRequired: true })
        return
      }
      if (sub === 'show') {
        const goldenId = args._[3]
        if (!goldenId) fail('runs golden show requires <goldenId>')
        const out = readGolden(root, goldenId, {
          by: flagStr(args, 'by'),
          ...(typeof args.flags['purpose'] === 'string' ? { purpose: args.flags['purpose'] } : {}),
        })
        print({ golden: out.golden, access: out.access })
        return
      }
      if (sub === 'access') {
        print({ access: listGoldenAccess(root) })
        return
      }
      fail('runs golden requires <save|show|access>')
      return
    }
    case 'unit': {
      // T3 泛化协议：机械导出 unit 条目（纯读、幂等输出；不落盘）
      const dir = resolve(flagStr(args, 'dir'))
      const scenarioId = flagStr(args, 'scenario')
      const dataset = loadDatasetFile(flagStr(args, 'data'))
      let pkg: OntologyPackage
      try {
        pkg = loadPackage(dir)
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      const sig = (() => {
        try {
          return buildTaskSignature({ pkg, scenarioId, datasetSummary: summaryOf(dataset) })
        } catch (e) {
          fail(e instanceof Error ? e.message : String(e))
        }
      })()
      print({
        unitKey: unitKeyOf(sig),
        packageScope: sig.packageScope,
        scenarioId: sig.scenarioId,
        datasetDigest: datasetDigest(dataset),
      })
      return
    }
    case 'expose': {
      // T3 泛化协议：暴露台账（append-only `<root>/evals/exposure-ledger.jsonl`）
      const qId = flagStr(args, 'q')
      const goldenId = flagStr(args, 'golden')
      const purpose = flagStr(args, 'purpose')
      const by = flagStr(args, 'by')
      const packageScope = optionalFlagValue(args, 'package')
      const repairId = optionalFlagValue(args, 'repair')
      const note = optionalFlagValue(args, 'note')
      try {
        const entry = recordExposure(root, {
          qId,
          goldenId,
          purpose: purpose as 'train' | 'feedback' | 'repair',
          by,
          ...(packageScope !== undefined ? { packageScope } : {}),
          ...(repairId !== undefined ? { repairId } : {}),
          ...(note !== undefined ? { note } : {}),
        })
        print(entry)
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      return
    }
    case 'generalization': {
      // T3 泛化协议：held-out 同 unit / 跨 unit 分桶报告（manifest 只读 qId/goldenId 两键）
      const runIds = args._.slice(2)
      if (runIds.length === 0) fail('runs generalization requires <runId...>')
      const questionsDir = resolve(flagStr(args, 'questions'))
      const manifestPath = join(questionsDir, 'manifest.json')
      if (!existsSync(manifestPath)) fail(`questions manifest not found: ${manifestPath}`)
      let manifestRaw: unknown
      try {
        manifestRaw = JSON.parse(readFileSync(manifestPath, 'utf8'))
      } catch {
        fail(`questions manifest is not valid JSON: ${manifestPath}`)
      }
      if (!Array.isArray(manifestRaw)) fail(`questions manifest 须为数组: ${manifestPath}`)
      const questions: GeneralizationQuestionRef[] = []
      for (let i = 0; i < manifestRaw.length; i++) {
        const item = manifestRaw[i]
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          fail(`questions manifest[${i}] 须为对象: ${manifestPath}`)
        }
        const rec = item as Record<string, unknown>
        const qId = rec['qId']
        const goldenId = rec['goldenId']
        if (typeof qId !== 'string' || qId === '') fail(`questions manifest[${i}] 缺 qId（须为非空字符串）`)
        if (typeof goldenId !== 'string' || goldenId === '') fail(`questions manifest[${i}] 缺 goldenId（须为非空字符串）`)
        questions.push({ qId, goldenId })
      }
      // protocol（缺省取 <questions>/protocol.json；缺 protocol/缺 unit → 该题 unknownUnit）
      let protocolPath: string | undefined
      const protocolFlag = flagFileArg(args, 'protocol')
      if (protocolFlag !== undefined) protocolPath = resolve(protocolFlag)
      else {
        const sidecar = join(questionsDir, 'protocol.json')
        if (existsSync(sidecar)) protocolPath = sidecar
      }
      const unitByQid = new Map<string, string>()
      if (protocolPath !== undefined) {
        if (!existsSync(protocolPath)) fail(`protocol not found: ${protocolPath}`)
        let pj: unknown
        try {
          pj = JSON.parse(readFileSync(protocolPath, 'utf8'))
        } catch {
          fail(`protocol is not valid JSON: ${protocolPath}`)
        }
        const units = pj !== null && typeof pj === 'object' && !Array.isArray(pj)
          ? (pj as Record<string, unknown>)['units']
          : undefined
        if (units === null || typeof units !== 'object' || Array.isArray(units)) {
          fail(`protocol.units 须为对象: ${protocolPath}`)
        }
        for (const [qId, entry] of Object.entries(units as Record<string, unknown>)) {
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
          const uk = (entry as Record<string, unknown>)['unitKey']
          if (typeof uk === 'string' && uk !== '') unitByQid.set(qId, uk)
        }
      }
      const questionsWithUnits: GeneralizationQuestionRef[] = questions.map((q) => ({
        ...q,
        unitKey: unitByQid.get(q.qId) ?? null,
      }))
      for (const runId of runIds) {
        try {
          loadRunRecord(root, runId)
        } catch (e) {
          fail(`runId 无效或运行记录缺失: ${runId}（${e instanceof Error ? e.message : String(e)}）`)
        }
      }
      const runIdSet = new Set(runIds)
      let report: GeneralizationReport
      try {
        const judgments = listEvalLedger(root).filter(
          (e): e is EvalJudgmentEntry => e.kind === 'judgment' && runIdSet.has(e.runId),
        )
        report = buildGeneralizationReport({
          questions: questionsWithUnits,
          judgments,
          exposures: listExposures(root),
          now: new Date(),
        })
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      print(report)
      return
    }
    case 'repair': {
      // T3 修复闭环：失败反馈 → 诊断 → 阈值提案（无 --queue 只读；--queue 才写知识队列）
      const action = args._[2]
      if (action !== 'propose') fail('runs repair 需要子命令 propose')
      const dir = resolve(flagStr(args, 'dir'))
      const runId = flagStr(args, 'run')
      const goldenId = flagStr(args, 'golden')
      const by = flagStr(args, 'by')
      // 可选值旗标显式类型校验（裸写 boolean → fail-loud，不静默当未传）
      const candidateId = optionalFlagValue(args, 'candidate')
      const dataFile = flagFileArg(args, 'data')
      const dataDirRaw = optionalFlagValue(args, 'data-dir')
      const outRaw = flagFileArg(args, 'out')
      // --data 的存在性/JSON 校验提前到 readGolden 之前：坏路径/坏 JSON 不得留下 golden-access 审计行
      const datasetForObserved = dataFile !== undefined ? loadDatasetFile(dataFile) : undefined
      let pkg: OntologyPackage
      let record: RunRecord
      try {
        pkg = loadPackage(dir)
        record = loadRunRecord(root, runId)
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      let golden: AnswerJudgeGolden
      let goldenSha256: string
      try {
        const out = readGolden(root, goldenId, { by, purpose: 'repair-propose' })
        golden = out.golden
        goldenSha256 = out.access.sha256
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      // 观察面：候选投影（含全精度 riskScore）；not_exists 按候选预过滤（与 T2 编排同口径）
      const expectedCand =
        golden.expected !== undefined && typeof golden.expected['candidateId'] === 'string'
          ? golden.expected['candidateId']
          : undefined
      const filterCand = candidateId ?? expectedCand
      let records = record.result.candidates.map((c) => ({
        candidateId: c.candidateId,
        objectRef: c.objectRef,
        riskScore: c.riskScore,
        ...(c.riskLevel === undefined ? {} : { riskLevel: c.riskLevel }),
        hitRuleIds: [...c.hitRuleIds],
      }))
      if (golden.expectation === 'not_exists' && filterCand !== undefined) {
        records = records.filter((r) => r.candidateId === filterCand)
      }
      // 按 judgeRun 同口径推导 observed：缺数推导顺序 = 台账判定（同 goldenSha256）> --data（dataset×requiredData）
      // > run 缺数留痕（deriveJudgeObservation）。
      const observed = deriveJudgeObservation(record, golden, {
        records,
        ...(datasetForObserved !== undefined ? { dataset: datasetForObserved } : {}),
      })
      let judgment = judgeAnswer(golden, observed)
      // 同一 (runId,goldenId) 已有与当前金标 sha 一致的最近一次 runs judge 判定 → 直接复用（口径完全一致）
      const pairJudgments = listEvalLedger(root).filter(
        (e): e is EvalJudgmentEntry => e.kind === 'judgment' && e.runId === runId && e.goldenId === goldenId,
      )
      const latestJudgment = pairJudgments[pairJudgments.length - 1]
      let usedLedgerJudgment = false
      if (latestJudgment !== undefined && latestJudgment.goldenSha256 === goldenSha256) {
        judgment = latestJudgment.result
        usedLedgerJudgment = true
      }
      let proposal: RepairProposal
      try {
        proposal = buildRepairProposal({
          pkg,
          record,
          golden,
          judgment,
          goldenSha256,
          ...(candidateId !== undefined ? { candidateId } : {}),
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        // 缺数场景（requiredData 非空）但既无同 sha 台账判定也未传 --data：回退口径可能把缺数判成 satisfied=true，
        // 拒绝文案附可操作提示（其余 satisfied=true 场景文案不变）。
        if (
          msg.startsWith('judgment satisfied=true')
          && golden.requiredData !== undefined && golden.requiredData.length > 0
          && dataFile === undefined && !usedLedgerJudgment
        ) {
          fail('judgment satisfied=true，无需修复提案（金标含 requiredData 且本次未提供 --data、无同 goldenSha256 台账判定；若为缺数场景请传 --data <dataset.json> 复算）')
        }
        fail(msg)
      }
      const outFlag = outRaw !== undefined ? resolve(outRaw) : undefined
      if (outFlag !== undefined) {
        mkdirSync(dirname(outFlag), { recursive: true })
        writeFileSync(outFlag, `${JSON.stringify(proposal, null, 2)}\n`, 'utf8')
      }
      let queued: Array<{ id: string; name: string; kind: string; forcedReview: boolean; confidence: number }> = []
      let knowledgeRoot: string | undefined
      if (args.flags['queue'] === true && proposal.drafts.length > 0) {
        const base = basename(root)
        const dataDir = dataDirRaw !== undefined ? resolve(dataDirRaw) : base === 'workspace' ? dirname(root) : root
        try {
          const knowledge = new KnowledgeStore(dataDir)
          for (const draft of proposal.drafts) {
            const c = knowledge.addDraft({
              packageId: `${pkg.meta.name}@${pkg.meta.version}`,
              item: draft,
              provenance: { runId: record.runId },
            })
            queued.push({ id: c.id, name: c.name, kind: c.targetKind, forcedReview: c.forcedReview, confidence: c.confidence })
          }
        } catch (e) {
          fail(e instanceof Error ? e.message : String(e))
        }
        knowledgeRoot = dataDir
      }
      print({
        ...proposal,
        ...(args.flags['queue'] === true ? { queued } : {}),
        ...(knowledgeRoot !== undefined ? { knowledgeRoot } : {}),
        ...(outFlag !== undefined ? { out: outFlag } : {}),
      })
      return
    }
    case 'export': {
      const runId = args._[2]
      if (!runId) fail('runs export requires <runId>')
      // 审计包（P1a）：run + report + manifest（CLI 无治理链数据源，chain 缺席如登记）
      const out = exportAuditPackage(root, runId)
      // P1b 可选签名：--sign-key 私钥 PEM + --sign-key-id（overlay 步骤，manifest 补标记后签字）
      let signed = false
      let signatureLocator: string | undefined
      const signKey = flagStr(args, 'sign-key', '')
      const signKeyId = flagStr(args, 'sign-key-id', '')
      if (signKey !== '' || signKeyId !== '') {
        if (signKey === '' || signKeyId === '') fail('runs export --sign-key 与 --sign-key-id 须同传')
        const pem = readFileSync(resolve(signKey), 'utf8')
        const dir = join(root, 'runs', 'exports')
        const signedOut = signAuditPackage(dir, runId, { privateKeyPem: pem, keyId: signKeyId })
        signed = true
        signatureLocator = `runs/exports/${signedOut.signatureLocatorName}`
      }
      print({
        ok: true,
        locator: out.locator,
        reportLocator: out.reportLocator,
        manifestLocator: out.manifestLocator,
        ...(signatureLocator === undefined ? {} : { signatureLocator }),
        archivedAt: out.archivedAt,
        signed,
        humanReviewRequired: true,
      })
      return
    }
    case 'verify': {
      // 离线验签（P1b）：--dir 直接给导出目录（第三方只拿包+信任根）；否则 <root>/runs/exports。
      // 位置参数 runId 可选：多包导出目录时精确指定单包（评审 gap-3）。
      const trustFile = flagStr(args, 'trust', '')
      if (trustFile === '') fail('runs verify requires --trust <trust-root.json>')
      let trustRoot: TrustRoot
      try {
        trustRoot = JSON.parse(readFileSync(resolve(trustFile), 'utf8')) as TrustRoot
      } catch {
        fail('trust-root.json 不可读/非合法 JSON')
      }
      const dirFlag = flagStr(args, 'dir', '')
      const dir = dirFlag !== '' ? resolve(dirFlag) : join(root, 'runs', 'exports')
      const runIdArg = args._[2]
      const result = verifyAuditPackage(dir, trustRoot, runIdArg === undefined ? undefined : { runId: runIdArg })
      print(result)
      if (!result.ok) process.exit(3)
      return
    }
    default:
      fail(`unknown runs subcommand ${String(sub)}`)
  }
}

/** 信任根（signed-delivery P1b）：keygen 生成 Ed25519 密钥对 + 公钥发布文档。 */
function cmdTrust(sub: string | undefined, args: Args): void {
  switch (sub) {
    case 'keygen': {
      const out = flagStr(args, 'out', '')
      if (out === '') fail('trust keygen requires --out <dir>')
      const dir = resolve(out)
      const keyIdFlag = flagStr(args, 'key-id', '')
      const gen = generateTrustKeyPair({
        ...(keyIdFlag === '' ? {} : { keyId: keyIdFlag }),
        ...(flagStr(args, 'published-by', '') === '' ? {} : { publishedBy: flagStr(args, 'published-by', '') }),
      })
      // 私钥落 private/（部署侧保管，不入包不入仓）；公钥进 trust-root.json（带外发布）
      mkdirSync(join(dir, 'private'), { recursive: true })
      writeFileSync(join(dir, 'private', `${gen.keyId}.pem`), gen.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
      writeFileSync(join(dir, 'trust-root.json'), `${JSON.stringify(gen.trustRoot, null, 2)}\n`, 'utf8')
      print({
        ok: true,
        keyId: gen.keyId,
        trustRoot: join(dir, 'trust-root.json'),
        privateKey: join(dir, 'private', `${gen.keyId}.pem`),
        note: '私钥由部署侧保管（不入包不入仓）；trust-root.json 经带外渠道发布给验签方',
      })
      return
    }
    default:
      fail(`unknown trust subcommand ${String(sub)}`)
  }
}

function summaryOf(dataset: RuntimeDataset): {
  objects: number
  relations: number
  behaviors: number
  candidates: number
} {
  return {
    objects: dataset.objects.length,
    relations: dataset.relations.length,
    behaviors: dataset.behaviors?.length ?? 0,
    candidates: dataset.candidates.length,
  }
}

function loadDatasetFile(path: string): RuntimeDataset {
  const file = resolve(path)
  if (!existsSync(file)) fail(`dataset file not found: ${path}`)
  try {
    // 信任面（可信取数 T1.2）：CLI 载入即标记文件来源。
    return { ...(JSON.parse(readFileSync(file, 'utf8')) as RuntimeDataset), provenance: 'file' }
  } catch {
    fail(`dataset file is not valid JSON: ${path}`)
  }
}

/** 经验闭环组（experience-loop S5）：recall / annotate / diff / list —— CLI 验收面。 */
function cmdExp(sub: string | undefined, args: Args): void {
  const root = workspaceOf(args).root
  switch (sub) {
    case 'recall': {
      const dir = flagStr(args, 'dir')
      const scenarioId = flagStr(args, 'scenario')
      const dataset = loadDatasetFile(flagStr(args, 'data'))
      const pkg = loadPackage(dir)
      const signature = buildTaskSignature({ pkg, scenarioId, datasetSummary: summaryOf(dataset) })
      const topK = typeof args.flags['top-k'] === 'string' ? Number(args.flags['top-k']) : undefined
      const threshold = typeof args.flags['threshold'] === 'string' ? Number(args.flags['threshold']) : undefined
      const result = retrieveSimilar(
        root,
        { signature, externalRefs: pkg.meta.externalRefs },
        { topK, threshold },
      )
      print({
        signature: {
          scenarioId: signature.scenarioId,
          packageScope: signature.packageScope,
          stepShape: signature.stepShape,
          dataBand: signature.dataBand,
          digest: signature.digest.slice(0, 12),
        },
        coldStart: result.coldStart,
        digestMatch: result.digestMatch?.runId ?? null,
        hits: result.hits.map((h) => ({
          runId: h.note.runId,
          score: Number(h.score.toFixed(3)),
          outcome: h.note.outcome,
          counterexample: h.note.counterexample,
          reasons: h.reasons,
        })),
      })
      return
    }
    case 'annotate': {
      const dir = flagStr(args, 'dir')
      const runId = flagStr(args, 'run')
      const outcome = flagStr(args, 'outcome')
      if (!['success', 'partial', 'failure', 'pending-human'].includes(outcome)) {
        fail('--outcome must be success|partial|failure|pending-human')
      }
      const rec = loadRunRecord(root, runId)
      // 闸门复用：审计结果约束 outcome——审计未过不得标 success（除非 counterexample）
      let existing: import('./experience.js').ExperienceNote | null = null
      try {
        existing = loadExperienceNote(root, runId)
      } catch {
        existing = null
      }
      const counterexample = args.flags['counterexample'] === true || args.flags['counterexample'] === 'true'
        ? true
        : args.flags['counterexample'] === 'false'
          ? false
          : existing?.counterexample === true
      if (outcome === 'success' && rec.result.audit.passed !== true && !counterexample) {
        fail('audit not passed — cannot annotate success (use failure/partial or --counterexample)')
      }
      // patch 语义（M2）：已有 note 保留人审字段（misTransfer/reusedFrom/reviewFocus），
      // 只覆写本次显式传入的旗标——CLI 二次标注不得静默抹掉人工判定。
      // 旧版签名（无 ruleShape）：人审触碰即按当前包升版（annotate = 确认仍对当前语义负责）。
      let signature = existing?.signature ?? buildTaskSignature({
        pkg: loadPackage(dir),
        scenarioId: rec.scenarioId,
        datasetSummary: rec.datasetSummary,
      })
      if (existing && isLegacySignature(existing.signature)) {
        const upgraded = upgradeLegacySignature(existing.signature, loadPackage(dir))
        if (upgraded) signature = upgraded
      }
      let reusedFrom: { runId: string; diff: ReturnType<typeof buildDiffTable> } | undefined
      if (typeof args.flags['reused-from'] === 'string') {
        const srcId = args.flags['reused-from']
        const src = loadExperienceNote(root, srcId)
        reusedFrom = { runId: srcId, diff: buildDiffTable(signature, src.signature) }
      } else {
        reusedFrom = existing?.reusedFrom
      }
      const note: import('./experience.js').ExperienceNote = {
        runId,
        signature,
        outcome: outcome as import('./experience.js').ExperienceOutcome,
        outcomeReason:
          typeof args.flags['reason'] === 'string' ? args.flags['reason'] : existing?.outcomeReason,
        skillRefsUsed: existing?.skillRefsUsed ?? signature.skillRefs,
        reusedFrom,
        counterexample,
        misTransfer: existing?.misTransfer,
        reviewFocus:
          typeof args.flags['review-focus'] === 'string'
            ? args.flags['review-focus'].split(',').map((s) => s.trim()).filter(Boolean)
            : existing?.reviewFocus,
        savedAt: new Date().toISOString(),
      }
      const file = saveExperienceNote(root, note)
      print({ ok: true, runId, outcome, counterexample, patched: existing !== null, file: basename(file) })
      return
    }
    case 'diff': {
      const dir = flagStr(args, 'dir')
      const scenarioId = flagStr(args, 'scenario')
      const sourceId = flagStr(args, 'source')
      const dataset = loadDatasetFile(flagStr(args, 'data'))
      const pkg = loadPackage(dir)
      const query = buildTaskSignature({ pkg, scenarioId, datasetSummary: summaryOf(dataset) })
      const source = loadExperienceNote(root, sourceId)
      const draft = buildDiffTable(query, source.signature)
      print({
        query: { scenarioId: query.scenarioId, digest: query.digest.slice(0, 12) },
        source: { runId: source.runId, digest: source.signature.digest.slice(0, 12) },
        draft,
      })
      return
    }
    case 'list': {
      print({
        experiences: listExperienceNotes(root).map((n) => ({
          runId: n.runId,
          scenarioId: n.signature.scenarioId,
          outcome: n.outcome,
          counterexample: n.counterexample,
          legacySignature: isLegacySignature(n.signature),
          reusedFrom: n.reusedFrom?.runId ?? null,
          misTransfer: n.misTransfer?.judged ?? false,
          savedAt: n.savedAt,
        })),
        legacyNote: 'legacySignature=true 表示 0.2.0 前旧签名（无 ruleShape）；annotate 该条时按当前包升版',
      })
      return
    }
    case 'abstract': {
      const dir = flagStr(args, 'dir')
      const pkg = loadPackage(dir)
      // 目标须是 DRAFT：ISSUED 只读（P1）——对已签发版本排队只会出物化死端草案
      if (readPackageMeta(dir).status === 'ISSUED') {
        fail('--dir 指向已签发版本：请 fork 新版本后在 DRAFT 上总结（P1）')
      }
      const minCluster = typeof args.flags['min-cluster'] === 'string' ? Number(args.flags['min-cluster']) : undefined
      // 断链 B：--include-prior-versions 放行同 meta.name 历史版本经验（含 ISSUED 生产版）参赛，
      // 草案落当前 --dir 指向的 DRAFT 版本。
      const includePriorVersions = args.flags['include-prior-versions'] === true
      const abs = abstractSkillDrafts(root, { pkg, minCluster, includePriorVersions })
      const counters = abstractCounterexampleDrafts(root, { pkg, minCluster, includePriorVersions })
      // knowledge 队列根：优先 --data-dir（L3）；否则按默认布局推断（workspace 目录名约定）。
      // workspace 布局下 dataDir = dirname(workspace)；否则同根。目录改名时请显式传 --data-dir。
      const dataDirFlag = typeof args.flags['data-dir'] === 'string' ? resolve(args.flags['data-dir']) : undefined
      const base = basename(root)
      const dataDir = dataDirFlag ?? (base === 'workspace' ? dirname(root) : root)
      const knowledge = new KnowledgeStore(dataDir)
      const queued: Array<{ id: string; name: string; kind: string; runId: string; members: number }> = []
      for (const a of [...abs, ...counters]) {
        const c = knowledge.addDraft({
          packageId: `${pkg.meta.name}@${pkg.meta.version}`,
          item: a.draft,
          provenance: { runId: a.memberRunIds[0] },
        })
        queued.push({ id: c.id, name: c.name, kind: a.draft.targetKind, runId: a.memberRunIds[0], members: a.memberRunIds.length })
      }
      print({
        queued,
        skills: abs.length,
        counters: counters.length,
        knowledgeRoot: dataDir,
        note: '草案已入队（pending），物化必经人审',
      })
      return
    }
    case 'compress': {
      const retainDays = typeof args.flags['retain-days'] === 'string' ? Number(args.flags['retain-days']) : undefined
      const apply = args.flags['apply'] === true
      const report = compressExperiences(root, { retainDays, apply })
      print({ ...report, applied: apply })
      return
    }
    default:
      fail(`unknown exp subcommand ${String(sub)}`)
  }
}

function cmdK(sub: string | undefined, args: Args): void {
  try {
    const store = kStoreOf(args)
    switch (sub) {
      case 'index': {
        print({ index: store.loadIndex(), versions: store.listVersions() })
        return
      }
      case 'tags': {
        print(store.listTags())
        return
      }
      case 'tag': {
        const action = args._[2]
        if (action !== 'register') fail(`unknown k tag subcommand ${String(action)}`)
        print(
          store.registerTag(flagStr(args, 'tag'), {
            ...(typeof args.flags['description'] === 'string' ? { description: args.flags['description'] } : {}),
            ...(typeof args.flags['by'] === 'string' ? { registeredBy: args.flags['by'] } : {}),
          }),
        )
        return
      }
      case 'draft': {
        const raw = readJsonFile<unknown>(flagStr(args, 'file'))
        const items = Array.isArray(raw) ? raw : [raw]
        const fallbackTag = optionalFlagValue(args, 'tag')
        const added = items.map((it) => {
          if (!it || typeof it !== 'object' || Array.isArray(it)) {
            fail('k draft: JSON 条目须为对象')
          }
          const obj = it as Record<string, unknown>
          const tag = typeof obj['tag'] === 'string' ? obj['tag'] : fallbackTag ?? ''
          const payload = obj['payload']
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            fail('k draft: payload 须为对象')
          }
          return store.addDraft({
            tag,
            targetKind: obj['targetKind'] as KTargetKind,
            ...(obj['op'] === 'create' || obj['op'] === 'update' ? { op: obj['op'] } : {}),
            ...(typeof obj['targetId'] === 'string' ? { targetId: obj['targetId'] } : {}),
            name: typeof obj['name'] === 'string' ? obj['name'] : '',
            payload: payload as Record<string, JsonValue>,
            confidence: typeof obj['confidence'] === 'number' ? obj['confidence'] : Number.NaN,
            ...(typeof obj['rationale'] === 'string' ? { rationale: obj['rationale'] } : {}),
          })
        })
        print({ added })
        return
      }
      case 'update': {
        const patch: { name?: string; payload?: Record<string, unknown>; rationale?: string; confidence?: number } = {}
        if (typeof args.flags['name'] === 'string') patch.name = args.flags['name']
        if (typeof args.flags['rationale'] === 'string') patch.rationale = args.flags['rationale']
        if (args.flags['confidence'] !== undefined) patch.confidence = Number(args.flags['confidence'])
        const pf = optionalFlagValue(args, 'payload-file')
        if (pf !== undefined) patch.payload = readJsonFile<Record<string, unknown>>(pf)
        print(store.updateCandidate(flagStr(args, 'id'), patch))
        return
      }
      case 'queue': {
        const status = optionalFlagValue(args, 'status') as DraftStatus | undefined
        const tag = optionalFlagValue(args, 'tag')
        print(
          store.listCandidates({
            ...(tag !== undefined ? { tag } : {}),
            ...(status !== undefined ? { status } : {}),
          }),
        )
        return
      }
      case 'review': {
        const action = flagStr(args, 'action')
        if (action !== 'approve' && action !== 'reject' && action !== 'merge') {
          fail('k review: --action must be approve|reject|merge')
        }
        print(
          store.reviewCandidate(flagStr(args, 'id'), action, {
            ...(typeof args.flags['merge-into'] === 'string' ? { mergeIntoName: args.flags['merge-into'] } : {}),
            ...(typeof args.flags['by'] === 'string' ? { reviewedBy: args.flags['by'] } : {}),
          }),
        )
        return
      }
      case 'preview': {
        const ids = flagStr(args, 'ids').split(',').map((s) => s.trim()).filter(Boolean)
        print(store.previewMaterialize(ids))
        return
      }
      case 'materialize': {
        const ids = flagStr(args, 'ids').split(',').map((s) => s.trim()).filter(Boolean)
        print(
          store.materialize(ids, {
            ...(typeof args.flags['by'] === 'string' ? { createdBy: args.flags['by'] } : {}),
          }),
        )
        return
      }
      case 'versions': {
        print(store.listVersions())
        return
      }
      case 'show': {
        print(store.getVersion(flagStr(args, 'version')))
        return
      }
      case 'transition': {
        const to = flagStr(args, 'to')
        if (to !== 'IN_REVIEW' && to !== 'ISSUED') fail('k transition: --to must be IN_REVIEW|ISSUED')
        print(
          store.transition(flagStr(args, 'version'), to, {
            ...(typeof args.flags['by'] === 'string' ? { issuedBy: args.flags['by'] } : {}),
            ...(typeof args.flags['note'] === 'string' ? { note: args.flags['note'] } : {}),
          }),
        )
        return
      }
      default:
        fail(`unknown k subcommand ${String(sub)}`)
    }
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
}

/**
 * P4 迁移工具：存量包内 O1 → K 草案提案（入 K 队列走人审，不直写 K）。
 * - 字典/对象/关系逐条与当前 K 快照比对：缺失 → create 提案；不一致 → update 对齐提案；一致 → 跳过。
 * - 幂等：重复执行经 K 队列同键就地更新载荷，不产生重复提案。
 * - `--dry-run` 只出计划（不登记 TAG、不写队列）；`--tag` 缺省取包 domain（知识域标签，未登记则登记）。
 * - ISSUED 存量包红线（改须 fork）不在本命令处理：先 `package fork` 再对新版本迁移。
 */
function cmdMigrateK(args: Args): void {
  try {
    const dir = resolve(flagStr(args, 'dir'))
    const root = typeof args.flags['root'] === 'string' ? args.flags['root'] : resolve(process.cwd(), 'workspace')
    const dryRun = args.flags['dry-run'] === true
    const by = typeof args.flags['by'] === 'string' ? args.flags['by'].trim() : ''
    const meta = readPackageMeta(dir)
    const loaded = loadPackageDetailed(dir)
    const store = new KStore(root)
    const tag =
      args.flags['tag'] !== undefined ? normalizeKTag(flagStr(args, 'tag')) : normalizeKTag(meta.domain)
    const hadTag = store.listTags().some((t) => t.tag === tag)
    if (!dryRun) {
      store.registerTag(tag, {
        ...(by !== '' ? { registeredBy: by } : {}),
        description: `知识域标签（migrate-k 自 ${meta.name}@${meta.version} 平移）`,
      })
    }
    const versions = store.listVersions()
    const latest = versions.length > 0 ? versions[versions.length - 1] : null
    const snap = latest !== null ? store.getVersion(latest.kver).snapshot : emptyKnowledgeSnapshot()
    const kEls = new Map<string, unknown>([
      ...snap.dicts.map((d) => [d.id, d] as const),
      ...snap.objects.map((o) => [o.id, o] as const),
      ...snap.relations.map((r) => [r.id, r] as const),
    ])
    const entries: Array<{ targetKind: 'Dictionary' | 'ObjectType' | 'RelationType'; el: Record<string, unknown> }> = [
      ...loaded.local.dictionaries.map((el) => ({
        targetKind: 'Dictionary' as const,
        el: el as unknown as Record<string, unknown>,
      })),
      ...loaded.local.objects.map((el) => ({
        targetKind: 'ObjectType' as const,
        el: el as unknown as Record<string, unknown>,
      })),
      ...loaded.local.relations.map((el) => ({
        targetKind: 'RelationType' as const,
        el: el as unknown as Record<string, unknown>,
      })),
    ]
    const queued: Array<{ op: 'create' | 'update'; targetKind: string; id: string; name: string }> = []
    const identical: string[] = []
    let creates = 0
    let updates = 0
    const rationale = `migrate-k: ${meta.name}@${meta.version} 包内 O1 平移（待人审）`
    for (const { targetKind, el } of entries) {
      const id = String(el['id'] ?? '')
      const name = String(el['name'] ?? id)
      const kEl = kEls.get(id)
      if (kEl !== undefined && elementContentDigest(kEl) === elementContentDigest(el)) {
        identical.push(id)
        continue
      }
      if (kEl === undefined) {
        creates++
        if (!dryRun) {
          store.addDraft({ tag, targetKind, name, payload: { ...el } as Record<string, JsonValue>, confidence: 1, rationale })
        }
        queued.push({ op: 'create', targetKind, id, name })
      } else {
        updates++
        if (!dryRun) {
          store.addDraft({
            tag,
            targetKind,
            op: 'update',
            targetId: id,
            name,
            payload: kUpdatePayloadOf(targetKind, el) as Record<string, JsonValue>,
            confidence: 1,
            rationale: `${rationale}；与 K 内容不一致，出对齐提案`,
          })
        }
        queued.push({ op: 'update', targetKind, id, name })
      }
    }
    print({
      package: `${meta.name}@${meta.version}`,
      tag,
      tagRegistered: !hadTag,
      kver: latest?.kver ?? null,
      dryRun,
      counts: { creates, updates, identical: identical.length },
      queued,
    })
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
}

/** update 提案载荷（只取 K 层可更新白名单内的字段，防脏键入队）。 */
function kUpdatePayloadOf(targetKind: string, el: Record<string, unknown>): Record<string, unknown> {
  const pick = (keys: string[]): Record<string, unknown> =>
    Object.fromEntries(keys.filter((k) => el[k] !== undefined).map((k) => [k, el[k]]))
  if (targetKind === 'ObjectType') return pick(['name', 'idRule', 'attributes', 'lifecycle'])
  if (targetKind === 'RelationType') return pick(['name', 'from', 'to', 'attributes'])
  return pick(['name', 'values'])
}

function cmdKnowledge(sub: string | undefined, args: Args): void {
  const store = knowledgeOf(args)
  switch (sub) {
    case 'upload': {
      const sourceType = flagStr(args, 'type') as SourceType
      if (!SOURCE_TYPES.includes(sourceType)) fail(`--type must be one of ${SOURCE_TYPES.join('|')}`)
      const content = readFileSync(flagStr(args, 'file'), 'utf8')
      const rec = store.uploadSource({
        packageId: flagStr(args, 'package'),
        sourceType,
        name: flagStr(args, 'name'),
        content,
      })
      print(rec)
      return
    }
    case 'parse': {
      const llmName = typeof args.flags['llm'] === 'string' ? args.flags['llm'] : 'heuristic'
      const llm = llmName === 'deepseek' ? new DeepSeekLlm() : new HeuristicLlm()
      void store.parseSource(flagStr(args, 'source'), llm).then(({ added, engine }) => {
        print({
          ok: true,
          engine,
          added: added.map((c) => ({
            id: c.id,
            layer: c.layer,
            kind: c.targetKind,
            name: c.name,
            confidence: c.confidence,
            forcedReview: c.forcedReview,
          })),
        })
      }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
      return
    }
    case 'queue': {
      const packageId = typeof args.flags['package'] === 'string' ? args.flags['package'] : undefined
      print(store.listCandidates({ packageId }))
      return
    }
    case 'review': {
      const action = flagStr(args, 'action') as 'approve' | 'reject' | 'merge'
      const c = store.reviewCandidate(flagStr(args, 'id'), action, {
        mergeIntoName: typeof args.flags['merge-into'] === 'string' ? args.flags['merge-into'] : undefined,
      })
      print(c)
      return
    }
    case 'materialize': {
      const ids = flagStr(args, 'ids').split(',').map((s) => s.trim()).filter(Boolean)
      const result = store.materialize(resolve(flagStr(args, 'dir')), ids)
      print(result)
      return
    }
    default:
      fail(`unknown knowledge subcommand ${String(sub)}`)
  }
}

/** 审计/测试辅助：仅打印校验摘要（不写 quality-report）。 */
export function validateSummary(dir: string): ReturnType<typeof buildQualityReport> {
  return buildQualityReport(dir)
}

main()
