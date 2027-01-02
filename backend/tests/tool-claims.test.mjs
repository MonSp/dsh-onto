/**
 * 声明漂移 CI（吸收清单 P0-2 二轮深比增补，check_skill_claims 模式）：
 * 工具名 ↔ ONTOOL_NAMES ↔ defineTool 注册 ↔ 描述非空、@Remote ↔ 生成产物
 * （lib/typert.remote-client.js）一致性断言——把「新工具被 guard 静默跳过」
 * 「wire 方法 404」两条历史教训机制化。
 * 静态对账源码声明面（不注册工具不起 host）；防线改动随 attack-surface 全表重放。
 * 提取用平衡括号块扫描（排版无关）：name/description 不必在首行/相邻、名字可含数字——
 * 守门测试自身的正则不得留盲区（换排版就静默逃逸恰是要防的漂移类）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { ONTOOL_NAMES } from '../dist/agent-grants.js'

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..')
const read = (p) => readFileSync(join(REPO, p), 'utf8')

/**
 * `defineTool({ ... })` 平衡括号块提取：跳过字符串字面量后按深度配对花括号——
 * 对 name/description 的位置与排版零假设。
 */
function defineToolBlocks(src) {
  const blocks = []
  let idx = src.indexOf('defineTool(')
  while (idx !== -1) {
    const open = src.indexOf('{', idx)
    if (open === -1) break
    let depth = 0
    let quote = null
    let j = open
    for (; j < src.length; j++) {
      const ch = src[j]
      if (quote !== null) {
        if (ch === '\\') { j++; continue }
        if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) break
      }
    }
    blocks.push(src.slice(open, j + 1))
    idx = src.indexOf('defineTool(', j)
  }
  return blocks
}

/** 块内深度 1 的 name/description 属性（参数表里的嵌套 name 不冒充工具名）。 */
function blockProps(block) {
  const out = {}
  let depth = 0
  let quote = null
  for (let j = 0; j < block.length; j++) {
    const ch = block[j]
    if (quote !== null) {
      if (ch === '\\') { j++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '(' || ch === '[') { depth++; continue }
    if (ch === '}' || ch === ')' || ch === ']') { depth--; continue }
    if (depth !== 1) continue
    const rest = block.slice(j)
    let m = /^name:\s*'((?:[^'\\]|\\.)*)'/.exec(rest)
    if (m !== null && out.name === undefined) {
      out.name = m[1]
      j += m[0].length - 1
      continue
    }
    m = /^description:\s*'((?:[^'\\]|\\.)*)'/.exec(rest)
    if (m !== null && out.description === undefined) {
      out.description = m[1]
      j += m[0].length - 1
    }
  }
  return out
}

const TOOL_FILES = ['runtime/src/agent-tools.ts', 'runtime/src/agent-experts.ts']

/** defineTool 注册名/描述提取（含跨 agent-tools/agent-experts 两文件，排版无关）。 */
function definedTools() {
  const out = new Map()
  const unnamed = []
  for (const file of TOOL_FILES) {
    for (const block of defineToolBlocks(read(file))) {
      const props = blockProps(block)
      if (typeof props.name === 'string' && props.name !== '') out.set(props.name, { file, description: props.description })
      else unnamed.push(file)
    }
  }
  return { tools: out, unnamed }
}

/**
 * @Remote('x') 静态提取（服务实现面：backend services + runtime ontoRuntime service）。
 * 值 = 声明类 decapitalize 后的期望命名空间（class OntoModel → ontoModel，与生成产物键同规）。
 */
function remoteMethods() {
  const methods = new Map()
  for (const file of ['backend/src/services.ts', 'runtime/src/onto-runtime-service.ts']) {
    const src = read(file)
    for (const m of src.matchAll(/@Remote\('([A-Za-z]+)'\)/g)) {
      const classes = [...src.slice(0, m.index).matchAll(/(?:export )?class (\w+) extends/g)]
      const cls = classes.length > 0 ? classes[classes.length - 1][1] : ''
      methods.set(m[1], cls === '' ? '' : cls[0].toLowerCase() + cls.slice(1))
    }
  }
  return methods
}

/**
 * 生成产物 `backend/lib/typert.remote-client.js` 的 methods 键提取（A1：产物由
 * scripts/typert-gen.mts 从 @Remote 生成，取代手写 desc() 表）：`'namespace/method': {`
 * 行锚定 + 单引号形——id/sourceLocation/描述串均无此形，不误配。method → service 集合。
 */
function descriptorMethods() {
  const methods = new Map()
  for (const m of read('backend/lib/typert.remote-client.js').matchAll(/^\s*'([A-Za-z][A-Za-z0-9]*)\/([A-Za-z][A-Za-z0-9]*)': \{$/gm)) {
    const set = methods.get(m[2]) ?? new Set()
    set.add(m[1])
    methods.set(m[2], set)
  }
  return methods
}

test('声明漂移：defineTool 注册名 ↔ ONTOOL_NAMES 全量对账（guard 不得静默跳过）', () => {
  const { tools: defined, unnamed } = definedTools()
  assert.deepEqual(unnamed, [], `defineTool 块缺 name 声明（提取盲区/声明残缺）：${unnamed.join(', ')}`)
  assert.ok(defined.size >= 30, `defineTool 名应成规模（实际 ${defined.size}）`)
  const unregistered = [...defined.keys()].filter((n) => !ONTOOL_NAMES.has(n)).sort()
  assert.deepEqual(
    unregistered,
    [],
    `以下工具已 defineTool 但未登记 ONTOOL_NAMES——guard 会静默跳过收权！${unregistered.join(', ')}`,
  )
  const stale = [...ONTOOL_NAMES].filter((n) => !defined.has(n)).sort()
  assert.deepEqual(stale, [], `ONTOOL_NAMES 中已无实现的死登记：${stale.join(', ')}`)
})

test('声明漂移：每个工具描述非空（工具描述即 prompt——空描述 = 模型盲选）', () => {
  const { tools } = definedTools()
  const missing = [...tools.entries()]
    .filter(([, v]) => typeof v.description !== 'string' || v.description.trim() === '')
    .map(([n]) => n)
    .sort()
  assert.deepEqual(missing, [], `以下工具描述为空：${missing.join(', ')}`)
})

test('声明漂移：@Remote 方法 ↔ 生成产物全量对账（描述符缺失/挂错命名空间 = 客户端 404）', () => {
  const remotes = remoteMethods()
  assert.ok(remotes.size >= 50, `@Remote 方法应成规模（实际 ${remotes.size}）`)
  const descriptors = descriptorMethods()
  assert.ok(descriptors.size >= 50, `生成产物 methods 应成规模（实际 ${descriptors.size}——产物缺失/解析盲区？重跑 pnpm run typert:gen）`)
  const noDesc = [...remotes.keys()].filter((m) => !descriptors.has(m)).sort()
  assert.deepEqual(noDesc, [], `以下 @Remote 方法缺生成产物登记（wire 调用 api.X is not a function）：${noDesc.join(', ')}`)
  const noImpl = [...descriptors.keys()].filter((m) => !remotes.has(m)).sort()
  assert.deepEqual(noImpl, [], `生成产物中已无实现的死描述符（typert:gen 未重跑？）：${noImpl.join(', ')}`)
  // 挂错命名空间同样 404：产物键的 namespace 须与 @Remote 声明类 decapitalize 一致
  const wrongNs = [...remotes.entries()]
    .filter(([m, ns]) => ns !== '' && !(descriptors.get(m) ?? new Set()).has(ns))
    .map(([m, ns]) => `${m}（声明于 ${ns}）`)
    .sort()
  assert.deepEqual(wrongNs, [], `以下 @Remote 方法的生成产物命名空间与声明类不一致（api.X is not a function）：${wrongNs.join(', ')}`)
})
