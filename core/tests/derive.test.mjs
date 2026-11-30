/** 派生链与加载门禁验收（规范 §8 / §11.3）：手改派生物 → 拒绝加载；重派生恢复。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { derivePackage, verifyDerived, readManifest, loadPackage, loadYaml } from '../dist/index.js'
import { mkWorkspaceWithPkg, rmWorkspace, writeRaw, minimalPkg, savePackage } from './helpers.mjs'

test('派生后门禁通过；manifest 登记源与派生指纹', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    const manifest = derivePackage(dir)
    assert.ok(manifest.sources.length > 0)
    assert.ok(manifest.derived.length >= 5)
    assert.ok(manifest.sourceDigest.length === 64)
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, true)
  } finally {
    rmWorkspace(root)
  }
})

test('未派生（缺 manifest）→ DERIVED_DRIFT 拒绝加载', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'DERIVED_DRIFT')
  } finally {
    rmWorkspace(root)
  }
})

test('手改派生物 → DERIVED_DRIFT；重新派生可恢复', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const target = join(dir, 'derived/rule-engine-config/rule-engine-config.yaml')
    const text = readFileSync(target, 'utf8')
    writeFileSync(target, text.replace('llmForbidden: true', 'llmForbidden: false'), 'utf8')
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'DERIVED_DRIFT')
    assert.match(gate.reason, /derived fingerprint mismatch/)
    // 重新派生恢复
    derivePackage(dir)
    assert.equal(verifyDerived(dir).ok, true)
  } finally {
    rmWorkspace(root)
  }
})

test('改源文件 → DERIVED_DRIFT（源指纹不符）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    // 语义性篡改（域被改），规范化哈希必须察觉
    writeRaw(dir, 'package.yaml', 'kind: BusinessOntologyPackage\nname: test-pkg\nversion: 1.0.0\ndomain: HACKED\nmetaFrameworkVersion: "1.0"\nstatus: DRAFT\nissueRecord: []\nexternalRefs: []\n')
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, false)
    assert.equal(gate.code, 'DERIVED_DRIFT')
    assert.match(gate.reason, /source fingerprint mismatch/)
  } finally {
    rmWorkspace(root)
  }
})

test('删除派生文件 → DERIVED_DRIFT', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    rmSync(join(dir, 'derived/agent-duties.yaml'))
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, false)
    assert.match(gate.reason, /derived file missing/)
  } finally {
    rmWorkspace(root)
  }
})

test('派生内容口径：规则配置 llmForbidden、审计含禁语、分工含人工门禁', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const ruleCfg = readFileSync(join(dir, 'derived/rule-engine-config/rule-engine-config.yaml'), 'utf8')
    assert.match(ruleCfg, /llmForbidden: true/)
    assert.match(ruleCfg, /order: before-scoring/)
    const audit = readFileSync(join(dir, 'derived/audit-checks.yaml'), 'utf8')
    assert.match(audit, /forbiddenPhrases/)
    assert.match(audit, /认定违规/)
    assert.match(audit, /O1_CLOSED/)
    const duties = readFileSync(join(dir, 'derived/agent-duties.yaml'), 'utf8')
    assert.match(duties, /humanGate: true/)
    assert.match(duties, /llm: forbidden/)
    const tools = readFileSync(join(dir, 'derived/tool-contracts/tool-contracts.yaml'), 'utf8')
    assert.match(tools, /TOOL-TST-/)
  } finally {
    rmWorkspace(root)
  }
})

test('ISSUED 包派生记录 manifest 锚点；改 manifest 被锚点拦下', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  try {
    ws.transition('test-pkg', '1.0.0', 'IN_REVIEW')
    ws.transition('test-pkg', '1.0.0', 'ISSUED', '张三')
    derivePackage(dir)
    const meta = readFileSync(join(dir, 'package.yaml'), 'utf8')
    assert.ok(meta.includes('manifestDigest'))
    assert.equal(verifyDerived(dir).ok, true)
    // 改派生物 + 改 manifest 的「双改」：锚点对不上
    const manifestPath = join(dir, 'derived/manifest.yaml')
    const mtext = readFileSync(manifestPath, 'utf8')
    writeFileSync(manifestPath, `${mtext}# tampered manifest\n`, 'utf8')
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, false)
    assert.match(gate.reason, /anchor mismatch/)
  } finally {
    rmWorkspace(root)
  }
})

test('派生物独立于包加载（loadPackage 不含 derived）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    derivePackage(dir)
    const pkg = loadPackage(dir)
    assert.equal(pkg.meta.name, 'test-pkg')
    assert.ok(readManifest(dir) !== null)
  } finally {
    rmWorkspace(root)
  }
})

test('scenario-orchestration 下发 behaviorRefs/exclusionRefs/scoreRefs（缺省不落键）', () => {
  const sc = { ...minimalPkg().scenarios[0], behaviorRefs: ['BHV-TST-X'], exclusionRefs: ['RULE-TST-E1'], scoreRefs: ['RULE-TST-S1'] }
  const a = mkWorkspaceWithPkg({ scenarios: [sc] })
  try {
    derivePackage(a.dir)
    const doc = loadYaml(readFileSync(join(a.dir, 'derived/scenario-orchestration.yaml'), 'utf8'))
    assert.deepEqual(doc.scenarios[0].behaviorRefs, ['BHV-TST-X'])
    assert.deepEqual(doc.scenarios[0].exclusionRefs, ['RULE-TST-E1'])
    assert.deepEqual(doc.scenarios[0].scoreRefs, ['RULE-TST-S1'])
  } finally {
    rmWorkspace(a.root)
  }
  const b = mkWorkspaceWithPkg()
  try {
    derivePackage(b.dir)
    const doc = loadYaml(readFileSync(join(b.dir, 'derived/scenario-orchestration.yaml'), 'utf8'))
    assert.ok(!('behaviorRefs' in doc.scenarios[0]), '缺省不落键（向后兼容）')
    assert.ok(!('exclusionRefs' in doc.scenarios[0]))
    assert.ok(!('scoreRefs' in doc.scenarios[0]))
  } finally {
    rmWorkspace(b.root)
  }
})

test('D15：fork 携带的旧版本锚点——门禁按版本忽略、锚点只回写同版本条目', () => {
  const { ws, dir, root } = mkWorkspaceWithPkg()
  try {
    // 1.0.0 签发 + 派生 → 锚点落在 1.0.0 条目
    ws.transition('test-pkg', '1.0.0', 'IN_REVIEW')
    ws.transition('test-pkg', '1.0.0', 'ISSUED', '张三')
    derivePackage(dir)
    assert.equal(verifyDerived(dir).ok, true)
    const original = readFileSync(join(dir, 'package.yaml'), 'utf8')
    const digestBefore = (original.match(/manifestDigest: ([0-9a-f]+)/) || [])[1]
    assert.ok(digestBefore, '前置：1.0.0 锚点已写入')

    // 阶段 A（模拟 fork 后、重新签发前）：版本改 1.0.1、状态回 DRAFT，issueRecord 原样保留
    const forkedA = original
      .replace('\nversion: 1.0.0', '\nversion: 1.0.1')
      .replace('status: ISSUED', 'status: DRAFT')
    writeFileSync(join(dir, 'package.yaml'), forkedA, 'utf8')
    derivePackage(dir) // DRAFT：不写锚点
    const gateA = verifyDerived(dir)
    assert.ok(gateA.ok, '旧版本锚点不得阻断新版本门禁: ' + gateA.reason)
    const afterA = readFileSync(join(dir, 'package.yaml'), 'utf8')
    assert.ok(afterA.includes('manifestDigest: ' + digestBefore), '阶段 A 不得改写历史锚点')

    // 阶段 B：状态回 ISSUED（仍未追加 1.0.1 签发条目）→ 派生不得把 1.0.0 条目锚点覆写成新 manifest
    const forkedB = afterA.replace('status: DRAFT', 'status: ISSUED')
    writeFileSync(join(dir, 'package.yaml'), forkedB, 'utf8')
    derivePackage(dir)
    const afterB = readFileSync(join(dir, 'package.yaml'), 'utf8')
    assert.ok(
      afterB.includes('manifestDigest: ' + digestBefore),
      '锚点只回写同版本条目：1.0.0 历史锚点不得被 1.0.1 内容覆写',
    )
    const gateB = verifyDerived(dir)
    assert.ok(gateB.ok, '阶段 B 门禁应通过: ' + gateB.reason)
  } finally {
    rmWorkspace(root)
  }
})

test('派生 manifest 镜像租户/数据来源标识（RaaS §2.4）', () => {
  const { dir, root } = mkWorkspaceWithPkg()
  try {
    // 缺省不落键
    const m0 = derivePackage(dir)
    assert.equal(m0.tenant, undefined)
    assert.equal(m0.dataSources, undefined)
    // 写入后镜像进 manifest，门禁不受影响
    const pkg = loadPackage(dir)
    pkg.meta.tenant = 'TNT-ACME'
    pkg.meta.dataSources = [{ id: 'SRC-TST-1', provenance: 'connector' }]
    savePackage(dir, pkg)
    const manifest = derivePackage(dir)
    assert.equal(manifest.tenant, 'TNT-ACME')
    assert.deepEqual(manifest.dataSources, pkg.meta.dataSources)
    assert.equal(readManifest(dir).tenant, 'TNT-ACME')
    const gate = verifyDerived(dir)
    assert.equal(gate.ok, true)
  } finally {
    rmWorkspace(root)
  }
})
