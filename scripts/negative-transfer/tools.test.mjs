/**
 * negative-transfer 工具链定向单测（不进核心三套件计数；跑法：
 *   node --test scripts/negative-transfer/tools.test.mjs
 * ）：
 * - noise-mutate.mjs：W/T/E 三轴确定性（同 seed 同 sourceDigest）+ 非空变异 + validate 0 error/derive 门禁；
 *   来源侧车 noise-provenance.json；W 全等权重 → fail-loud 且失败后 outDir 不残留；
 *   --force 前置路径安全（同目录/互为祖先/子目录/当前工作目录拒绝）；只写副本不改输入目录。
 * - convert-wst-snapshot.mjs：快照适配（必填 attrs 补齐 / 特征由 bins 推导 / 同桶去重丢 CAND-BIN-04 /
 *   probe 标 CAND-BIN-02）；未知 `--` 参数 fail-loud 退出 2。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadYaml, dumpYaml } from '../../core/dist/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')
const noiseScript = join(repo, 'scripts', 'noise-mutate.mjs')
const toolScript = join(here, 'tool.mjs')
const convertScript = join(here, 'convert-wst-snapshot.mjs')
const ebcSrc = join(repo, 'packages', 'ebike-charging', '1.1.0')

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', ...opts })
}

test('noise-mutate：W/T/E 确定性（同 seed 同 sourceDigest）、非空变异、validate 0 error + derive 过门禁、不改输入', () => {
  const work = mkdtempSync(join(tmpdir(), 'nt-noise-'))
  try {
    const src = join(work, 'src')
    cpSync(ebcSrc, src, { recursive: true })
    const srcBefore = readFileSync(join(src, 'o2-behavior-rules/rules/score-rules.yaml'), 'utf8')

    for (const axis of ['W', 'T', 'E']) {
      const outA = join(work, `a-${axis}`)
      const outB = join(work, `b-${axis}`)
      const r1 = runNode([noiseScript, src, outA, '--axes', axis, '--seed', '42'])
      assert.equal(r1.status, 0, `noise-mutate ${axis} 失败: ${r1.stderr}`)
      const s1 = JSON.parse(r1.stdout)
      assert.equal(s1.ok, true)
      assert.equal(s1.validate.errors, 0, `${axis} validate 须 0 error`)
      assert.equal(s1.gate.ok, true, `${axis} derive 门禁须过`)
      assert.equal(s1.package, 'ebike-charging@1.1.0')
      assert.ok(s1.mutations[axis].changed > 0, `${axis} 须非空变异`)
      assert.ok(s1.mutations[axis].details.length === s1.mutations[axis].changed || axis === 'W', `${axis} 明细计数对齐`)
      if (axis === 'W') {
        // 权重和保持 1（多重集洗牌）；skill 模板同步
        const rules = loadYaml(readFileSync(join(outA, 'o2-behavior-rules/rules/score-rules.yaml'), 'utf8')).rules
        const sum = rules.reduce((n, r) => n + r.weight, 0)
        assert.ok(Math.abs(sum - 1) < 1e-9, `W 权重和须=1，实得 ${sum}`)
        assert.ok(Array.isArray(s1.mutations.W.skillSync) && s1.mutations.W.skillSync.length > 0)
        const tpl = loadYaml(
          readFileSync(join(outA, 'o2-behavior-rules/skill-templates/SKL-EBC-CHARGE-NARRATIVE.yaml'), 'utf8'),
        ).template
        for (const r of rules) assert.equal(tpl.weights[r.id], r.weight, `skill 模板权重须与规则同步: ${r.id}`)
      }
      if (axis === 'T') {
        const rules = loadYaml(readFileSync(join(outA, 'o2-behavior-rules/rules/score-rules.yaml'), 'utf8')).rules
        for (const d of s1.mutations.T.details) {
          const r = rules.find((x) => x.id === d.ruleId)
          assert.equal(r.threshold, Math.round((1 - d.from) * 1e6) / 1e6)
        }
      }
      if (axis === 'E') {
        const ex = loadYaml(readFileSync(join(outA, 'o2-behavior-rules/rules/exclusion-rules.yaml'), 'utf8'))
        assert.deepEqual(ex.rules, [])
        const sc = loadYaml(readFileSync(join(outA, 'o3-scenarios/SCN-EBC-CHARGE-RISK.yaml'), 'utf8')).scenario
        assert.deepEqual(sc.exclusionRefs, [])
      }
      // 同 seed 同结果可复算：源指纹一致（derived manifest 的 generatedAt 除外）
      const r2 = runNode([noiseScript, src, outB, '--axes', axis, '--seed', '42'])
      assert.equal(r2.status, 0, r2.stderr)
      const s2 = JSON.parse(r2.stdout)
      assert.equal(s2.derive.sourceDigest, s1.derive.sourceDigest, `${axis} 同 seed 须同 sourceDigest`)
      assert.deepEqual(s2.mutations[axis], s1.mutations[axis])

      // 来源侧车 noise-provenance.json：gold 锚点 + seed + axes + noise 指纹；写侧车后派生门禁仍过
      const provPath = join(outA, 'noise-provenance.json')
      assert.equal(existsSync(provPath), true, `${axis} 须写来源侧车`)
      const prov = JSON.parse(readFileSync(provPath, 'utf8'))
      assert.equal(prov.kind, 'noise-mutate-provenance')
      assert.equal(prov.gold.package, 'ebike-charging@1.1.0')
      assert.equal(prov.gold.name, 'ebike-charging')
      assert.equal(prov.gold.version, '1.1.0')
      assert.match(prov.gold.manifestDigest, /^[0-9a-f]{64}$/)
      assert.match(prov.gold.sourceDigest, /^[0-9a-f]{64}$/)
      assert.equal(prov.seed, 42)
      assert.deepEqual(prov.axes, [axis])
      assert.equal(prov.noise.package, 'ebike-charging@1.1.0')
      assert.equal(prov.noise.sourceDigest, s1.derive.sourceDigest)
      assert.deepEqual(prov.mutations, s1.mutations)
      const ra = runNode([toolScript, 'anchor', outA])
      assert.equal(ra.status, 0, '侧车不得破坏派生门禁: ' + ra.stderr)
      const anchorOut = JSON.parse(ra.stdout)
      assert.equal(anchorOut.verified, true)
      assert.equal(anchorOut.sourceDigest, s1.derive.sourceDigest)

      for (const rel of [
        'o2-behavior-rules/rules/score-rules.yaml',
        'o2-behavior-rules/rules/exclusion-rules.yaml',
        'o2-behavior-rules/skill-templates/SKL-EBC-CHARGE-NARRATIVE.yaml',
        'o3-scenarios/SCN-EBC-CHARGE-RISK.yaml',
      ]) {
        assert.equal(
          readFileSync(join(outA, rel), 'utf8'),
          readFileSync(join(outB, rel), 'utf8'),
          `${axis} 同 seed 变异源文件须逐字节一致: ${rel}`,
        )
      }
    }
    // 输入目录未被修改（只写副本）
    assert.equal(readFileSync(join(src, 'o2-behavior-rules/rules/score-rules.yaml'), 'utf8'), srcBefore)
    // 已存在 outDir 未加 --force → fail-loud
    const rForce = runNode([noiseScript, src, join(work, 'a-W'), '--axes', 'W'])
    assert.notEqual(rForce.status, 0)
    assert.match(rForce.stderr, /--force/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('noise-mutate：W 全等权重无变异 → fail-loud（退出码 2），失败后 outDir 清理无残留', () => {
  const work = mkdtempSync(join(tmpdir(), 'nt-noise-eq-'))
  try {
    const src = join(work, 'src')
    cpSync(ebcSrc, src, { recursive: true })
    const p = join(src, 'o2-behavior-rules/rules/score-rules.yaml')
    const doc = loadYaml(readFileSync(p, 'utf8'))
    for (const r of doc.rules) r.weight = 0.4
    writeFileSync(p, dumpYaml(doc), 'utf8')
    const out = join(work, 'out')
    const r = runNode([noiseScript, src, out, '--axes', 'W', '--seed', '42'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /W 轴无可变异项/)
    assert.equal(existsSync(out), false, '失败后本次创建的 outDir 不得残留')
    // 再次运行应仍报 W 无可变异项，而非「输出目录已存在」
    const r2 = runNode([noiseScript, src, out, '--axes', 'W', '--seed', '42'])
    assert.equal(r2.status, 2)
    assert.match(r2.stderr, /W 轴无可变异项/)
    assert.doesNotMatch(r2.stderr, /输出目录已存在/)
    assert.equal(existsSync(out), false, '再次失败后仍不得残留')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('noise-mutate：--force 前置路径安全（同目录/互为祖先/子目录/危险 cwd 拒绝；既有空 outDir 需 --force）', () => {
  const work = mkdtempSync(join(tmpdir(), 'nt-noise-safe-'))
  try {
    const src = join(work, 'gold')
    cpSync(ebcSrc, src, { recursive: true })
    const marker = join(src, 'package.yaml')

    // 1) srcDir === outDir（即使 --force 也须在 rmSync 前拒绝，源目录完好）
    let r = runNode([noiseScript, src, src, '--axes', 'W', '--force'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /不得相同或互为祖先\/子目录/)
    assert.equal(existsSync(marker), true, 'srcDir 不得被 --force 删除')

    // 2) srcDir 位于 outDir 内（outDir 是祖先：work 含 src）
    r = runNode([noiseScript, src, work, '--axes', 'W', '--force'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /不得相同或互为祖先\/子目录/)
    assert.equal(existsSync(marker), true, '祖先 outDir 不得被 --force 清空')

    // 3) outDir 位于 srcDir 内（子目录）
    const inside = join(src, 'out')
    r = runNode([noiseScript, src, inside, '--axes', 'W', '--force'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /不得相同或互为祖先\/子目录/)
    assert.equal(existsSync(marker), true)
    assert.equal(existsSync(inside), false)

    // 4) 危险路径：outDir === 当前工作目录（用临时 cwd 验证，不碰仓库）
    const cwdDir = join(work, 'cwd-dir')
    mkdirSync(cwdDir)
    const cwdMarker = join(cwdDir, 'keep.txt')
    writeFileSync(cwdMarker, 'keep', 'utf8')
    const src2 = join(work, 'gold2')
    cpSync(ebcSrc, src2, { recursive: true })
    r = runNode([noiseScript, src2, cwdDir, '--axes', 'W', '--force'], { cwd: cwdDir })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /危险路径/)
    assert.equal(existsSync(cwdMarker), true, '危险路径不得被 --force 清空')

    // 5) 已有空 outDir：不带 --force → 拒绝且不删除既有目录；带 --force → 成功
    const emptyOut = join(work, 'empty-out')
    mkdirSync(emptyOut)
    r = runNode([noiseScript, src, emptyOut, '--axes', 'W', '--seed', '42'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /输出目录已存在/)
    assert.equal(existsSync(emptyOut), true, '未取得所有权前不得删除既有 outDir')
    r = runNode([noiseScript, src, emptyOut, '--axes', 'W', '--seed', '42', '--force'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(existsSync(join(emptyOut, 'noise-provenance.json')), true)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('noise-mutate：junction 别名不可绕过路径守卫（link -> real；link/outdir 实为 src/outdir → exit 2，marker 保留）', () => {
  if (process.platform !== 'win32') return
  const work = mkdtempSync(join(tmpdir(), 'nt-noise-junc-'))
  try {
    const real = join(work, 'real')
    cpSync(ebcSrc, real, { recursive: true })
    const realOut = join(real, 'outdir')
    mkdirSync(realOut)
    const marker = join(realOut, 'marker.txt')
    writeFileSync(marker, 'keep', 'utf8')
    const link = join(work, 'link')
    symlinkSync(real, link, 'junction')

    // 复现审查员场景：词法 outDir=work/link/outdir 与 src 无关；realpath 后 = src/outdir → 必须在 rmSync 前拒绝
    const r = runNode([noiseScript, real, join(link, 'outdir'), '--axes', 'W', '--seed', '42', '--force'])
    assert.equal(r.status, 2, 'junction 别名不得绕过 src/outdir 守卫: ' + r.stderr)
    assert.match(r.stderr, /不得相同或互为祖先\/子目录/)
    assert.equal(existsSync(marker), true, 'real/outdir/marker.txt 不得被删')
    assert.equal(readFileSync(marker, 'utf8'), 'keep')
    assert.deepEqual(readdirSync(realOut), ['marker.txt'], 'real/outdir 不得有变异写入')

    // outDir 尚不存在：对最近存在祖先 link 做 realpath 再拼回剩余段 → real/newout 位于 srcDir 内 → 同样拒绝
    const rNew = runNode([noiseScript, real, join(link, 'newout'), '--axes', 'W', '--seed', '42', '--force'])
    assert.equal(rNew.status, 2, '不存在的 junction 别名 outDir 也不得绕过: ' + rNew.stderr)
    assert.match(rNew.stderr, /不得相同或互为祖先\/子目录/)
    assert.equal(existsSync(join(real, 'newout')), false, '不得在 real 下创建 newout')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('noise-mutate：junction 别名指向危险根（linkcwd -> 临时 cwd）→ 拒绝且不删除', () => {
  if (process.platform !== 'win32') return
  const work = mkdtempSync(join(tmpdir(), 'nt-noise-junc-cwd-'))
  try {
    const src = join(work, 'gold')
    cpSync(ebcSrc, src, { recursive: true })
    const cwdDir = join(work, 'cwd-dir')
    mkdirSync(cwdDir)
    const marker = join(cwdDir, 'keep.txt')
    writeFileSync(marker, 'keep', 'utf8')
    const linkcwd = join(work, 'linkcwd')
    symlinkSync(cwdDir, linkcwd, 'junction')
    // 子进程 cwd = cwdDir（危险根「当前工作目录」= cwdDir）；outDir=linkcwd 词法无关但 realpath == cwd
    const r = runNode([noiseScript, src, linkcwd, '--axes', 'W', '--seed', '42', '--force'], { cwd: cwdDir })
    assert.equal(r.status, 2, 'junction 别名指向 cwd 危险根须拒绝: ' + r.stderr)
    assert.match(r.stderr, /危险路径/)
    assert.equal(existsSync(marker), true, 'cwd 危险根内容不得被删')
    assert.equal(readFileSync(marker, 'utf8'), 'keep')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('convert-wst-snapshot：适配口径（必填 attrs/特征/去重）与 Q11 probe 标', () => {
  const work = mkdtempSync(join(tmpdir(), 'nt-wst-'))
  try {
    const outBase = join(work, 'base.json')
    const r1 = runNode([
      convertScript,
      '--in', join(repo, 'examples', 'campus-waste-api-snapshot.json'),
      '--out', outBase,
    ])
    assert.equal(r1.status, 0, r1.stderr)
    const s1 = JSON.parse(r1.stdout)
    assert.deepEqual(s1.dedupedCandidates, ['CAND-BIN-04'])
    assert.equal(s1.probeClearedCandidate, null)
    const ds = JSON.parse(readFileSync(outBase, 'utf8'))
    assert.deepEqual(Object.keys(ds), ['objects', 'relations', 'behaviors', 'candidates'])
    const bins = ds.objects.filter((o) => o.type === 'OBJ-WST-BIN')
    assert.equal(bins.length, 3)
    for (const b of bins) {
      assert.equal(typeof b.attrs.binId, 'string')
      assert.equal(typeof b.attrs.binNo, 'string')
    }
    const route = ds.objects.find((o) => o.type === 'OBJ-WST-ROUTE')
    assert.equal(route.attrs.routeId, 'ROUTE-1')
    assert.equal(route.attrs.routeNo, 'R01')
    assert.deepEqual(
      ds.candidates.map((c) => c.candidateId),
      ['CAND-BIN-01', 'CAND-BIN-02', 'CAND-BIN-03'],
      '同桶去重保留首条（CAND-BIN-04 被去重丢弃）',
    )
    const c3 = ds.candidates.find((c) => c.candidateId === 'CAND-BIN-03')
    assert.deepEqual(c3.features, { fillRatio: 0.8, mixCount: 2, hazardFlag: 1 })
    for (const c of ds.candidates) assert.equal(typeof c.tags, 'object')

    const outProbe = join(work, 'probe.json')
    const r2 = runNode([convertScript, '--in', join(repo, 'examples', 'campus-waste-api-snapshot.json'), '--out', outProbe, '--probe-cleared-candidate', 'CAND-BIN-02'])
    assert.equal(r2.status, 0, r2.stderr)
    const s2 = JSON.parse(r2.stdout)
    assert.equal(s2.probeClearedCandidate, 'CAND-BIN-02')
    const ds2 = JSON.parse(readFileSync(outProbe, 'utf8'))
    assert.deepEqual(ds2.candidates.find((c) => c.candidateId === 'CAND-BIN-02').tags, ['cleared-whitelist'])

    const rBad = runNode([convertScript, '--in', join(repo, 'examples', 'campus-waste-api-snapshot.json'), '--out', join(work, 'bad.json'), '--probe-cleared-candidate', 'CAND-BIN-04'])
    assert.equal(rBad.status, 2, '被去重候选不可作为 probe（fail-loud）')

    // 未知 -- 参数 fail-loud（不再静默跳过）；缺值同样退出 2
    const rUnk = runNode([convertScript, '--in', join(repo, 'examples', 'campus-waste-api-snapshot.json'), '--out', join(work, 'unk.json'), '--bogus', 'x'])
    assert.equal(rUnk.status, 2)
    assert.match(rUnk.stderr, /unknown flag: --bogus/)
    assert.equal(existsSync(join(work, 'unk.json')), false)
    const rNoVal = runNode([convertScript, '--in'])
    assert.equal(rNoVal.status, 2)
    assert.match(rNoVal.stderr, /--in 需要值/)
    const rNoArgs = runNode([convertScript])
    assert.equal(rNoArgs.status, 2)
    assert.match(rNoArgs.stderr, /usage:/)
    const rMissingVal = runNode([convertScript, '--in', '--out', join(work, 'mv.json')])
    assert.equal(rMissingVal.status, 2)
    assert.match(rMissingVal.stderr, /--in 需要值/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
