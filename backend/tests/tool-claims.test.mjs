/**
 * 声明漂移 CI（吸收清单 P0-2 二轮深比增补，check_skill_claims 模式）：
 * 工具名 ↔ ONTOOL_NAMES ↔ defineTool 注册 ↔ 描述非空、@Remote ↔ allDescriptors
 * 一致性断言——把「新工具被 guard 静默跳过」「wire 方法 404」两条历史教训机制化。
 * 静态对账源码声明面（不注册工具不起 host）；防线改动随 attack-surface 全表重放。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { ONTOOL_NAMES } from '../dist/agent-grants.js'

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..')
const read = (p) => readFileSync(join(REPO, p), 'utf8')

/** defineTool({ name: 'x', ... }) 静态提取（含跨 agent-tools/agent-experts 两文件）。 */
function definedToolNames() {
  const names = new Set()
  for (const file of ['runtime/src/agent-tools.ts', 'runtime/src/agent-experts.ts']) {
    const src = read(file)
    for (const m of src.matchAll(/defineTool\(\{\s*\n\s*name:\s*'([a-z_]+)'/g)) names.add(m[1])
  }
  return names
}

/** @Remote('x') 静态提取（服务实现面：backend services + runtime ontoRuntime service）。 */
function remoteMethods() {
  const methods = new Set()
  for (const file of ['backend/src/services.ts', 'runtime/src/onto-runtime-service.ts']) {
    for (const m of read(file).matchAll(/@Remote\('([A-Za-z]+)'\)/g)) methods.add(m[1])
  }
  return methods
}

/** client.ts allDescriptors 的 desc('service', 'method', ...) 静态提取。 */
function descriptorMethods() {
  const methods = new Set()
  for (const m of read('backend/src/client.ts').matchAll(/desc\('([a-zA-Z]+)',\s*'([A-Za-z]+)'/g)) {
    methods.add(m[2])
  }
  return methods
}

test('声明漂移：defineTool 注册名 ↔ ONTOOL_NAMES 全量对账（guard 不得静默跳过）', () => {
  const defined = definedToolNames()
  assert.ok(defined.size >= 30, `defineTool 名应成规模（实际 ${defined.size}）`)
  const unregistered = [...defined].filter((n) => !ONTOOL_NAMES.has(n)).sort()
  assert.deepEqual(
    unregistered,
    [],
    `以下工具已 defineTool 但未登记 ONTOOL_NAMES——guard 会静默跳过收权！${unregistered.join(', ')}`,
  )
  const stale = [...ONTOOL_NAMES].filter((n) => !defined.has(n)).sort()
  assert.deepEqual(stale, [], `ONTOOL_NAMES 中已无实现的死登记：${stale.join(', ')}`)
})

test('声明漂移：每个工具描述非空（工具描述即 prompt——空描述 = 模型盲选）', () => {
  const missing = []
  for (const file of ['runtime/src/agent-tools.ts', 'runtime/src/agent-experts.ts']) {
    const src = read(file)
    for (const m of src.matchAll(/defineTool\(\{\s*\n\s*name:\s*'([a-z_]+)',\s*\n\s*description:\s*(['"`])([\s\S]*?)\2/g)) {
      if (m[3].trim() === '') missing.push(`${file}:${m[1]}`)
    }
  }
  assert.deepEqual(missing, [], `以下工具描述为空：${missing.join(', ')}`)
})

test('声明漂移：@Remote 方法 ↔ allDescriptors 全量对账（描述符缺失 = 客户端命名空间 404）', () => {
  const remotes = remoteMethods()
  assert.ok(remotes.size >= 50, `@Remote 方法应成规模（实际 ${remotes.size}）`)
  const descriptors = descriptorMethods()
  const noDesc = [...remotes].filter((m) => !descriptors.has(m)).sort()
  assert.deepEqual(noDesc, [], `以下 @Remote 方法缺 allDescriptors 登记（wire 调用 api.X is not a function）：${noDesc.join(', ')}`)
  const noImpl = [...descriptors].filter((m) => !remotes.has(m)).sort()
  assert.deepEqual(noImpl, [], `allDescriptors 中已无实现的死描述符：${noImpl.join(', ')}`)
})
