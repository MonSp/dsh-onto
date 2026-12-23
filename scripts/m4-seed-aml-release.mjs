/**
 * Seed dsh-aml profile: ISSUED aml-analysis 1.0.0 + 1.1.0, controlled import, activate 1.0.0.
 * Usage: node scripts/m4-seed-aml-release.mjs
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  KStore,
  PackageWorkspace,
  derivePackage,
  readPackageMeta,
} from '@dsh-onto/core'
import {
  ReleaseStore,
  buildReleaseManifest,
  buildReleaseBundle,
} from '@dsh-onto/runtime'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const AML_SRC = join(REPO, 'packages', 'aml', '1.0.0')
const profileDir = process.env.DSH_AML_PROFILE_DIR
  ?? join(homedir(), '.dsh', 'profiles', 'dsh-aml')
const wsRoot = join(profileDir, 'dsh-onto', 'workspace')
const releasesRoot = join(profileDir, 'dsh-onto', 'releases')

// K 层随包（P4 迁移）：aml@1.0.0 绑定 knowledgeRef——profile 数据面须带 K（derive/门禁按绑定解析）
const kSrc = join(REPO, 'knowledge')
const kDst = join(profileDir, 'dsh-onto', 'knowledge')
if (existsSync(join(kSrc, 'versions', 'k-1', 'manifest.yaml')) && !existsSync(join(kDst, 'versions', 'k-1', 'manifest.yaml'))) {
  mkdirSync(kDst, { recursive: true })
  for (const n of readdirSync(kSrc)) cpSync(join(kSrc, n), join(kDst, n), { recursive: true, force: true })
}

// K 签发态门禁（三层本体收口）：aml 绑定 k-1——种子签发包前先在 profile 走完 K 治理
// （DRAFT→IN_REVIEW→ISSUED；署名沿用验收代办口径，与本脚本 issueRecord 先例同源；仓库根 knowledge/ 不动）
if (existsSync(join(kDst, 'versions', 'k-1', 'manifest.yaml'))) {
  const k = new KStore(join(profileDir, 'dsh-onto'))
  for (const m of k.listVersions()) {
    if (m.status === 'DRAFT') {
      k.transition(m.kver, 'IN_REVIEW')
      k.transition(m.kver, 'ISSUED', { issuedBy: '验收主持人（人工代办）', note: 'M4 种子签发（授权代办）' })
    } else if (m.status === 'IN_REVIEW') {
      k.transition(m.kver, 'ISSUED', { issuedBy: '验收主持人（人工代办）', note: 'M4 种子签发（授权代办）' })
    }
  }
}

function installVersion(version) {
  const dir = join(wsRoot, 'packages', 'aml-analysis', version)
  mkdirSync(join(dir, '..'), { recursive: true })
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  cpSync(AML_SRC, dir, { recursive: true })
  const pkgYaml = join(dir, 'package.yaml')
  let text = readFileSync(pkgYaml, 'utf8')
  text = text.replace(/^version:.*$/m, `version: ${version}`)
  text = text.replace(/^status:.*$/m, 'status: DRAFT')
  text = text.replace(/^issueRecord:.*$/m, 'issueRecord: []')
  if (/issueRecord:\s*\n\s*-/.test(text)) {
    text = text.replace(/issueRecord:\s*\n(?:[ \t]+.*\n?)*/, 'issueRecord: []\n')
  }
  writeFileSync(pkgYaml, text, 'utf8')
  const raw = readFileSync(pkgYaml, 'utf8')
  if (raw.includes('manifestDigest')) {
    writeFileSync(
      pkgYaml,
      raw.split('\n').filter((l) => !l.includes('manifestDigest')).join('\n'),
      'utf8',
    )
  }

  const ws = new PackageWorkspace(wsRoot)
  const meta = readPackageMeta(dir)
  if (meta.status !== 'ISSUED') {
    if (meta.status === 'DRAFT') ws.transition('aml-analysis', version, 'IN_REVIEW')
    ws.transition('aml-analysis', version, 'ISSUED', '张三（人工）', 'M4 浏览器冒烟签发')
  }
  derivePackage(dir)
  return dir
}

const ws = new PackageWorkspace(wsRoot)
for (const v of ['1.0.0', '1.1.0']) {
  const dir = installVersion(v)
  const manifest = buildReleaseManifest(dir, {
    coreCompat: { min: '0.2.0' },
    runtimeCompat: { min: '0.2.0' },
    releasedBy: 'deploy@m4-browser-smoke',
  })
  const bundle = buildReleaseBundle(dir, manifest)
  const releases = new ReleaseStore({
    root: releasesRoot,
    workspace: ws,
    versions: { core: '0.2.1', runtime: '0.2.1', plugin: '@dsh-aml/app@0.1.0' },
    capabilities: () => ['dryrun'],
  })
  const r = releases.importRelease({ kind: 'controlled-upload', bundle })
  console.log(`import ${v}: idempotent=${r.idempotent} digest=${r.packageDigest.slice(0, 12)}…`)
}

const releases = new ReleaseStore({
  root: releasesRoot,
  workspace: ws,
  versions: { core: '0.2.1', runtime: '0.2.1', plugin: '@dsh-aml/app@0.1.0' },
  capabilities: () => ['dryrun'],
})
const act = releases.activate('aml-analysis', '1.0.0', { authorizedBy: 'ops-smoke' })
console.log('activate:', JSON.stringify(act))
console.log('active map:', JSON.stringify(Object.fromEntries(releases.activeMap() ?? [])))
console.log('history:', releases.readHistory().length, 'entries')
