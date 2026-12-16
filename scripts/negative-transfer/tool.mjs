#!/usr/bin/env node
/**
 * negative-transfer 编排辅助（被 scripts/negative-transfer.ps1 调用；也可单独用）：
 *
 *   node scripts/negative-transfer/tool.mjs anchor <versionDir>
 *       输出包身份锚点 JSON：{ package: name@version, name, version,
 *         manifestDigest: sha256(derived/manifest.yaml 原文), sourceDigest: manifest.sourceDigest,
 *         verified: verifyDerived(versionDir).ok }
 *       门禁未过（缺 manifest / 漂移）→ 退出码 2（fail-loud）。
 *
 *   node scripts/negative-transfer/tool.mjs observed --run <runOut.json> --out <observed.json>
 *         [--filter-candidate <candidateId>] [--include-risk-score] [--dataset <dataset.json>]
 *       从 CLI run --out 的 ScenarioRunResult 构造 runs judge --observed 文件：
 *         records = 候选投影（candidateId/objectRef/riskLevel/hitRuleIds；--include-risk-score 时
 *                   显式带全精度 riskScore）→ [--filter-candidate] 预过滤（not_exists 题）；
 *         --dataset 时附 dataset 字段（judge requiredDataGaps 数据面）。
 *       JSON 数值全精度直通（不经 PowerShell double 往返）。
 *
 * 约定：成功 stdout 纯 JSON，失败 stderr + 退出码 2。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readManifest, readPackageMeta, sha256Text, verifyDerived } from '../../core/dist/index.js'

function fail(message, code = 2) {
  console.error(`negative-transfer tool: ${message}`)
  process.exit(code)
}

function cmdAnchor(argv) {
  const dir = resolve(argv[0] ?? '')
  if (!argv[0] || !existsSync(join(dir, 'package.yaml'))) fail(`anchor 需要包版本目录（缺 package.yaml）: ${dir}`)
  let meta
  try {
    meta = readPackageMeta(dir)
  } catch (e) {
    fail(`package.yaml 不可读: ${e instanceof Error ? e.message : String(e)}`)
  }
  const manifest = readManifest(dir)
  if (manifest === null) fail(`缺 derived/manifest.yaml（未派生）: ${dir}`)
  const gate = verifyDerived(dir)
  if (!gate.ok) fail(`派生门禁未过（${gate.code} ${gate.reason}）: ${dir}`)
  const manifestText = readFileSync(join(dir, 'derived/manifest.yaml'), 'utf8')
  console.log(
    JSON.stringify(
      {
        package: `${meta.name}@${meta.version}`,
        name: meta.name,
        version: meta.version,
        manifestDigest: sha256Text(manifestText),
        sourceDigest: manifest.sourceDigest,
        verified: true,
      },
      null,
      2,
    ),
  )
}

function parseFlags(argv) {
  const out = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    const key = a.slice(2)
    if (['include-risk-score'].includes(key)) {
      out[key] = true
      continue
    }
    const v = argv[++i]
    if (v === undefined || v.startsWith('--')) fail(`--${key} 需要值`)
    out[key] = v
  }
  return { out, positional }
}

function cmdObserved(argv) {
  const { out: flags } = parseFlags(argv)
  if (flags.run === undefined) fail('observed 需要 --run <runOut.json>')
  if (flags.out === undefined) fail('observed 需要 --out <observed.json>')
  const runOut = JSON.parse(readFileSync(resolve(flags.run), 'utf8'))
  if (!Array.isArray(runOut.candidates)) fail(`run 输出缺 candidates 数组: ${flags.run}`)
  let records = runOut.candidates.map((c) => {
    const rec = { candidateId: c.candidateId, objectRef: c.objectRef }
    if (flags['include-risk-score'] === true) rec.riskScore = c.riskScore
    if (c.riskLevel !== undefined) rec.riskLevel = c.riskLevel
    rec.hitRuleIds = Array.isArray(c.hitRuleIds) ? [...c.hitRuleIds] : []
    return rec
  })
  if (flags['filter-candidate'] !== undefined) {
    const want = flags['filter-candidate']
    records = records.filter((r) => r.candidateId === want)
  }
  const observed = { records }
  if (flags.dataset !== undefined) {
    const dsFile = resolve(flags.dataset)
    if (!existsSync(dsFile)) fail(`--dataset 不存在: ${dsFile}`)
    observed.dataset = JSON.parse(readFileSync(dsFile, 'utf8'))
  }
  writeFileSync(resolve(flags.out), `${JSON.stringify(observed, null, 2)}\n`, 'utf8')
  console.log(
    JSON.stringify(
      {
        ok: true,
        out: resolve(flags.out),
        records: records.length,
        candidateIds: records.map((r) => r.candidateId),
        includeRiskScore: flags['include-risk-score'] === true,
        dataset: flags.dataset !== undefined,
      },
      null,
      2,
    ),
  )
}

const [sub, ...rest] = process.argv.slice(2)
if (sub === 'anchor') cmdAnchor(rest)
else if (sub === 'observed') cmdObserved(rest)
else fail('用法: tool.mjs anchor <versionDir> | observed --run <f> --out <f> [...]')
