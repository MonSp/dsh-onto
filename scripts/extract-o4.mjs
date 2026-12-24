/**
 * 迁移波次 (a)：DRAFT 包场景卡 pipeline → o4-analysis-plans/（类型判定指引 §一）。
 * 场景卡改 flowRefs 绑定；savePackage 对命中计划的卡不回写 pipeline（卡不内嵌步骤）。
 * load 期解析保证运行/派生/wire 读到同一组步骤（内容搬家，语义零变）。
 * 用法：node scripts/extract-o4.mjs
 */
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PackageWorkspace,
  loadPackage,
  savePackage,
  derivePackage,
  validatePackageDir,
} from '../core/dist/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGETS = [
  ['aml', '1.0.0'],
  ['med', '1.0.0'],
  ['tax', '1.1.0'],
  ['wst-ops', '1.3.0'],
]

const ws = new PackageWorkspace(ROOT)
for (const [name, version] of TARGETS) {
  const dir = ws.versionDir(name, version)
  const pkg = loadPackage(dir)
  if (pkg.meta.status !== 'DRAFT') {
    console.error(`[extract-o4] ${name}@${version} 非 DRAFT——跳过（ISSUED 只读）`)
    process.exit(1)
  }
  let made = 0
  for (const sc of pkg.scenarios) {
    if (sc.flowRefs !== undefined && sc.flowRefs.length > 0) continue
    if (!Array.isArray(sc.pipeline) || sc.pipeline.length === 0) {
      console.log(`  [extract-o4] ${name}: ${sc.id} 无 pipeline，跳过`)
      continue
    }
    const planId = sc.id.replace(/^SCN-/, 'PLAN-')
    if (pkg.analysisPlans.some((p) => p.id === planId)) {
      console.log(`  [extract-o4] ${name}: ${planId} 已存在，跳过`)
      continue
    }
    pkg.analysisPlans.push({
      id: planId,
      name: `${sc.name}分析计划`,
      sceneRef: sc.id,
      steps: structuredClone(sc.pipeline),
    })
    sc.flowRefs = [...(sc.flowRefs ?? []), planId]
    made += 1
  }
  if (made === 0) {
    console.log(`[extract-o4] ${name}@${version}: 无需抽取`)
    continue
  }
  savePackage(dir, pkg)
  derivePackage(dir)
  const rep = validatePackageDir(dir)
  if (rep.errors.length > 0) {
    console.error(`[extract-o4] ${name}@${version}: 校验 error → ${JSON.stringify(rep.errors)}`)
    process.exit(1)
  }
  console.log(`[extract-o4] ${name}@${version}: 抽取 ${made} 个计划，校验 0 error，派生已刷新`)
}
console.log('[extract-o4] done')
