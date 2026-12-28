/** 测试共用工具：临时工作区 + 最小合法包模型。 */
import { mkdtempSync, readFileSync, writeFileSync, cpSync, mkdirSync, rmSync, existsSync, readdirSync, lstatSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PackageWorkspace, KStore, savePackage, loadPackage, derivePackage } from '../dist/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = join(HERE, '..', '..')

export function mkWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-onto-test-'))
  return new PackageWorkspace(root)
}

/**
 * 摘链后删树：Windows 上 rmSync(recursive) 会顺着 junction 递归删除目标内容
 * （夹具若 junction 真身目录（REPO core / node_modules）会误删仓库与 deepseek-harness）。
 * lstat 把 junction 报成 symlink——先 unlink 摘链，再删无链的树。
 */
export function stripLinks(root) {
  if (!existsSync(root)) return
  for (const name of readdirSync(root)) {
    const p = join(root, name)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) unlinkSync(p)
    else if (st.isDirectory()) stripLinks(p)
  }
}

export function rmWorkspace(root) {
  stripLinks(root)
  rmSync(root, { recursive: true, force: true })
}

/** 最小合法包模型（校验应 0 error）。 */
export function minimalPkg(overrides = {}) {
  const base = {
    meta: {
      kind: 'BusinessOntologyPackage',
      name: 'test-pkg',
      version: '1.0.0',
      domain: 'TST',
      metaFrameworkVersion: '1.0',
      status: 'DRAFT',
      issueRecord: [],
      externalRefs: [],
    },
    objects: [
      {
        id: 'OBJ-TST-A',
        name: '甲',
        idRule: '<c>:<a>',
        attributes: [
          { name: 'a1', type: 'string' },
          { name: 'a2', type: 'enum', enumValuesRef: 'dict-tst-k' },
        ],
      },
      { id: 'OBJ-TST-B', name: '乙', attributes: [{ name: 'b1', type: 'float' }] },
    ],
    relations: [
      {
        id: 'REL-TST-AB',
        name: '关联',
        from: 'OBJ-TST-A',
        to: 'OBJ-TST-B',
        attributes: [{ name: 'r1', type: 'string' }],
      },
    ],
    dictionaries: [{ id: 'dict-tst-k', name: '字典K', values: ['x', 'y'] }],
    behaviors: [{ id: 'BHV-TST-X', name: '行为X', anchor: 'OBJ-TST-A', relations: ['REL-TST-AB'] }],
    o6Behaviors: [],
    scoreRules: [
      {
        id: 'RULE-TST-S1',
        name: '规则一',
        weight: 1,
        expression: 'min(1, f1)',
        threshold: 0.5,
        evidenceTemplate: '特征 f1 = {f1}',
      },
    ],
    exclusionRules: [
      { id: 'RULE-TST-E1', name: '排除一', action: 'downweight', factor: 0.5, condition: "tag == 't'" },
    ],
    derateRules: [],
    queries: [],
    skillTemplates: [
      {
        id: 'SKL-TST-N',
        name: '叙述',
        weights: { 'RULE-TST-S1': 1 },
        steps: ['候选 {candidateId}'],
        outputTemplate: '摘要：{riskScore}',
      },
    ],
    scenarios: [
      {
        id: 'SCN-TST-1',
        name: '测试场景',
        goal: '测试',
        boundary: '只输出候选',
        inputs: [{ name: 'p1', type: 'string', required: true }],
        outputs: { fields: ['candidateId', 'riskScore', 'hitRuleIds', 'evidenceChains', 'pendingChecks'] },
        pipeline: [
          { stepId: 's1', stepType: 'DATA_INGEST' },
          { stepId: 's2', stepType: 'BEHAVIOR_CALL' },
          { stepId: 's3', stepType: 'RULE_EVALUATE', order: 'before-scoring' },
          { stepId: 's4', stepType: 'RULE_EVALUATE' },
          { stepId: 's5', stepType: 'SKILL_RUN', skillRefs: ['SKL-TST-N'] },
          { stepId: 's6', stepType: 'AUDIT_CHECK' },
          { stepId: 's7', stepType: 'HUMAN_REVIEW' },
        ],
        outputContract: {
          mustInclude: ['candidateList', 'riskScore', 'evidenceChains', 'pendingChecks'],
          forbiddenPhrases: ['认定违规'],
        },
        reviewGate: { required: true, threshold: 0.75 },
        auditChecks: ['O1_CLOSED', 'O2_CLOSED', 'O3_CLOSED'],
      },
    ],
    fieldMaps: [{ id: 'FM-TST-1', source: 's.f', target: 'OBJ-TST-A.a1' }],
    apiSources: [{ id: 'SRC-TST-1', name: '源', sourceType: 'SCHEMA_API' }],
    analysisPlans: [],
  }
  return { ...base, ...overrides }
}

/** 创建一个装好最小包的工作区，返回 { ws, dir, root, pkg }。 */
export function mkWorkspaceWithPkg(overrides = {}) {
  const ws = mkWorkspace()
  const dir = ws.createPackage({ name: 'test-pkg', version: '1.0.0', domain: 'TST' })
  const pkg = minimalPkg(overrides)
  savePackage(dir, pkg)
  return { ws, dir, root: ws.root, pkg }
}

/**
 * 把仓库根 knowledge/（K 层，P4 迁移产物）拷入目标 dataRoot——
 * 迁移后带 knowledgeRef 的包拷到临时/profile 工作区必须同时带 K，
 * 否则解析失败按回退口径（校验上墙 KNOWLEDGE_REF_UNRESOLVED / 门禁 DERIVED_DRIFT）。
 */
export function copyRepoKnowledge(dstRoot) {
  const src = join(REPO_ROOT, 'knowledge')
  if (!existsSync(join(src, 'index.yaml'))) return false
  mkdirSync(dstRoot, { recursive: true })
  for (const name of readdirSync(src)) {
    cpSync(join(src, name), join(dstRoot, name), { recursive: true, force: true })
  }
  return true
}

/**
 * 把已拷入的 K 快照走完治理状态机（DRAFT→IN_REVIEW→ISSUED，人工署名）——
 * 签发 K 绑定包的前置（三层本体收口：store.transition 的 KNOWLEDGE_REF_UNISSUED 门禁）。
 * 仅作用于临时/profile 工作区拷贝；仓库根 knowledge/ 保持 DRAFT（签发留人工）。
 */
export function issueCopiedK(kRoot, by = '验收主持人（人工代办）') {
  if (!existsSync(join(kRoot, 'index.yaml'))) return false
  const k = new KStore(dirname(kRoot))
  for (const m of k.listVersions()) {
    if (m.status === 'DRAFT') {
      k.transition(m.kver, 'IN_REVIEW')
      k.transition(m.kver, 'ISSUED', { issuedBy: by, note: '测试夹具签发（授权代办）' })
    } else if (m.status === 'IN_REVIEW') {
      k.transition(m.kver, 'ISSUED', { issuedBy: by, note: '测试夹具签发（授权代办）' })
    }
  }
  return true
}

/** 把仓库示例包复制到临时工作区（带派生），返回版本目录。 */
const EXAMPLE_PKG_NAME = { aml: 'aml-analysis', med: 'med-safety', tax: 'tax-risk' }
export function copyExamplePackage(domain) {
  const ws = mkWorkspace()
  const src = join(REPO_ROOT, 'packages', domain, '1.0.0')
  const pkgName = EXAMPLE_PKG_NAME[domain]
  if (!pkgName) throw new Error(`unknown example domain: ${domain}`)
  const dir = ws.versionDir(pkgName, '1.0.0')
  cpSync(src, dir, { recursive: true })
  copyRepoKnowledge(join(ws.root, 'knowledge'))
  derivePackage(dir)
  return { ws, dir, root: ws.root }
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeRaw(dir, rel, text) {
  writeFileSync(join(dir, rel), text, 'utf8')
}

export function exampleData(name) {
  return readJson(join(REPO_ROOT, 'examples', name))
}

export { existsSync, loadPackage, savePackage, derivePackage }
