/**
 * 原样导入已签发的 wst-ops@1.2.0 到 dsh-wst profile。
 * 用法：node scripts/seed-release.mjs
 * 激活：node scripts/seed-release.mjs activate "<授权部署人>"
 * 回滚：node scripts/seed-release.mjs rollback "<授权部署人>"（回到上一个活动版本，history 保留）
 * 环境：DSH_WST_PROFILE_DIR（缺省 ~/.dsh/profiles/dsh-wst）
 *
 * 导入不改写签发记录或目标版本，激活/回滚需要独立的人工授权。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { PackageWorkspace } from '@dsh-onto/core'
import { ReleaseStore, buildReleaseManifest, buildReleaseBundle } from '@dsh-onto/runtime'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 生成时写入相对插件根的路径（正斜杠）；此处解析为绝对路径（跨机器可移植）
const SRC_PKG_DIR = resolve(PLUGIN_ROOT, '../../packages/wst-ops/1.2.0')
const profileDir = process.env.DSH_WST_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'dsh-wst')
const wsRoot = join(profileDir, 'dsh-onto', 'workspace')
const releasesRoot = join(profileDir, 'dsh-onto', 'releases')

// K 层随包携带（P4 迁移）：源包绑定 knowledgeRef 时，把其 workspace 的 knowledge/
// 拷入 profile 数据面（dataDir/knowledge；host 布局），否则宿主按绑定解析失败回退/上墙。
function seedKnowledgeLayer() {
  try {
    const srcMeta = readFileSync(join(SRC_PKG_DIR, 'package.yaml'), 'utf8')
    if (!srcMeta.includes('knowledgeRef')) return
    const kSrc = resolve(SRC_PKG_DIR, '..', '..', '..', 'knowledge')
    const kDst = join(profileDir, 'dsh-onto', 'knowledge')
    if (!existsSync(join(kSrc, 'versions', 'k-1', 'manifest.yaml')) || existsSync(join(kDst, 'versions', 'k-1', 'manifest.yaml'))) return
    mkdirSync(kDst, { recursive: true })
    for (const n of readdirSync(kSrc)) cpSync(join(kSrc, n), join(kDst, n), { recursive: true, force: true })
    console.log('knowledge: seeded K layer into', kDst)
  } catch (e) {
    console.warn('knowledge: K layer seed skipped:', e && e.message ? e.message : e)
  }
}

const [command = 'import', authorizedBy, ...extra] = process.argv.slice(2)
const needsHuman = command === 'activate' || command === 'rollback'
if (extra.length > 0 || !(command === 'import' && authorizedBy === undefined
  || needsHuman && authorizedBy?.trim())) {
  throw new Error('Usage: seed-release.mjs [import | activate <authorizedBy> | rollback <authorizedBy>]')
}
const releases = new ReleaseStore({
  root: releasesRoot,
  workspace: new PackageWorkspace(wsRoot),
  versions: { core: '0.2.3', runtime: '0.2.3', plugin: '@dsh-wst/app@0.1.0' },
  capabilities: () => ['dryrun'],
})
// 激活/回滚操作者须为宿主可信身份 host:<userId>（assertAuthorizedActor fail-closed）：
// 运维传裸名（如 "张三"）时归一为 host: 形态；已带前缀（任意大小写）则规范化为小写 host: 再用
const rawActor = authorizedBy?.trim()
const actor = rawActor === undefined || rawActor === ''
  ? undefined
  : /^host:/i.test(rawActor) ? `host:${rawActor.slice(5)}` : `host:${rawActor}`
if (command === 'activate') {
  const act = releases.activate('wst-ops', '1.2.0', { authorizedBy: actor })
  console.log('activate:', JSON.stringify(act))
} else if (command === 'rollback') {
  // 版本回滚同机制（图注「激活」）：history 保留、目标不存在 fail-loud
  const rolled = releases.rollback('wst-ops', { authorizedBy: actor })
  console.log('rollback:', JSON.stringify(rolled))
} else {
  seedKnowledgeLayer()
  const manifest = buildReleaseManifest(SRC_PKG_DIR, {
    coreCompat: { min: '0.2.0' },
    runtimeCompat: { min: '0.2.0' },
    releasedBy: 'deploy@dsh-wst',
  })
  if (manifest.package.name !== 'wst-ops' || manifest.package.version !== '1.2.0') {
    throw new Error('Source package does not match the generated plugin binding')
  }
  const bundle = buildReleaseBundle(SRC_PKG_DIR, manifest)
  const r = releases.importRelease({ kind: 'controlled-upload', bundle })
  console.log(`import: idempotent=${r.idempotent} digest=${r.packageDigest.slice(0, 12)}…`)
}
