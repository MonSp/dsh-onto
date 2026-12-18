#!/usr/bin/env node
/**
 * 模板 → 生成产物 sync（P0 ⑦）。
 *
 * 背景：core/templates/plugin/src/client/ 与 apps/{ebc,ucr,wst}/src/client/ 的
 * report.ts / styles.ts / react.ts / types.ts 是 4 份逐字拷贝（md5 同源），
 * 修一处 UI 要改四处且已发生漂移；app.ts 各 app 存在常量/注册 id 差异（实测 9+9 行，
 * 报告口径 20–28 行），绝不能盲覆盖。
 *
 * 行为：
 *  - 默认（写模式）：把模板的 SYNC_FILES 覆盖同步到三个 app，app.ts 只打印 drift 报告；
 *  - --check：不写任何文件，仅校验漂移；SYNC_FILES 任一与模板不一致 → 退出码 1（app.ts drift 只报告不判失败）；
 *  - app.ts：按行多重集比对，报告「仅模板有 / 仅 app 有」的行数，不覆盖。
 *
 * 用法：
 *   node scripts/sync-plugin-template.mjs           # 同步 SYNC_FILES + 报告 app.ts drift
 *   node scripts/sync-plugin-template.mjs --check    # 只校验（CI/验收用），有漂移退出 1
 *
 * 注：scaffold 生成链本身（plugin generate 重新产出）属 P1，本脚本不改 scaffold.test.mjs。
 */
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE_DIR = join(ROOT, 'core', 'templates', 'plugin', 'src', 'client')
const APPS = ['ebc', 'ucr', 'wst']
/** 与生成产物 md5 同源、可整文件覆盖的文件。 */
const SYNC_FILES = ['report.ts', 'styles.ts', 'react.ts', 'types.ts']
/** 各 app 存在常量/注册 id 差异：只做 drift 报告，禁止覆盖。 */
const REPORT_ONLY_FILES = ['app.ts']
/**
 * P1 批二：ui-kit 权威副本（workbench/src）→ apps `src/client/ui/`——
 * 与 scaffold 生成链同源同改写（index/helpers 落 ui/ 目录：'./react'、'./types'
 * 升一级；'./helpers'、'./i18n' 同目录不动）。app.ts 迁移（Button/EmptyState/
 * installT）按既有 drift 口径不覆盖、由镜像迁移维护。
 */
const KIT_SRC = join(ROOT, 'workbench', 'src')
const KIT_FILES = [
  ['ui-kit/tokens.ts', 'src/client/ui/tokens.ts', []],
  ['client/ui.ts', 'src/client/ui/index.ts', [
    ["from './react'", "from '../react'"],
    ["from './types'", "from '../types'"],
  ]],
  ['client/helpers.ts', 'src/client/ui/helpers.ts', [
    ["from './types'", "from '../types'"],
  ]],
  ['client/i18n.ts', 'src/client/ui/i18n.ts', []],
]
/** P3 批四：独立业务插件（手写非模板生成产物）只镜像 kit，不进 SYNC_FILES / app.ts drift。 */
const KIT_EXTRA_APPS = ['aml', 'tax']

const check = process.argv.includes('--check')

function lineCounts(text) {
  const m = new Map()
  for (const line of text.split('\n')) m.set(line, (m.get(line) ?? 0) + 1)
  return m
}

/** 行多重集差：只统计「仅一侧出现」的行数（app.ts drift 报告用，不做盲覆盖）。 */
function lineDrift(a, b) {
  const ca = lineCounts(a)
  const cb = lineCounts(b)
  let onlyTemplate = 0
  let onlyApp = 0
  for (const [line, n] of ca) {
    const d = n - (cb.get(line) ?? 0)
    if (d > 0) onlyTemplate += d
  }
  for (const [line, n] of cb) {
    const d = n - (ca.get(line) ?? 0)
    if (d > 0) onlyApp += d
  }
  return { onlyTemplate, onlyApp }
}

let failed = 0
let synced = 0

function syncKit(app) {
  // P1 批二：kit 拷贝腿（workbench 权威副本 → apps/src/client/ui/，与 scaffold 同改写）
  for (const [rel, dest, fixes] of KIT_FILES) {
    const srcPath = join(KIT_SRC, ...rel.split('/'))
    const dstPath = join(ROOT, 'apps', app, ...dest.split('/'))
    let text = readFileSync(srcPath, 'utf8')
    for (const [from, to] of fixes) {
      if (!text.includes(from)) {
        console.error(`[fatal]   kit import 改写锚缺失（${rel}）: ${from}`)
        process.exit(1)
      }
      text = text.split(from).join(to)
    }
    let dstText
    try {
      dstText = readFileSync(dstPath, 'utf8')
    } catch {
      dstText = null
    }
    if (dstText === text) {
      console.log(`[ok]      apps/${app}/${dest} 与 kit 同源`)
      continue
    }
    if (check) {
      console.log(`[drift]   apps/${app}/${dest} ≠ kit（--check 不写文件）`)
      failed++
    } else {
      mkdirSync(dirname(dstPath), { recursive: true })
      writeFileSync(dstPath, text, 'utf8')
      console.log(`[synced]  kit ${rel} → apps/${app}/${dest}`)
      synced++
    }
  }
}

for (const app of APPS) {
  const appDir = join(ROOT, 'apps', app, 'src', 'client')

  for (const file of SYNC_FILES) {
    const tpl = join(TEMPLATE_DIR, file)
    const dst = join(appDir, file)
    const tplText = readFileSync(tpl, 'utf8')
    let dstText
    try {
      dstText = readFileSync(dst, 'utf8')
    } catch {
      dstText = null
    }
    if (dstText === tplText) {
      console.log(`[ok]      apps/${app}/src/client/${file} 与模板一致`)
      continue
    }
    if (check) {
      console.log(`[drift]   apps/${app}/src/client/${file} ≠ 模板（--check 不写文件）`)
      failed++
    } else {
      copyFileSync(tpl, dst)
      console.log(`[synced]  模板 ${file} → apps/${app}/src/client/${file}`)
      synced++
    }
  }

  for (const file of REPORT_ONLY_FILES) {
    const tplText = readFileSync(join(TEMPLATE_DIR, file), 'utf8')
    let dstText
    try {
      dstText = readFileSync(join(appDir, file), 'utf8')
    } catch {
      console.log(`[missing] apps/${app}/src/client/${file} 不存在（只报告）`)
      continue
    }
    if (tplText === dstText) {
      console.log(`[ok]      apps/${app}/src/client/${file} 与模板逐字一致`)
      continue
    }
    const d = lineDrift(tplText, dstText)
    console.log(
      `[drift]   apps/${app}/src/client/${file}：仅模板 ${d.onlyTemplate} 行 / 仅 app ${d.onlyApp} 行`
      + '（常量/注册 id 差异；只报告不覆盖）',
    )
  }

  syncKit(app)
}

for (const app of KIT_EXTRA_APPS) syncKit(app)

if (check) {
  if (failed > 0) {
    console.error(`\n--check 失败：${failed} 个同源文件与模板漂移（先跑无参 sync 再提交）`)
    process.exit(1)
  }
  console.log('\n--check 通过：SYNC_FILES 与模板全部同源')
} else if (synced > 0) {
  console.log(`\n已同步 ${synced} 个文件（app.ts 未覆盖）`)
} else {
  console.log('\n无需同步：全部同源')
}
