/**
 * 批 5：4 个 DRAFT 绑定包重指 k-2 并补元素级 knowledgeRef（O1 对象 → KOBJ-*、关系 → R-*）。
 * 仅链接 k-2 中实际存在的元素；随后 savePackage + derivePackage 刷新派生指纹。
 * 用法：node scripts/bind-k2.mjs
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KStore, PackageWorkspace, loadPackage, savePackage, derivePackage } from '../core/dist/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BINDINGS = [
  ['aml', '1.0.0'],
  ['med', '1.0.0'],
  ['tax', '1.1.0'],
  ['wst-ops', '1.3.0'],
]

const k = new KStore(ROOT)
const k2 = k.getVersion('k-2')
const kIds = new Set([
  ...k2.snapshot.objects.map((o) => o.id),
  ...k2.snapshot.relations.map((r) => r.id),
])

const ws = new PackageWorkspace(ROOT)
for (const [name, version] of BINDINGS) {
  const dir = ws.versionDir(name, version)
  const pkg = loadPackage(dir)
  if (pkg.meta.status !== 'DRAFT') {
    console.error(`[bind-k2] ${name}@${version} 非 DRAFT（${pkg.meta.status}）——ISSUED 只读，跳过`)
    process.exit(1)
  }
  let linked = 0
  let skipped = 0
  for (const o of pkg.objects) {
    if (!o.id.startsWith('OBJ-')) continue
    const cand = o.id.replace(/^OBJ-/, 'KOBJ-')
    if (kIds.has(cand)) {
      o.knowledgeRef = cand
      linked += 1
    } else {
      skipped += 1
      console.log(`  [bind-k2] ${name}: 对象 ${o.id} 在 k-2 无对应知识实体，不链接`)
    }
  }
  for (const r of pkg.relations) {
    if (!r.id.startsWith('REL-')) continue
    const cand = r.id.replace(/^REL-/, 'R-')
    if (kIds.has(cand)) {
      r.knowledgeRef = cand
      linked += 1
    } else {
      skipped += 1
      console.log(`  [bind-k2] ${name}: 关系 ${r.id} 在 k-2 无对应知识关系，不链接`)
    }
  }
  pkg.meta.knowledgeRef = { ...(pkg.meta.knowledgeRef ?? {}), version: 'kver:k-2' }
  savePackage(dir, pkg)
  derivePackage(dir)
  console.log(`[bind-k2] ${name}@${version}: knowledgeRef → k-2，链接 ${linked} 元素${skipped > 0 ? `，跳过 ${skipped}` : ''}`)
}
console.log('[bind-k2] done')
