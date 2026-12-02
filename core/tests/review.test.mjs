/** 审计包导入/复核投影（raas 信号②复核面）：纯读包、对账 fail-closed、验签带外三条件。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildRunRecord,
  saveRunRecord,
  loadRunRecord,
  exportAuditPackage,
  signAuditPackage,
  generateTrustKeyPair,
  importAuditPackageFiles,
  buildAuditReviewView,
  readAuditImportBinding,
  writeAuditImportBinding,
} from '../dist/index.js'
import { mkWorkspace, rmWorkspace } from './helpers.mjs'

function fakeResult(overrides = {}) {
  return {
    scenarioId: 'SCN-TST-1',
    runId: 'run-abc12345',
    startedAt: '2026-11-30T00:00:00.000Z',
    candidates: [
      {
        candidateId: 'CAND-001',
        objectRef: 'OBJ-TST-A:1',
        riskScore: 0.5,
        hitRuleIds: ['RULE-TST-S1'],
        evidenceChains: [{ ruleId: 'RULE-TST-S1', score: 0.5, evidence: '特征 f1 = 1' }],
        narrative: ['摘要：0.5'],
        pendingChecks: [],
        pendingVerification: false,
      },
    ],
    excluded: [],
    humanReviewRequired: true,
    reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
    ruleHitLog: [{ ruleId: 'RULE-TST-S1', candidateId: 'CAND-001', score: 0.5, ts: 't' }],
    audit: {
      checks: [
        { check: 'O1_CLOSED', closed: true, detail: '引用的对象/关系真实存在' },
        { check: 'O2_CLOSED', closed: true, detail: '行为实例与规则命中可回指' },
        { check: 'O3_CLOSED', closed: true, detail: '输出契约必含项齐全' },
        // 附加项未闭合是诚实数据态（真实运行常态）——不得拖累可复核判定
        { check: 'DATA_TRUST', closed: false, detail: '内联数据未经可信取数核验' },
      ],
      forbiddenPhraseHits: [],
      passed: true,
    },
    ...overrides,
  }
}

function fakeDataset() {
  return {
    objects: [{ id: 'OBJ-TST-A:1', type: 'OBJ-TST-A', attrs: {} }],
    relations: [],
    candidates: [{ candidateId: 'CAND-001', objectRef: 'OBJ-TST-A:1', features: { f1: 1 }, tags: [] }],
    provenance: 'file',
  }
}

function mkExported(opts = {}) {
  const ws = mkWorkspace()
  const rec = buildRunRecord({
    package: { name: 'test-pkg', version: '1.0.0' },
    dataset: fakeDataset(),
    result: opts.result ?? fakeResult(),
    redlines: [],
    savedAt: '2026-11-30T01:00:00.000Z',
  })
  saveRunRecord(ws.root, rec)
  exportAuditPackage(ws.root, 'run-abc12345', {
    chain: {
      decisions: [{
        decisionId: 'dec-1',
        runId: 'run-abc12345',
        decision: 'approved',
        reviewer: 'host:alice',
        ruleFingerprint: 'x'.repeat(64),
        snapshotDigest: 'y'.repeat(64),
      }],
      proposals: [],
      actions: [],
    },
  })
  let keys
  if (opts.sign === true) {
    keys = generateTrustKeyPair({ keyId: 'key-test01' })
    signAuditPackage(join(ws.root, 'runs', 'exports'), 'run-abc12345', {
      privateKeyPem: keys.privateKeyPem,
      keyId: keys.keyId,
    })
  }
  return { ws, keys }
}

function exportFiles(ws) {
  const dir = join(ws.root, 'runs', 'exports')
  return readdirSync(dir).map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }))
}

test('导入→复核（P1a 可复核口径）：纯落盘纯读包、对账全绿、验签显式未执行', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  try {
    const r = importAuditPackageFiles(imp.root, exportFiles(ws))
    assert.equal(r.runId, 'run-abc12345')
    assert.equal(r.locator, 'runs/imports/run-abc12345')
    const view = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(view.reviewOk, true, JSON.stringify(view.checks))
    // audit-closure 只锚三层闭合 + 禁语零命中：fixture 带未闭合 DATA_TRUST 附加项仍可复核
    assert.ok(view.run.result.audit.checks.some((c) => c.closed === false))
    assert.ok(view.checks.some((c) => c.name === 'audit-closure' && c.ok))
    // 条件③：未传信任根 → 验签显式未执行，不冒充通过
    assert.equal(view.signatureOk, null)
    assert.equal(view.signed, false)
    assert.ok(view.notes.some((n) => n.includes('未签包')))
    assert.ok(view.files.every((f) => f.ok))
    assert.ok(view.files.some((f) => f.role === 'manifest'))
    assert.equal(view.run.runId, 'run-abc12345')
    assert.equal(view.report.candidates.length, 1)
    assert.equal(view.chain.decisions[0].reviewer, 'host:alice')
    assert.equal(view.manifest.humanReviewRequired, true)
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('复审整改：run 内形不裸抛、manifest null 包错、验签形守卫、换入无残骸', () => {
  const { ws, keys } = mkExported({ sign: true })
  const imp = mkWorkspace()
  try {
    const files = exportFiles(ws)
    // ⑤ 控制符（运行时构造，源文件保 ASCII）拒；② manifest 字面量 null 包错
    const ctrlName = 'run-abc12345-a' + String.fromCharCode(1) + '.json'
    assert.throws(
      () => importAuditPackageFiles(imp.root, [...files, { name: ctrlName, content: '{}' }]),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => importAuditPackageFiles(imp.root, files.map((f) =>
        f.name === 'run-abc12345-manifest.json' ? { name: f.name, content: 'null' } : f)),
      (e) => e.code === 'PACKAGE_MALFORMED',
    )
    // ④ 重导入换入无 .tmp-/.old- 残骸（含 .meta 命名空间）
    importAuditPackageFiles(imp.root, files)
    importAuditPackageFiles(imp.root, files)
    const importsRoot = join(imp.root, 'runs', 'imports')
    const leftovers = [
      ...readdirSync(importsRoot).filter((n) => n.startsWith('.tmp-') || n.startsWith('.old-')),
      ...(existsSync(join(importsRoot, '.meta'))
        ? readdirSync(join(importsRoot, '.meta')).filter((n) => n.startsWith('.tmp-') || n.startsWith('.old-'))
        : []),
    ]
    assert.deepEqual(leftovers, [])
    // ① run 内形坏：重算不裸抛，按「不可复算」口径落检查行
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345.json') return f
      const rec = JSON.parse(f.content)
      rec.result.ruleHitLog = 'garbage'
      rec.result.candidates = [null]
      return { name: f.name, content: JSON.stringify(rec) }
    }))
    const v1 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v1.reviewOk, false)
    assert.ok(v1.checks.some((c) => c.name === 'rule-fingerprint-recompute' && !c.ok))
    assert.ok(v1.notes.some((n) => n.includes('内形') || n.includes('坏形')))
    // ③ 验签路径形守卫：files:[null] / manifest.signature 非对象不裸抛
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345-manifest.json') return f
      const m = JSON.parse(f.content)
      m.files = [null]
      return { name: f.name, content: JSON.stringify(m) }
    }))
    const v2 = buildAuditReviewView(imp.root, 'run-abc12345', { trustRoot: keys.trustRoot })
    assert.equal(v2.signatureOk, false)
    assert.ok(v2.signatureChecks.some((c) => c.name === 'manifest-shape' && !c.ok))
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345-manifest.json') return f
      const m = JSON.parse(f.content)
      m.signature = 5
      return { name: f.name, content: JSON.stringify(m) }
    }))
    const v3 = buildAuditReviewView(imp.root, 'run-abc12345', { trustRoot: keys.trustRoot })
    assert.equal(v3.signatureOk, false)
    assert.ok(v3.signatureChecks.some((c) => c.name === 'signature-present' && !c.ok))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('三审整改：内形元素守卫命中、验签残余不裸抛、保留前缀/重复名拒、子目录游离、.meta 无撞名', () => {
  const { ws, keys } = mkExported({ sign: true })
  const imp = mkWorkspace()
  try {
    const files = exportFiles(ws)
    // runId 保留前缀/尾点/重复名拒（.tmp-/.old-/.meta 为换入命名空间，不得撞名）
    assert.throws(
      () => importAuditPackageFiles(imp.root, [{ name: '.tmp-foo.json', content: '{}' }]),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => importAuditPackageFiles(imp.root, [{ name: 'run-abc12345-a.', content: '{}' }]),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => importAuditPackageFiles(imp.root, [
        { name: 'run-abc12345.json', content: '{}' },
        { name: 'run-abc12345.json', content: '{"x":1}' },
      ]),
      (e) => e.code === 'INVALID_ARGS',
    )
    // 内形元素坏（过 isRunRecord 浅形）：须命中 runInnerShapeOk 分支（note 含「内形坏」）不裸抛
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345.json') return f
      const rec = JSON.parse(f.content)
      rec.result.ruleHitLog = [null]
      rec.result.audit.checks = [null]
      return { name: f.name, content: JSON.stringify(rec) }
    }))
    const v1 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v1.reviewOk, false)
    assert.ok(v1.notes.some((n) => n.includes('内形坏')), '须命中 runInnerShapeOk 分支（非 run=null 路径）')
    assert.ok(v1.checks.some((c) => c.name === 'audit-closure' && !c.ok))
    // 验签残余不裸抛：manifest='null' 落盘 → 形守卫检查行
    importAuditPackageFiles(imp.root, files)
    writeFileSync(join(imp.root, 'runs', 'imports', 'run-abc12345', 'run-abc12345-manifest.json'), 'null', 'utf8')
    const v2 = buildAuditReviewView(imp.root, 'run-abc12345', { trustRoot: keys.trustRoot })
    assert.equal(v2.signatureOk, false)
    assert.ok(v2.signatureChecks.some((c) => c.name === 'manifest-shape' && !c.ok))
    // 验签残余不裸抛：decisions 元素坏形 + ruleHitLog 坏内形（均带 trustRoot 走 verifyAuditPackage）
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name === 'run-abc12345-chain.json') {
        return {
          name: f.name,
          content: JSON.stringify({ runId: 'run-abc12345', decisions: [null], proposals: [], actions: [] }),
        }
      }
      if (f.name === 'run-abc12345.json') {
        const rec = JSON.parse(f.content)
        rec.result.ruleHitLog = 'garbage'
        return { name: f.name, content: JSON.stringify(rec) }
      }
      return f
    }))
    const v3 = buildAuditReviewView(imp.root, 'run-abc12345', { trustRoot: keys.trustRoot })
    assert.equal(v3.signatureOk, false)
    assert.ok(v3.signatureChecks.some((c) => c.name === 'human-decision-covered' && !c.ok))
    assert.ok(v3.signatureChecks.some((c) => c.name === 'rule-fingerprint-recompute' && !c.ok))
    // 子目录游离件不得逃过 no-unlisted-members
    importAuditPackageFiles(imp.root, files)
    mkdirSync(join(imp.root, 'runs', 'imports', 'run-abc12345', 'run-abc12345-sub'))
    const v4 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v4.reviewOk, false)
    assert.ok(v4.checks.some((c) => c.name === 'no-unlisted-members' && !c.ok))
    assert.ok(v4.files.some((f) => f.role === 'unlisted' && f.name === 'run-abc12345-sub'))
    // sidecar 落 .meta 命名空间（与包目录/成员名永不撞名），.meta 无换入残骸
    writeAuditImportBinding(imp.root, 'run-abc12345', 'bind-x')
    const metaDir = join(imp.root, 'runs', 'imports', '.meta')
    assert.ok(existsSync(join(metaDir, 'run-abc12345.binding.json')))
    assert.deepEqual(readdirSync(metaDir).filter((n) => n.startsWith('.tmp-') || n.startsWith('.old-')), [])
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('四审残余收口：大小写同族判重、设备名拒、读侧拒点开头 runId、不可复算归因反例', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  try {
    const files = exportFiles(ws)
    // 大小写同族重复名拒（Win32 归一后同文件，后写覆盖虚列回执同族）
    assert.throws(
      () => importAuditPackageFiles(imp.root, [...files, { name: 'run-abc12345-REPORT.json', content: '{}' }]),
      (e) => e.code === 'INVALID_ARGS',
    )
    // 保留设备名（含 CONIN$/CLOCK$）拒
    for (const dev of ['conin$.json', 'clock$.json', 'CON.json']) {
      assert.throws(
        () => importAuditPackageFiles(imp.root, [{ name: dev, content: '{}' }]),
        (e) => e.code === 'INVALID_ARGS',
        dev,
      )
    }
    // 读侧拒点开头 runId（.meta 不可被当包目录枚举）
    assert.throws(() => buildAuditReviewView(imp.root, '.meta'), (e) => e.code === 'INVALID_ARGS')
    // forbiddenPhraseHits 元素形守卫专属反例（四审补缺）
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345.json') return f
      const rec = JSON.parse(f.content)
      rec.result.audit.forbiddenPhraseHits = [null]
      return { name: f.name, content: JSON.stringify(rec) }
    }))
    const vF = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(vF.notes.some((n) => n.includes('内形坏')))
    // 「不可复算」归因反例：内形过守卫但 buildRunReport 抛错（pendingChecks.missing 非数组）
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345.json') return f
      const rec = JSON.parse(f.content)
      rec.result.candidates[0].pendingChecks = [{ note: 'x', missing: 5 }]
      return { name: f.name, content: JSON.stringify(rec) }
    }))
    const v = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(v.notes.some((n) => n.includes('不可复算')), '重投影抛错归因「不可复算」')
    assert.ok(!v.notes.some((n) => n.startsWith('报表不同源')), '不得误归因「报表不同源」')
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('独立性①：纯读包不回填——工作区有同名 run，包内缺失仍显示缺失', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  try {
    // 平台工作区里存一份同 runId 的 run（模拟“平台有数据”）
    saveRunRecord(imp.root, loadRunRecord(ws.root, 'run-abc12345'))
    const files = exportFiles(ws).filter((f) => f.name !== 'run-abc12345.json')
    importAuditPackageFiles(imp.root, files)
    const view = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(view.run, null, '不得从工作区回填 run')
    assert.ok(view.notes.some((n) => n.includes('run-abc12345.json')))
    const row = view.files.find((f) => f.name === 'run-abc12345.json')
    assert.equal(row.present, false)
    assert.equal(row.ok, false)
    assert.equal(view.reviewOk, false)
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('对账 fail-closed：改成员/改报表/改 ruleHitLog/游离成员逐行归因', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  try {
    const r = importAuditPackageFiles(imp.root, exportFiles(ws))
    const dir = join(imp.root, 'runs', 'imports', r.runId)
    // 改成员字节（尾空格，JSON 仍可解析）+ 游离成员
    writeFileSync(join(dir, 'run-abc12345.json'), `${readFileSync(join(dir, 'run-abc12345.json'), 'utf8')} `, 'utf8')
    writeFileSync(join(dir, 'run-abc12345-extra.json'), '{}', 'utf8')
    const v1 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v1.reviewOk, false)
    assert.equal(v1.files.find((f) => f.name === 'run-abc12345.json').ok, false)
    assert.ok(v1.checks.some((c) => c.name === 'members-intact' && !c.ok))
    assert.ok(v1.checks.some((c) => c.name === 'no-unlisted-members' && !c.ok))
    assert.ok(v1.files.some((f) => f.role === 'unlisted' && !f.ok))
    // 改报表数值 → 报表不同源
    const files2 = exportFiles(ws).map((f) => {
      if (f.name !== 'run-abc12345-report.json') return f
      const rp = JSON.parse(f.content)
      rp.candidates[0].riskScore = 0.99
      return { name: f.name, content: `${JSON.stringify(rp, null, 2)}\n` }
    })
    importAuditPackageFiles(imp.root, files2)
    const v2 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(v2.checks.some((c) => c.name === 'report-same-source' && !c.ok))
    assert.ok(v2.notes.some((n) => n.includes('报表不同源')))
    // 改 ruleHitLog → 指纹重算不符
    const files3 = exportFiles(ws).map((f) => {
      if (f.name !== 'run-abc12345.json') return f
      const rec = JSON.parse(f.content)
      rec.result.ruleHitLog.push({ ruleId: 'RULE-EVIL', candidateId: 'CAND-001', score: 9, ts: 't' })
      return { name: f.name, content: `${JSON.stringify(rec, null, 2)}\n` }
    })
    importAuditPackageFiles(imp.root, files3)
    const v3 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(v3.checks.some((c) => c.name === 'rule-fingerprint-recompute' && !c.ok))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('验签（条件③带外）：正确信任根通过；错误信任根 fail-closed；不传显式未执行', () => {
  const { ws, keys } = mkExported({ sign: true })
  const imp = mkWorkspace()
  try {
    const r = importAuditPackageFiles(imp.root, exportFiles(ws))
    const v1 = buildAuditReviewView(imp.root, r.runId)
    assert.equal(v1.signed, true)
    assert.equal(v1.signatureOk, null)
    assert.ok(v1.notes.some((n) => n.includes('验签未执行')))
    const v2 = buildAuditReviewView(imp.root, r.runId, { trustRoot: keys.trustRoot })
    assert.equal(v2.signatureOk, true, JSON.stringify(v2.signatureChecks))
    assert.ok(v2.signatureChecks.some((c) => c.name === 'signature-valid' && c.ok))
    const other = generateTrustKeyPair({ keyId: 'key-elsewhere' })
    const v3 = buildAuditReviewView(imp.root, r.runId, { trustRoot: other.trustRoot })
    assert.equal(v3.signatureOk, false)
    assert.ok(v3.signatureChecks.some((c) => c.name === 'key-trusted' && !c.ok))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('导入校验：坏名/前缀不符/推定失败 → INVALID_ARGS；重导入整目录替换', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  try {
    const files = exportFiles(ws)
    assert.throws(() => importAuditPackageFiles(imp.root, []), (e) => e.code === 'INVALID_ARGS')
    assert.throws(
      () => importAuditPackageFiles(imp.root, [{ name: '../evil.json', content: '{}' }]),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => importAuditPackageFiles(imp.root, [
        { name: 'random.json', content: '{}' },
        { name: 'other.json', content: '{}' },
      ]),
      (e) => e.code === 'INVALID_ARGS',
    )
    assert.throws(
      () => importAuditPackageFiles(imp.root, files.map((f) => ({ name: `x-${f.name}`, content: f.content }))),
      (e) => e.code === 'INVALID_ARGS',
    )
    // 重导入整目录替换：旧成员不残留
    const r = importAuditPackageFiles(imp.root, [...files, { name: 'run-abc12345-extra.json', content: '{}' }])
    assert.ok(existsSync(join(imp.root, 'runs', 'imports', r.runId, 'run-abc12345-extra.json')))
    importAuditPackageFiles(imp.root, files)
    assert.ok(!existsSync(join(imp.root, 'runs', 'imports', r.runId, 'run-abc12345-extra.json')))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('导入围栏与形守卫（评审整改）：ADS/非法符拒、坏 JSON 包错、坏形不裸抛、自列判缺陷、键序无关', () => {
  const { ws } = mkExported()
  const imp = mkWorkspace()
  const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
  try {
    const files = exportFiles(ws)
    // ① NTFS ADS 旁路流 / Windows 非法符 → INVALID_ARGS（逐字节对账不得被隐藏流绕过）
    for (const bad of ['run-abc12345-a:b.json', 'run-abc12345-a?.json', 'run-abc12345-a|b.json']) {
      assert.throws(
        () => importAuditPackageFiles(imp.root, [...files, { name: bad, content: '{}' }]),
        (e) => e.code === 'INVALID_ARGS',
        bad,
      )
    }
    // ⑦ 坏 manifest JSON → PACKAGE_MALFORMED（不裸抛 SyntaxError）
    assert.throws(
      () => importAuditPackageFiles(imp.root, files.map((f) =>
        f.name === 'run-abc12345-manifest.json' ? { name: f.name, content: '{bad' } : f)),
      (e) => e.code === 'PACKAGE_MALFORMED',
    )
    // ② files:[null] 坏形 manifest → manifest-shape fail，不裸抛 TypeError
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345-manifest.json') return f
      const m = JSON.parse(f.content)
      m.files = [null]
      return { name: f.name, content: JSON.stringify(m) }
    }))
    const v1 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v1.manifest, null)
    assert.ok(v1.checks.some((c) => c.name === 'manifest-shape' && !c.ok))
    // ② decisions:[null] 不裸抛，绑定检查如实 fail
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345-chain.json') return f
      return {
        name: f.name,
        content: JSON.stringify({ runId: 'run-abc12345', decisions: [null], proposals: [], actions: [] }),
      }
    }))
    const v2 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(v2.checks.some((c) => c.name === 'human-decision-covered' && !c.ok))
    // ⑥ 报表键序无关：重排键序 + 同步 manifest 登记 sha 后仍判同源
    const revKeys = (o) => Array.isArray(o)
      ? o.map(revKeys)
      : (o !== null && typeof o === 'object'
          ? Object.fromEntries(Object.keys(o).reverse().map((k) => [k, revKeys(o[k])]))
          : o)
    const rebuilt = files.map((f) => {
      if (f.name !== 'run-abc12345-report.json') return f
      return { name: f.name, content: `${JSON.stringify(revKeys(JSON.parse(f.content)), null, 2)}\n` }
    })
    const reportSha = sha256(rebuilt.find((f) => f.name === 'run-abc12345-report.json').content)
    const withManifest = rebuilt.map((f) => {
      if (f.name !== 'run-abc12345-manifest.json') return f
      const m = JSON.parse(f.content)
      m.files = m.files.map((e) => (e.name === 'run-abc12345-report.json'
        ? { ...e, sha256: reportSha, bytes: Buffer.byteLength(rebuilt.find((x) => x.name === e.name).content, 'utf8') }
        : e))
      return { name: f.name, content: JSON.stringify(m) }
    })
    importAuditPackageFiles(imp.root, withManifest)
    const v3 = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.ok(v3.checks.some((c) => c.name === 'report-same-source' && c.ok), '键序重排不得误判不同源')
    assert.equal(v3.reviewOk, true, JSON.stringify(v3.checks))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('自列判缺陷（signed 包）+ 归属 sidecar 读写（平台侧元数据不入包）', () => {
  const { ws } = mkExported({ sign: true })
  const imp = mkWorkspace()
  try {
    const files = exportFiles(ws)
    // ⑤ manifest.files 自列 sig → 对账判缺陷（导出口径「manifest/sig 不自列」）
    importAuditPackageFiles(imp.root, files.map((f) => {
      if (f.name !== 'run-abc12345-manifest.json') return f
      const m = JSON.parse(f.content)
      m.files.push({ name: 'run-abc12345-manifest.sig.json', sha256: '0'.repeat(64), bytes: 2 })
      return { name: f.name, content: JSON.stringify(m) }
    }))
    const v = buildAuditReviewView(imp.root, 'run-abc12345')
    assert.equal(v.reviewOk, false)
    assert.ok(v.notes.some((n) => n.includes('不得自列')))
    const row = v.files.find((f) => f.name === 'run-abc12345-manifest.sig.json')
    assert.equal(row.role, 'signature')
    assert.equal(row.ok, false, '自列签名块行必须判缺陷')
    assert.ok(v.checks.some((c) => c.name === 'members-intact' && !c.ok))
    // sidecar：读写 roundtrip + 缺失 null + 不入包目录（不进复核对账面）
    writeAuditImportBinding(imp.root, 'run-abc12345', 'bind-x')
    assert.equal(readAuditImportBinding(imp.root, 'run-abc12345'), 'bind-x')
    assert.equal(readAuditImportBinding(imp.root, 'run-zzzzzzzz'), null)
    assert.ok(!existsSync(join(imp.root, 'runs', 'imports', 'run-abc12345', 'run-abc12345.binding.json')))
  } finally {
    rmWorkspace(ws.root)
    rmWorkspace(imp.root)
  }
})

test('score-recompute（drill-F1）：降权随包可复算；缺因子「不可复算」、错因子「复算不一致」如实归因', () => {
  const downResult = (extra = {}) => fakeResult({
    candidates: [{
      candidateId: 'CAND-001',
      objectRef: 'OBJ-TST-A:1',
      riskScore: 0.021945,
      hitRuleIds: [],
      evidenceChains: [{ ruleId: 'RULE-TST-S1', score: 0.07315, evidence: '特征 f1 = 1' }],
      narrative: ['摘要：0.02'],
      pendingChecks: [],
      pendingVerification: false,
      ...extra,
    }],
    ruleHitLog: [{ ruleId: 'RULE-TST-S1', candidateId: 'CAND-001', score: 0.07315, ts: 't' }],
  })

  // ① 新版记录：weightFactor/exclusionHits 随包 → clamp(Σ×factor)=riskScore 复算过
  {
    const { ws } = mkExported({
      result: downResult({
        weightFactor: 0.3,
        exclusionHits: [{ ruleId: 'RULE-TST-E1', factor: 0.3 }],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && row.ok, JSON.stringify(v.checks))
      assert.ok(row.detail.includes('降权 1'))
      assert.equal(v.reviewOk, true, JSON.stringify(v.checks))
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ② 旧版记录（降权但因子未随包）→ 不可复算如实归因，不冒充一致
  {
    const { ws } = mkExported({ result: downResult() })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('不可复算'), row.detail)
      assert.ok(row.detail.includes('CAND-001'), row.detail)
      assert.equal(v.reviewOk, false)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ③ 因子随包但乘积对不上 → 复算不一致（与「不可复算」区分归因）
  {
    const { ws } = mkExported({
      result: downResult({
        weightFactor: 0.5,
        exclusionHits: [{ ruleId: 'RULE-TST-E1', factor: 0.5 }],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('复算不一致'), row.detail)
      assert.ok(!row.detail.includes('不可复算'), row.detail)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ④ 降权记录自相矛盾（exclusionHits 连乘 ≠ weightFactor）→ 检查行拦（本地审查#1）
  {
    const { ws } = mkExported({
      result: downResult({
        weightFactor: 0.3,
        exclusionHits: [{ ruleId: 'RULE-TST-E1', factor: 0.5 }],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('自相矛盾'), row.detail)
      assert.equal(v.reviewOk, false)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ⑤ riskScore=null 形坏不得冒充复算一致（本地审查#2：null 被减法强转 0 的假通过）
  {
    const { ws } = mkExported({
      result: fakeResult({
        candidates: [{
          candidateId: 'CAND-001',
          objectRef: 'OBJ-TST-A:1',
          riskScore: null,
          hitRuleIds: [],
          evidenceChains: [],
          narrative: ['摘要'],
          pendingChecks: [],
          pendingVerification: false,
        }],
        ruleHitLog: [],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('形坏'), row.detail)
      assert.ok(!row.detail.includes('逐候选一致'), row.detail)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // 对账分支全表（二轮审查#2）：(a) 元素形坏 / (c) 命中在场缺因子 / (d) 因子≠1 缺命中
  const contradictionCases = [
    {
      desc: '(a) exclusionHits 元素形坏',
      extra: { weightFactor: 0.3, exclusionHits: [{ ruleId: 'RULE-TST-E1' }] },
      want: '元素形坏',
    },
    {
      desc: '(c) exclusionHits 在场但 weightFactor 缺失',
      extra: { exclusionHits: [{ ruleId: 'RULE-TST-E1', factor: 0.3 }] },
      want: '在场但 weightFactor 缺失',
    },
    {
      desc: '(d) weightFactor≠1 但 exclusionHits 缺失',
      extra: { weightFactor: 0.3 },
      want: 'exclusionHits 缺失',
    },
  ]
  for (const tc of contradictionCases) {
    const { ws } = mkExported({ result: downResult(tc.extra) })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok, tc.desc)
      assert.ok(row.detail.includes('自相矛盾') && row.detail.includes(tc.want), `${tc.desc}: ${row.detail}`)
      assert.equal(v.reviewOk, false, tc.desc)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ⑨ ruleHitLog 字符串 score：不得假报一致、不得裸抛（二轮审查#1：+ 串接/toFixed TypeError）
  {
    const { ws } = mkExported({
      result: fakeResult({
        candidates: [{
          candidateId: 'CAND-001',
          objectRef: 'OBJ-TST-A:1',
          riskScore: 0.5,
          hitRuleIds: [],
          evidenceChains: [],
          narrative: ['摘要'],
          pendingChecks: [],
          pendingVerification: false,
        }],
        // 两条字符串 score：旧实现串接 "0.50.3" → NaN → sum.toFixed 裸抛
        ruleHitLog: [
          { ruleId: 'RULE-TST-S1', candidateId: 'CAND-001', score: '0.5', ts: 't' },
          { ruleId: 'RULE-TST-S2', candidateId: 'CAND-001', score: '0.3', ts: 't' },
        ],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('ruleHitLog 元素形坏'), row.detail)
      assert.ok(!row.detail.includes('逐候选一致'), row.detail)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ⑩⑪ 形坏×求和自洽：不得当缺省静默容忍报「一致」（三轮审查#1——坏形在通过方向同样判缺陷）
  const malformedCases = [
    { desc: '⑩ weightFactor 形坏（字符串）', extra: { weightFactor: '1' }, want: 'weightFactor 形坏' },
    { desc: '⑪ exclusionHits 形坏（非数组）', extra: { weightFactor: 1, exclusionHits: 'junk' }, want: 'exclusionHits 形坏' },
  ]
  for (const tc of malformedCases) {
    // riskScore=0.5 与 ΣruleHitLog=0.5 自洽（无降权）——旧实现在此形状下静默放行
    const { ws } = mkExported({
      result: fakeResult({
        candidates: [{
          candidateId: 'CAND-001',
          objectRef: 'OBJ-TST-A:1',
          riskScore: 0.5,
          hitRuleIds: [],
          evidenceChains: [],
          narrative: ['摘要'],
          pendingChecks: [],
          pendingVerification: false,
          ...tc.extra,
        }],
        ruleHitLog: [{ ruleId: 'RULE-TST-S1', candidateId: 'CAND-001', score: 0.5, ts: 't' }],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok, tc.desc)
      assert.ok(row.detail.includes(tc.want), `${tc.desc}: ${row.detail}`)
      assert.ok(!row.detail.includes('逐候选一致'), `${tc.desc}: ${row.detail}`)
      assert.equal(v.reviewOk, false, tc.desc)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
  // ⑫ 反向归属闭合（四轮审查#1）：删候选留流水 → 游离计分流水判缺陷，不得报「逐候选一致」
  {
    const { ws } = mkExported({
      result: fakeResult({
        // CAND-001 自洽（Σ=0.5=riskScore）；CAND-002 已从候选集删除但流水仍在——旧实现全行绿
        candidates: [{
          candidateId: 'CAND-001',
          objectRef: 'OBJ-TST-A:1',
          riskScore: 0.5,
          hitRuleIds: ['RULE-TST-S1'],
          evidenceChains: [{ ruleId: 'RULE-TST-S1', score: 0.5, evidence: '特征 f1 = 1' }],
          narrative: ['摘要：0.5'],
          pendingChecks: [],
          pendingVerification: false,
        }],
        ruleHitLog: [
          { ruleId: 'RULE-TST-S1', candidateId: 'CAND-001', score: 0.5, ts: 't' },
          { ruleId: 'RULE-TST-S2', candidateId: 'CAND-002', score: 0.3, ts: 't' },
        ],
      }),
    })
    const imp = mkWorkspace()
    try {
      importAuditPackageFiles(imp.root, exportFiles(ws))
      const v = buildAuditReviewView(imp.root, 'run-abc12345')
      const row = v.checks.find((c) => c.name === 'score-recompute')
      assert.ok(row && !row.ok)
      assert.ok(row.detail.includes('游离计分流水') && row.detail.includes('CAND-002'), row.detail)
      assert.ok(!row.detail.includes('逐候选一致'), row.detail)
      assert.equal(v.reviewOk, false)
    } finally {
      rmWorkspace(ws.root)
      rmWorkspace(imp.root)
    }
  }
})
