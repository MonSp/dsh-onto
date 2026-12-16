#!/usr/bin/env node
/**
 * T2 负迁移度量：对 gold 包【副本】做确定性噪声变异（W / T / E 三轴）。
 *
 * 用法：
 *   node scripts/noise-mutate.mjs <goldPkgCopyDir> <outDir> [--axes W,T,E|all] [--seed 42] [--force]
 *
 * 轴定义（均确定性、同 seed 同结果；变异后必须 validate 0 error + derive 过门禁）：
 *   W 权重重排：对 `o2-behavior-rules/rules/score-rules.yaml` 的规则权重做 seed 洗牌重排（保持
 *     权重多重集不变 → 和恒为 1）；同步刷新 `o2-behavior-rules/skill-templates/*.yaml` 的
 *     template.weights 映射（否则 validate WEIGHT_SET_MISMATCH 拦截）。
 *   T 阈值反转：每条打分规则 threshold t → round6(1 − t)（0.5 反转后仍为 0.5，不计变异；若某包
 *     所有阈值反转后均不变则 fail-loud）。
 *   E 排除删减：删除 `o2-behavior-rules/rules/exclusion-rules.yaml` 的全部排除规则（drop+downweight），
 *     并同步从 `o3-scenarios/*.yaml` 的 scenario.exclusionRefs 移除被删规则 ID（否则 validate
 *     REF_UNCLOSED 拦截）；删除后 exclusionRefs 可为空数组（运行时 ruleEngineConfigOf 对空数组
 *     收窄为 0 条排除规则）。
 *   不在首期：F（featureSources 指错）轴——CLI run 路径不投影/使用 featureSources，该字段不可观测，
 *     变异了也测不到差异（如实不纳入，见 scripts/negative-transfer/README.md）。
 *
 * 约束：
 * - 只改 outDir 副本；srcDir 不被写入（仅 cpSync 读取）。outDir 已存在（含空目录）→ fail-loud
 *   （加 --force 才允许覆盖清空——只清 outDir 自身）；srcDir 与 outDir 相同/互为祖先、或 outDir 为
 *   盘根/仓库根/用户主目录/当前工作目录自身或其祖先 → fail-loud（危险路径拒跑）。路径守卫先经
 *   `realpathSync.native` 物理规范化（outDir 不存在时对其最近存在祖先 realpath 再拼回剩余段），
 *   junction/symlink 别名与 Windows 8.3 短名不能绕过比较（且在 rmSync 前拒绝）。
 * - 任一轴变异数为 0 → fail-loud（退出码 2），不产出「空变异假装有噪声」的包。
 * - 全部失败路径统一清理本次创建的 outDir（不残留）→ stderr + 退出码 2。
 * - 成功后写来源侧车 `<outDir>/noise-provenance.json`（根级 JSON 不在 listSourceFiles 源清单内，
 *   不影响派生门禁）：gold name@version + manifestDigest + sourceDigest、seed、axes、noise 包指纹。
 * - 输出 stdout 为纯 JSON 摘要（含每处变异旧值→新值、变异计数、validate/derive/gate 结果）；
 *   失败统一 stderr + 退出码 2。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  derivePackage,
  dumpYaml,
  loadYaml,
  readManifest,
  readPackageMeta,
  sha256Text,
  validatePackageDir,
  verifyDerived,
} from '../core/dist/index.js'

class CliError extends Error {
  constructor(message, code = 2) {
    super(message)
    this.name = 'CliError'
    this.code = code
  }
}

function fail(message, code = 2) {
  throw new CliError(message, code)
}

/** child 是否等于 parent 或位于 parent 之内（两者须为 resolve 后路径；跨盘符为 false）。 */
function isSameOrInside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * 物理路径规范化（realpathSync.native）：解析 junction/symlink 别名与 Windows 8.3 短名。
 * outDir 尚不存在时：对其最近存在的祖先做 realpath，再把剩余段拼回（剩余段不存在故无别名可解析）。
 * realpath 失败（权限/竞态）→ fail-closed 抛 CliError（在 rmSync 之前拒绝，不冒险放行）。
 */
function canonicalPath(p) {
  let cur = resolve(p)
  const tail = []
  for (;;) {
    if (existsSync(cur)) {
      let real
      try {
        real = realpathSync.native(cur)
      } catch (e) {
        fail(`路径规范化失败（realpathSync.native）: ${cur}（${e instanceof Error ? e.message : String(e)}）`)
      }
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    }
    const parent = dirname(cur)
    if (parent === cur) return cur
    tail.push(basename(cur))
    cur = parent
  }
}

function parseArgs(argv) {
  const opts = { axes: 'all', seed: 42, force: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--axes') {
      opts.axes = argv[++i]
      if (opts.axes === undefined) fail('--axes 需要值（如 W,T,E 或 all）')
    } else if (a.startsWith('--axes=')) {
      opts.axes = a.slice('--axes='.length)
    } else if (a === '--seed') {
      opts.seed = Number(argv[++i])
      if (!Number.isInteger(opts.seed)) fail('--seed 需要整数')
    } else if (a.startsWith('--seed=')) {
      opts.seed = Number(a.slice('--seed='.length))
      if (!Number.isInteger(opts.seed)) fail('--seed 需要整数')
    } else if (a === '--force') {
      opts.force = true
    } else if (a.startsWith('--')) {
      fail(`未知参数: ${a}`)
    } else {
      positional.push(a)
    }
  }
  if (positional.length !== 2) fail('用法: noise-mutate.mjs <goldPkgCopyDir> <outDir> [--axes W,T,E|all] [--seed 42] [--force]')
  return { srcDir: resolve(positional[0]), outDir: resolve(positional[1]), ...opts }
}

/** 确定性 PRNG（mulberry32）：同 seed 同序列。 */
function mulberry32(seed) {
  let a = seed | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle(items, rng) {
  const arr = items.slice()
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

const round6 = (x) => Math.round(x * 1e6) / 1e6
const readYamlDoc = (path) => loadYaml(readFileSync(path, 'utf8'))
const writeYamlDoc = (path, doc) => writeFileSync(path, dumpYaml(doc), 'utf8')

/** W：权重重排（seed 洗牌；无变化时确定性旋转兜底；全等权重 → fail-loud）。 */
function mutateW(outDir, seed) {
  const scorePath = join(outDir, 'o2-behavior-rules/rules/score-rules.yaml')
  const doc = readYamlDoc(scorePath)
  const rules = doc?.rules
  if (!Array.isArray(rules) || rules.length === 0) fail('W 轴无可变异项：score-rules.yaml 无规则')
  const oldWeights = rules.map((r) => r.weight)
  if (oldWeights.some((w) => typeof w !== 'number' || !Number.isFinite(w))) {
    fail('W 轴失败：存在非数值权重')
  }
  let next = shuffle(oldWeights, mulberry32(seed ^ 0x57))
  const diffCount = (arr) => rules.filter((r, i) => arr[i] !== r.weight).length
  if (diffCount(next) === 0) {
    // 洗牌落回原序：确定性旋转找首个非空变异
    for (let k = 1; k < rules.length; k++) {
      const rotated = [...oldWeights.slice(k), ...oldWeights.slice(0, k)]
      if (diffCount(rotated) > 0) {
        next = rotated
        break
      }
    }
  }
  if (diffCount(next) === 0) fail('W 轴无可变异项：所有打分规则权重相等，重排不产生任何变化')
  const details = []
  rules.forEach((r, i) => {
    if (next[i] !== r.weight) {
      details.push({ ruleId: r.id, from: r.weight, to: next[i] })
      r.weight = next[i]
    }
  })
  writeYamlDoc(scorePath, doc)

  // 同步 skill 模板权重映射（同权对照面，否则 validate WEIGHT_SET_MISMATCH）
  const newWeightByRule = new Map(rules.map((r) => [r.id, r.weight]))
  const skillSync = []
  const skillDir = join(outDir, 'o2-behavior-rules/skill-templates')
  if (existsSync(skillDir)) {
    for (const file of readdirSync(skillDir).filter((f) => f.endsWith('.yaml')).sort()) {
      const p = join(skillDir, file)
      const sdoc = readYamlDoc(p)
      const tpl = sdoc?.template
      if (!tpl || typeof tpl.weights !== 'object' || tpl.weights === null) continue
      let touched = false
      for (const [ruleId, w] of Object.entries(tpl.weights)) {
        const nw = newWeightByRule.get(ruleId)
        if (nw !== undefined && w !== nw) {
          skillSync.push({ file, templateId: tpl.id, ruleId, from: w, to: nw })
          tpl.weights[ruleId] = nw
          touched = true
        }
      }
      if (touched) writeYamlDoc(p, sdoc)
    }
  }
  return { changed: details.length, details, skillSync }
}

/** T：阈值反转 t → 1 − t（round6）。 */
function mutateT(outDir) {
  const scorePath = join(outDir, 'o2-behavior-rules/rules/score-rules.yaml')
  const doc = readYamlDoc(scorePath)
  const rules = doc?.rules
  if (!Array.isArray(rules) || rules.length === 0) fail('T 轴无可变异项：score-rules.yaml 无规则')
  const details = []
  const unchanged = []
  for (const r of rules) {
    if (typeof r.threshold !== 'number' || !Number.isFinite(r.threshold)) {
      unchanged.push({ ruleId: r.id, threshold: r.threshold ?? null, reason: '无阈值' })
      continue
    }
    const next = round6(1 - r.threshold)
    if (next === r.threshold) {
      unchanged.push({ ruleId: r.id, threshold: r.threshold, reason: '反转后不变（0.5）' })
      continue
    }
    details.push({ ruleId: r.id, from: r.threshold, to: next })
    r.threshold = next
  }
  if (details.length === 0) fail('T 轴无可变异项：所有打分规则阈值反转后均不变')
  writeYamlDoc(scorePath, doc)
  return { changed: details.length, details, unchanged }
}

/** E：排除规则删减（清空排除规则 + 清理场景 exclusionRefs 引用）。 */
function mutateE(outDir) {
  const exPath = join(outDir, 'o2-behavior-rules/rules/exclusion-rules.yaml')
  const doc = readYamlDoc(exPath)
  const rules = doc?.rules
  if (!Array.isArray(rules) || rules.length === 0) fail('E 轴无可变异项：包内无排除规则')
  const deleted = rules.map((r) => ({
    ruleId: r.id,
    name: r.name,
    action: r.action,
    factor: r.factor ?? null,
    condition: r.condition,
  }))
  doc.rules = []
  writeYamlDoc(exPath, doc)

  const deletedIds = new Set(deleted.map((d) => d.ruleId))
  const scenarioRefsCleaned = []
  const scenDir = join(outDir, 'o3-scenarios')
  if (existsSync(scenDir)) {
    for (const file of readdirSync(scenDir).filter((f) => f.endsWith('.yaml')).sort()) {
      const p = join(scenDir, file)
      const sdoc = readYamlDoc(p)
      const sc = sdoc?.scenario
      if (!sc || !Array.isArray(sc.exclusionRefs)) continue
      const removed = sc.exclusionRefs.filter((id) => deletedIds.has(id))
      if (removed.length === 0) continue
      sc.exclusionRefs = sc.exclusionRefs.filter((id) => !deletedIds.has(id))
      writeYamlDoc(p, sdoc)
      scenarioRefsCleaned.push({ file, scenarioId: sc.id, removed })
    }
  }
  return { changed: deleted.length, details: deleted, scenarioRefsCleaned }
}

let activeOutDir = null
let outDirOwned = false

function main() {
  const { srcDir, outDir, axes: axesRaw, seed, force } = parseArgs(process.argv.slice(2))
  if (!existsSync(join(srcDir, 'package.yaml'))) fail(`输入目录不是包版本目录（缺 package.yaml）: ${srcDir}`)
  const axes = axesRaw.trim().toLowerCase() === 'all'
    ? ['W', 'T', 'E']
    : axesRaw.split(',').map((s) => s.trim().toUpperCase()).filter((s) => s !== '')
  if (axes.length === 0) fail('--axes 为空')
  for (const a of axes) if (!['W', 'T', 'E'].includes(a)) fail(`未知轴 ${a}（支持 W/T/E 或 all）`)
  if (new Set(axes).size !== axes.length) fail('--axes 含重复轴')
  // --force 前置路径安全（先于任何 rmSync）：先做物理路径规范化（junction/symlink/8.3 短名不可绕过），
  // 再判 srcDir/outDir 相同或互为祖先/子目录 → 拒绝
  const srcCanon = canonicalPath(srcDir)
  const outCanon = canonicalPath(outDir)
  if (isSameOrInside(outCanon, srcCanon) || isSameOrInside(srcCanon, outCanon)) {
    fail(`输出目录与输入目录不得相同或互为祖先/子目录（src=${srcDir}；out=${outDir}）`)
  }
  // 明显危险输出目录：盘根 / 仓库根 / 用户主目录 / 当前工作目录 自身或其祖先 → 拒绝（危险根同样 realpath 规范化）
  const repoRoot = canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
  const dangerRoots = [
    ['盘根', canonicalPath(parse(outDir).root)],
    ['仓库根', repoRoot],
    ['用户主目录', canonicalPath(homedir())],
    ['当前工作目录', canonicalPath(process.cwd())],
  ]
  for (const [label, root] of dangerRoots) {
    if (typeof root === 'string' && root !== '' && isSameOrInside(outCanon, root)) {
      fail(`拒绝输出目录 ${outDir}：为${label}（或其祖先）危险路径，--force 可能清空关键目录`)
    }
  }
  if (existsSync(outDir)) {
    if (!force) fail(`输出目录已存在: ${outDir}（确认覆盖请加 --force）`)
    rmSync(outDir, { recursive: true, force: true })
  }
  activeOutDir = outDir
  mkdirSync(outDir, { recursive: true })
  outDirOwned = true
  cpSync(srcDir, outDir, { recursive: true })

  // gold 来源锚点（来源侧车绑定用）：取自输入副本的现行派生 manifest
  const srcMeta = readPackageMeta(srcDir)
  const srcManifest = readManifest(srcDir)
  if (srcManifest === null) fail(`输入包缺 derived/manifest.yaml（gold 副本须已派生）: ${srcDir}`)
  const srcManifestDigest = sha256Text(readFileSync(join(srcDir, 'derived/manifest.yaml'), 'utf8'))
  const goldAnchor = {
    package: `${srcMeta.name}@${srcMeta.version}`,
    name: srcMeta.name,
    version: srcMeta.version,
    manifestDigest: srcManifestDigest,
    sourceDigest: srcManifest.sourceDigest,
  }

  const summary = {}
  for (const axis of axes) {
    if (axis === 'W') summary.W = mutateW(outDir, seed)
    else if (axis === 'T') summary.T = mutateT(outDir)
    else if (axis === 'E') summary.E = mutateE(outDir)
  }
  // 输出包必须 validate 0 error
  const v = validatePackageDir(outDir)
  if (v.errors.length > 0) {
    fail(
      `变异后 validate 非 0 error（errors=${v.errors.length}）: `
      + v.errors.slice(0, 5).map((e) => `${e.code}@${e.where}: ${e.message}`).join(' | '),
    )
  }
  // 重新派生 + 过门禁
  const manifest = derivePackage(outDir)
  const gate = verifyDerived(outDir)
  if (!gate.ok) fail(`变异后 derive 门禁未过: ${gate.code} ${gate.reason}`)
  const meta = readPackageMeta(outDir)
  const manifestDigest = sha256Text(readFileSync(join(outDir, 'derived/manifest.yaml'), 'utf8'))
  // 来源侧车（根级 JSON 不在 listSourceFiles 源清单内，不影响派生门禁）
  const provenance = {
    schemaVersion: 1,
    kind: 'noise-mutate-provenance',
    gold: goldAnchor,
    seed,
    axes,
    noise: {
      package: `${meta.name}@${meta.version}`,
      manifestDigest,
      sourceDigest: manifest.sourceDigest,
    },
    mutations: summary,
  }
  writeFileSync(join(outDir, 'noise-provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`, 'utf8')
  // 写侧车后再验一次门禁（确认侧车不破坏派生校验）
  const gateAfter = verifyDerived(outDir)
  if (!gateAfter.ok) fail(`写 provenance 侧车后 derive 门禁未过: ${gateAfter.code} ${gateAfter.reason}`)
  const out = {
    ok: true,
    src: srcDir,
    out: outDir,
    seed,
    axes,
    package: `${meta.name}@${meta.version}`,
    gold: goldAnchor,
    provenance: 'noise-provenance.json',
    mutations: summary,
    validate: { errors: 0, warnings: v.warnings.length },
    derive: { sourceDigest: manifest.sourceDigest, manifestDigest, sources: manifest.sources.length },
    gate: { ok: gate.ok },
  }
  console.log(JSON.stringify(out, null, 2))
}

try {
  main()
} catch (e) {
  // 失败清理：只清本次创建的 outDir（含 --force 重建的目录；不触碰 srcDir；未取得所有权时绝不 rm）
  if (outDirOwned && activeOutDir !== null) {
    try {
      rmSync(activeOutDir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  console.error(`noise-mutate: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(e instanceof CliError ? e.code : 2)
}
