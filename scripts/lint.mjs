#!/usr/bin/env node
/**
 * 零依赖静态红线/规范门禁（P3 批五 lint 引入）。
 *
 * 校验项：
 *  1. formBy 归零（UI/模板源码，去注释/字符串后）
 *  2. window.confirm / window.alert / window.prompt 及裸 confirm(/alert(/prompt( 原生弹窗调用归零
 *     （去注释/字符串后，排除成员访问与方法简写定义 `confirm() {` 误报）
 *  3. 禁语归零：包定义（packages/<name>/<version>/o3-scenarios 下 yaml 的 forbiddenPhrases）不得出现于
 *     UI locale 词典（含 core/templates/plugin/src/client/locale.ts）与客户端源码
 *     （仅豁免 workbench/src/client/panels/model.ts:730 的表单 placeholder 样例，锚点漂移即失败）
 *  4. locale 成对：workbench、各 apps 与模板的 zh/en 词典键集合一致、无重复键
 *  5. 硬编码中文棘轮：客户端源码（含 workbench/src/ui-kit；去注释/去 locale.ts）中文字面量
 *     条数总数 <= scripts/lint-baseline.json 基线（按条数计、只减不增）
 *  6. E2E 契约锚点下限：data-e2e >= 15、ow-sel >= 5（workbench/src）、
 *     tests/browser-e2e/journeys/07-workbench-gov.mjs c.expect >= 42
 *  7. --typecheck：九个包逐一 tsc --noEmit（串行；需各包已 pnpm install）
 *
 * 用法：
 *   node scripts/lint.mjs               # 静态扫描（零依赖，CI lint job 可直接跑）
 *   node scripts/lint.mjs --typecheck   # 另逐包 tsc --noEmit
 *   node scripts/lint.mjs --self-test   # 只跑内建规则样例自测（原生弹窗规则）
 *
 * 退出码 0 = 全过；1 = 有违规。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TYPECHECK = process.argv.includes('--typecheck')

const UI_SRC_DIRS = [
  join(ROOT, 'workbench', 'src'),
  ...['aml', 'ebc', 'tax', 'ucr', 'wst'].map((a) => join(ROOT, 'apps', a, 'src')),
  join(ROOT, 'core', 'templates', 'plugin', 'src'),
]
const CLIENT_DIRS = [
  join(ROOT, 'workbench', 'src', 'client'),
  join(ROOT, 'workbench', 'src', 'ui-kit'),
  ...['aml', 'ebc', 'tax', 'ucr', 'wst'].map((a) => join(ROOT, 'apps', a, 'src', 'client')),
  join(ROOT, 'core', 'templates', 'plugin', 'src', 'client'),
]
const LOCALE_FILES = [
  join(ROOT, 'workbench', 'src', 'client', 'locale.ts'),
  ...['aml', 'ebc', 'tax', 'ucr', 'wst'].map((a) => join(ROOT, 'apps', a, 'src', 'client', 'locale.ts')),
  join(ROOT, 'core', 'templates', 'plugin', 'src', 'client', 'locale.ts'),
]
const FORM_PLACEHOLDER = "'认定洗钱\\n确定为地下钱庄'"
const FORM_PLACEHOLDER_FILE = join(ROOT, 'workbench', 'src', 'client', 'panels', 'model.ts')
const FORM_PLACEHOLDER_LINE = 730
const LINT_BASELINE = JSON.parse(readFileSync(join(ROOT, 'scripts', 'lint-baseline.json'), 'utf8'))

const failures = []
const summary = {}

const rel = (p) => p.slice(ROOT.length + 1).replace(/\\/g, '/')
const lineOf = (text, index) => text.slice(0, index).split('\n').length

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, exts, out)
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p)
  }
  return out
}

const REGEX_PREV_CHARS = '([{=,:;!&|?+-*%^~<>'
const REGEX_PREV_WORDS = new Set([
  'return', 'case', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'else', 'do', 'yield', 'await',
])

/**
 * 轻量 JS/TS 扫描器：去除注释，并可选回调每个字符串/模板字面量（保留行号）。
 * 处理正则字面量（如 /"/g）避免把正则内引号误判成字符串起始。
 * opts.blankStrings=true 时把字符串内容替换为空格（保留引号与换行，长度/行号不变），
 * 供「去注释且去字符串」的调用点扫描（避免文案/正则里的关键词误报）。
 */
function scanSource(src, onString, opts = {}) {
  const blankStrings = opts.blankStrings === true
  let out = ''
  let i = 0
  const n = src.length
  let line = 1
  let prevSig = ''
  let prevWord = ''
  const allowsRegex = () =>
    prevSig === '' || REGEX_PREV_CHARS.includes(prevSig) || REGEX_PREV_WORDS.has(prevWord)

  while (i < n) {
    const c = src[i]
    const d = src[i + 1]

    if (c === '\n') {
      out += c
      line++
      i++
      continue
    }

    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        out += ' '
        i++
      }
      continue
    }

    if (c === '/' && d === '*') {
      out += '  '
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') {
          out += '\n'
          line++
        } else {
          out += ' '
        }
        i++
      }
      if (i < n) {
        out += '  '
        i += 2
      }
      continue
    }

    if (c === '/' && allowsRegex()) {
      out += c
      i++
      let inClass = false
      while (i < n) {
        const ch = src[i]
        if (ch === '\\') {
          out += ch + (src[i + 1] ?? '')
          i += 2
          continue
        }
        if (ch === '\n') {
          line++
          out += ch
          i++
          break
        }
        if (ch === '[') inClass = true
        else if (ch === ']') inClass = false
        out += ch
        i++
        if (ch === '/' && !inClass) break
      }
      while (i < n && /[a-z]/i.test(src[i])) {
        out += src[i]
        i++
      }
      prevSig = '/'
      prevWord = ''
      continue
    }

    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      const startLine = line
      let buf = ''
      out += c
      i++
      while (i < n) {
        const ch = src[i]
        if (ch === '\\') {
          const nx = src[i + 1] ?? ''
          buf += nx
          if (nx === '\n') line++
          out += blankStrings ? ' ' + (nx === '\n' ? '\n' : ' ') : ch + nx
          i += 2
          continue
        }
        if (ch === quote) {
          out += ch
          i++
          break
        }
        if (ch === '\n') line++
        buf += ch
        out += blankStrings ? (ch === '\n' ? '\n' : ' ') : ch
        i++
      }
      if (onString) onString(buf, startLine)
      prevSig = quote
      prevWord = ''
      continue
    }

    if (/[A-Za-z0-9_$]/.test(c)) {
      let word = ''
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) {
        word += src[i]
        i++
      }
      out += word
      prevSig = word[word.length - 1]
      prevWord = word
      continue
    }

    out += c
    if (!/\s/.test(c)) {
      prevSig = c
      prevWord = ''
    }
    i++
  }
  return out
}

function check(name, fn) {
  const before = failures.length
  let detail = ''
  try {
    detail = fn() ?? ''
  } catch (err) {
    failures.push(`${name}: 检查执行异常: ${err.message}`)
  }
  if (failures.length === before) {
    console.log(`[lint] ok   ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    console.log(`[lint] FAIL ${name}（${failures.length - before} 项）`)
  }
}

const uiSourceFiles = [...new Set(UI_SRC_DIRS.flatMap((d) => walk(d, ['.ts', '.tsx'])))].sort()
const clientSourceFiles = [...new Set(CLIENT_DIRS.flatMap((d) => walk(d, ['.ts', '.tsx'])))].sort()

/**
 * 原生弹窗调用匹配（输入须为已去注释/去字符串的 code）：
 *  - 命中：裸 `confirm(` / `alert(` / `prompt(` 与 `window.confirm(` 等（排除 `foo.confirm(` 成员访问）；
 *  - 豁免：零参方法简写定义形态 `confirm() {`（`(` 后为 `)` + 水平空白 + `{`），避免对象/类方法定义被误判。
 */
function findNativeDialogCalls(code) {
  const re = /(?<![\w$.])(?:window\s*(?:\.|\?\.)\s*)?(confirm|alert|prompt)\s*\(/g
  const out = []
  let m
  while ((m = re.exec(code))) {
    if (/^[ \t]*\)[ \t]*\{/.test(code.slice(re.lastIndex))) continue
    out.push({ index: m.index, name: m[1] })
  }
  return out
}

/** 原生弹窗规则样例自测：返回 { ok, failed }（不直接写 failures，由调用方作为独立 check/模式判定）。 */
const NATIVE_DIALOG_SELF_TEST_CASES = [
  ['{ confirm() { return true } }', 0],
  ['class A { alert() { return 1 } }', 0],
  ['function prompt() { return "" }', 0],
  ["if (confirm('x')) {}", 1],
  ['window.alert(1)', 1],
  ['window.confirm()', 1],
  ["prompt('q')", 1],
  ['if (confirm()) { run() }', 1],
  ['foo.confirm(1)', 0],
]

function runNativeDialogSelfTest(verbose) {
  const failed = []
  for (const [src, expected] of NATIVE_DIALOG_SELF_TEST_CASES) {
    const got = findNativeDialogCalls(scanSource(src, null, { blankStrings: true })).length
    const ok = got === expected
    if (!ok) failed.push(`lint 自测失败 nativeDialog：${JSON.stringify(src)} 期望 ${expected} 实际 ${got}`)
    if (verbose) {
      console.log(`[lint] self-test nativeDialog ${ok ? 'ok  ' : 'FAIL'} ${JSON.stringify(src)} → ${got}（期望 ${expected}）`)
    }
  }
  if (verbose) {
    console.log(`[lint] self-test nativeDialog: ${NATIVE_DIALOG_SELF_TEST_CASES.length - failed.length}/${NATIVE_DIALOG_SELF_TEST_CASES.length} ok`)
  }
  return { ok: failed.length === 0, failed }
}

if (process.argv.includes('--self-test')) {
  process.exit(runNativeDialogSelfTest(true).ok ? 0 : 1)
}

// 独立 check 项：自测失败只影响本项判定（不污染后续 check 的 before 计数），末尾汇总 FAILED + exit 1
check('内建规则自测（nativeDialog）', () => {
  const r = runNativeDialogSelfTest(false)
  for (const f of r.failed) failures.push(f)
  if (!r.ok) return
  return `${NATIVE_DIALOG_SELF_TEST_CASES.length}/${NATIVE_DIALOG_SELF_TEST_CASES.length} 样例通过`
})

check('formBy 归零', () => {
  let count = 0
  for (const f of uiSourceFiles) {
    const code = scanSource(readFileSync(f, 'utf8'), null, { blankStrings: true })
    const re = /\bformBy\b/g
    let m
    while ((m = re.exec(code))) {
      count++
      failures.push(`formBy: ${rel(f)}:${lineOf(code, m.index)}`)
    }
  }
  summary.formBy = count
  if (count > 0) return
  return `0（去注释/字符串扫描 ${uiSourceFiles.length} 文件）`
})

check('原生弹窗 window.confirm/alert/prompt 及裸调用归零', () => {
  let count = 0
  for (const f of uiSourceFiles) {
    const code = scanSource(readFileSync(f, 'utf8'), null, { blankStrings: true })
    for (const m of findNativeDialogCalls(code)) {
      count++
      failures.push(`${m.name}: ${rel(f)}:${lineOf(code, m.index)}`)
    }
  }
  summary.nativeDialog = count
  if (count > 0) return
  return `0（去注释/字符串，含裸调用；扫描 ${uiSourceFiles.length} 文件）`
})

function parseForbiddenPhrasesFromYaml(text) {
  const out = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const inline = lines[i].match(/^\s*forbiddenPhrases:\s*\[(.*)\]\s*$/)
    if (inline) {
      for (const part of inline[1].split(',')) {
        const v = part.trim().replace(/^['"]|['"]$/g, '')
        if (v) out.push(v)
      }
      continue
    }
    const block = lines[i].match(/^(\s*)forbiddenPhrases:\s*$/)
    if (block) {
      const indent = block[1].length
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]
        if (!l.trim() || /^\s*#/.test(l)) continue
        const ind = (l.match(/^\s*/) || [''])[0].length
        const m = l.match(/^\s*-\s*(.+?)\s*$/)
        if (m && ind >= indent) {
          out.push(m[1].replace(/^['"]|['"]$/g, ''))
          continue
        }
        if (ind <= indent) break
      }
    }
  }
  return out
}

function collectForbiddenPhrases() {
  const phrases = new Set()
  const yamls = walk(join(ROOT, 'packages'), ['.yaml']).filter((f) =>
    rel(f).includes('/o3-scenarios/'),
  )
  for (const f of yamls) {
    for (const p of parseForbiddenPhrasesFromYaml(readFileSync(f, 'utf8'))) phrases.add(p)
  }
  return [...phrases].sort()
}

check('禁语零命中（locale 词典 + 客户端源码）', () => {
  const phrases = collectForbiddenPhrases()
  if (phrases.length === 0) {
    failures.push('禁语短语解析为空（packages/*/*/o3-scenarios/*.yaml 未读到 forbiddenPhrases）')
    return
  }
  let hits = 0
  for (const f of LOCALE_FILES) {
    const src = readFileSync(f, 'utf8')
    for (const phrase of phrases) {
      let idx = src.indexOf(phrase)
      while (idx !== -1) {
        hits++
        failures.push(`禁语「${phrase}」@ ${rel(f)}:${lineOf(src, idx)}`)
        idx = src.indexOf(phrase, idx + phrase.length)
      }
    }
  }
  for (const f of uiSourceFiles) {
    if (/locale\.ts$/.test(f)) continue
    let src = readFileSync(f, 'utf8')
    if (f === FORM_PLACEHOLDER_FILE) {
      const idx = src.indexOf(FORM_PLACEHOLDER)
      const occurrences = src.split(FORM_PLACEHOLDER).length - 1
      const atLine = idx === -1 ? 0 : lineOf(src, idx)
      if (occurrences !== 1 || atLine !== FORM_PLACEHOLDER_LINE) {
        failures.push(
          `FORM_PLACEHOLDER 豁免锚点漂移：${rel(f)} 需恰 1 处且位于第 ${FORM_PLACEHOLDER_LINE} 行` +
            `（实际 ${occurrences} 处，首处第 ${atLine} 行）`,
        )
      } else {
        src = src.slice(0, idx) + "''" + src.slice(idx + FORM_PLACEHOLDER.length)
      }
    }
    const code = scanSource(src)
    for (const phrase of phrases) {
      let idx = code.indexOf(phrase)
      while (idx !== -1) {
        hits++
        failures.push(`禁语「${phrase}」@ ${rel(f)}:${lineOf(code, idx)}`)
        idx = code.indexOf(phrase, idx + phrase.length)
      }
    }
  }
  summary.forbiddenHits = hits
  if (hits > 0) return
  return `0（短语 ${phrases.length} 条 × 词典 ${LOCALE_FILES.length} + 源码 ${uiSourceFiles.length} 文件；禁用词豁免限 model.ts:${FORM_PLACEHOLDER_LINE}）`
})

function parseLocaleKeys(src, marker) {
  const start = src.indexOf(marker)
  if (start === -1) throw new Error(`缺 ${marker}`)
  const eq = src.indexOf('=', start)
  const brace = src.indexOf('{', eq)
  if (eq === -1 || brace === -1) throw new Error(`无法定位 ${marker} 对象`)
  const keys = []
  let i = brace + 1
  let depth = 1
  const n = src.length
  while (i < n && depth > 0) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && d === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c
      let j = i + 1
      let content = ''
      while (j < n) {
        const ch = src[j]
        if (ch === '\\') {
          content += src[j + 1] ?? ''
          j += 2
          continue
        }
        if (ch === q) break
        content += ch
        j++
      }
      let k = j + 1
      while (k < n && /\s/.test(src[k])) k++
      if (depth === 1 && src[k] === ':') keys.push(content)
      i = j + 1
      continue
    }
    if (c === '{') {
      depth++
      i++
      continue
    }
    if (c === '}') {
      depth--
      i++
      continue
    }
    if (depth === 1 && /[A-Za-z_$]/.test(c)) {
      let j = i
      let word = ''
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) {
        word += src[j]
        j++
      }
      let k = j
      while (k < n && /\s/.test(src[k])) k++
      if (src[k] === ':') keys.push(word)
      i = j
      continue
    }
    i++
  }
  return keys
}

check('locale zh/en 成对', () => {
  const parts = []
  const dups = (keys) => keys.filter((k, idx) => keys.indexOf(k) !== idx)
  for (const f of LOCALE_FILES) {
    const src = readFileSync(f, 'utf8')
    const zh = parseLocaleKeys(src, 'export const zh')
    const en = parseLocaleKeys(src, 'export const en')
    if (zh.length === 0 || en.length === 0) {
      failures.push(`locale 解析为空: ${rel(f)}（zh=${zh.length} en=${en.length}）`)
      continue
    }
    for (const k of new Set(dups(zh))) failures.push(`locale zh 重复键「${k}」@ ${rel(f)}`)
    for (const k of new Set(dups(en))) failures.push(`locale en 重复键「${k}」@ ${rel(f)}`)
    const zs = new Set(zh)
    const es = new Set(en)
    const onlyZh = [...zs].filter((k) => !es.has(k))
    const onlyEn = [...es].filter((k) => !zs.has(k))
    if (onlyZh.length || onlyEn.length) {
      failures.push(
        `locale 不成对 ${rel(f)}: 仅 zh=${onlyZh.join(',') || '无'}；仅 en=${onlyEn.join(',') || '无'}`,
      )
    }
    const tag = rel(f).replace(/\/src\/client\/locale\.ts$/, '') || 'workbench'
    parts.push(`${tag} ${zh.length}/${en.length}`)
    if (f === LOCALE_FILES[0]) summary.workbenchLocale = `${zh.length}/${en.length}`
  }
  return parts.join('，')
})

check('硬编码中文棘轮（中文字面量 <= scripts/lint-baseline.json）', () => {
  const baseline = LINT_BASELINE.hardcodedZh
  const limit = baseline && baseline.total
  if (!Number.isInteger(limit) || limit < 0) {
    failures.push('scripts/lint-baseline.json 缺少合法的 hardcodedZh.total 基线')
    return
  }
  let total = 0
  const perFile = []
  for (const f of clientSourceFiles) {
    if (/locale\.ts$/.test(f)) continue
    let count = 0
    scanSource(readFileSync(f, 'utf8'), (text) => {
      if (/[\u4e00-\u9fff]/.test(text)) count++
    })
    if (count > 0) {
      perFile.push(`${rel(f)}=${count}`)
      total += count
    }
  }
  summary.hardcodedZh = `${total}/${limit}`
  if (total > limit) {
    failures.push(
      `硬编码中文 ${total} 处超过基线 ${limit}（scripts/lint-baseline.json；新增 UI 文案请入 locale，zh/en 成对）：` +
        perFile.join(', '),
    )
    return
  }
  const slack = limit > total ? `，可下调 ${limit - total}` : ''
  return `${total}/${limit}（只减不增；${perFile.length} 文件${slack}）`
})

check('E2E 契约锚点下限', () => {
  const wbFiles = walk(join(ROOT, 'workbench', 'src'), ['.ts', '.tsx'])
  let dataE2e = 0
  let owSel = 0
  for (const f of wbFiles) {
    const src = readFileSync(f, 'utf8')
    dataE2e += src.split('data-e2e').length - 1
    owSel += src.split('ow-sel').length - 1
  }
  const j07 = join(ROOT, 'tests', 'browser-e2e', 'journeys', '07-workbench-gov.mjs')
  const j07Count = existsSync(j07)
    ? (readFileSync(j07, 'utf8').match(/\bc\.expect\s*\(/g) || []).length
    : 0
  summary.anchors = `data-e2e=${dataE2e} ow-sel=${owSel} j07.c.expect=${j07Count}`
  if (dataE2e < 15) failures.push(`workbench data-e2e 锚点 ${dataE2e} < 15`)
  if (owSel < 5) failures.push(`workbench ow-sel 锚点 ${owSel} < 5`)
  if (j07Count < 42) failures.push(`07-workbench-gov.mjs c.expect ${j07Count} < 42`)
  return summary.anchors
})

if (TYPECHECK) {
  const pkgs = ['core', 'runtime', 'backend', 'workbench', 'apps/aml', 'apps/ebc', 'apps/tax', 'apps/ucr', 'apps/wst']
  for (const pkg of pkgs) {
    const before = failures.length
    const dir = join(ROOT, ...pkg.split('/'))
    const tsc = join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
    if (!existsSync(tsc)) {
      failures.push(`typecheck ${pkg}: 缺 ${rel(tsc)}（请先在该包执行 pnpm install）`)
    } else {
      const res = spawnSync(process.execPath, [tsc, '--noEmit', '-p', 'tsconfig.json'], {
        cwd: dir,
        stdio: 'inherit',
      })
      if (res.status !== 0) failures.push(`typecheck ${pkg}: tsc --noEmit 退出码 ${res.status}`)
    }
    console.log(
      `${failures.length === before ? '[lint] ok  ' : '[lint] FAIL'} typecheck:${pkg}`,
    )
  }
}

if (failures.length > 0) {
  for (const line of failures) console.error(`[lint] FAIL  ${line}`)
  console.error(`[lint] FAILED（${failures.length} 项违规）`)
  process.exit(1)
}

console.log(
  `[lint] PASS — formBy=${summary.formBy} forbiddenHits=${summary.forbiddenHits} ` +
    `nativeDialog=${summary.nativeDialog} locale(workbench)=${summary.workbenchLocale} ` +
    `hardcodedZh=${summary.hardcodedZh} ${summary.anchors}${TYPECHECK ? ' typecheck=9/9' : ''}`,
)
