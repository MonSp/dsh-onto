#!/usr/bin/env node
/**
 * 零依赖格式门禁（P3 批五引入，配合根 .editorconfig）。
 *
 * 规则（对 git 跟踪 + 未跟踪未忽略的文本文件）：
 *  - 换行为 LF（不含 CR）
 *  - UTF-8 无 BOM
 *  - 文件以换行结尾（非空文件）
 *  - 非 Markdown 文件：无行尾空白、无 Tab 缩进
 *
 * 存量遗留按 scripts/format-baseline.json 放行，采用「只减不增」棘轮：
 *  - CRLF 按 \r 出现次数计数、行尾空白按行尾空白行数计数：基线外文件/新增违规或计数超基线 -> 失败；
 *    计数下降仅提示（可顺手收紧基线）；基线里的 crlf/trailingWhitespace 是「文件 -> 计数」映射；
 *  - BOM / 缺尾换行是二值状态（有或无），按文件级白名单放行：遗留文件维持现状，
 *    新文件出现即失败（遗留文件无法再「新增」第二个 BOM 或叠加缺失尾换行）。
 *
 * 用法：node scripts/format-check.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const baseline = JSON.parse(readFileSync(join(ROOT, 'scripts', 'format-baseline.json'), 'utf8'))

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx',
  '.json', '.yaml', '.yml', '.css', '.html', '.md', '.ps1', '.txt',
])
const DOT_TEXT = new Set(['.gitignore', '.gitattributes', '.editorconfig'])

function isTextFile(rel) {
  const b = basename(rel)
  if (DOT_TEXT.has(b) || b.startsWith('.env')) return true
  return TEXT_EXT.has(extname(rel).toLowerCase())
}

function listFiles() {
  let out
  try {
    out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (err) {
    console.error(`[format-check] git ls-files 失败（需在 git 检出中运行）: ${err.message}`)
    process.exit(2)
  }
  return out
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => {
      const abs = join(ROOT, f)
      return existsSync(abs) && statSync(abs).isFile()
    })
}

const legacyCrlf = new Map(Object.entries(baseline.crlf))
const legacyBom = new Set(baseline.bom)
const legacyNoEol = new Set(baseline.noFinalNewline)
const legacyTrailing = new Map(Object.entries(baseline.trailingWhitespace))

const failures = []
const fail = (file, msg) => failures.push(`${file}: ${msg}`)

const all = listFiles().filter(isTextFile)

for (const rel of all) {
  const buf = readFileSync(join(ROOT, rel))
  if (buf.length === 0) continue

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf && !legacyBom.has(rel)) {
    fail(rel, '含 UTF-8 BOM（规范要求无 BOM utf-8）')
  }

  const text = buf.toString('utf8')
  const crCount = (text.match(/\r/g) || []).length
  const allowedCr = legacyCrlf.get(rel) ?? 0
  if (crCount > allowedCr) {
    fail(rel, `含 CR/CRLF ${crCount} 处，超出基线 ${allowedCr}（规范要求 LF）`)
  } else if (allowedCr > 0 && crCount < allowedCr) {
    console.log(`[format-check] 提示：${rel} CR/CRLF 已降至 ${crCount}（基线 ${allowedCr}），可顺手清理基线`)
  }
  if (!text.endsWith('\n') && !legacyNoEol.has(rel)) {
    fail(rel, '缺少文件末尾换行')
  }

  if (/\.md$/i.test(rel)) continue

  let trailing = 0
  const sampleLines = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (/[ \t]+$/.test(line)) {
      trailing++
      if (sampleLines.length < 5) sampleLines.push(i + 1)
    }
  }
  const allowed = legacyTrailing.get(rel) ?? 0
  if (trailing > allowed) {
    fail(
      rel,
      `行尾空白 ${trailing} 处，超出基线 ${allowed}（行 ${sampleLines.join(', ')}）`,
    )
  } else if (allowed > 0 && trailing < allowed) {
    console.log(`[format-check] 提示：${rel} 行尾空白已降至 ${trailing}（基线 ${allowed}），可顺手清理基线`)
  }

  if (/^\t/m.test(text)) {
    fail(rel, '使用 Tab 缩进（规范要求 2 空格）')
  }
}

if (failures.length > 0) {
  for (const line of failures) console.error(`[format-check] FAIL  ${line}`)
  console.error(`[format-check] FAILED: ${failures.length} 处格式违规（扫描 ${all.length} 个文本文件）`)
  process.exit(1)
}

console.log(
  `[format-check] PASS（扫描 ${all.length} 个文本文件；遗留基线放行：CRLF ${legacyCrlf.size} 文件 / BOM ${legacyBom.size} 文件 / 缺尾换行 ${legacyNoEol.size} 文件 / 行尾空白 ${legacyTrailing.size} 文件，计数棘轮只减不增）`,
)
