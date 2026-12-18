#!/usr/bin/env node
/**
 * 构建互斥锁 + 单包受保护构建入口（P3 批五 并发构建防护）。
 *
 * 背景：core/runtime/backend 的 tsc 构建并发执行会互踩 dist（SyntaxError），
 * 历史验证阶梯只有文字提醒「串行执行」。本模块提供仓库级互斥锁 `.build-lock`：
 *  - 原子独占创建（open 'wx'），内容含 pid / host / user / startedAt / command / token；
 *  - 锁已存在时打印持有者信息并退出，绝不自动删除他人的锁；
 *  - 疑似陈旧（>30 分钟）只提示「核验持有进程后手动删除」，仍不自动清理；
 *  - 释放前核对 token，避免误删被替换的锁；进程退出/信号时尽力释放。
 *
 * 用法：
 *   node scripts/build-guard.mjs <pkg> <script>   # 例如 node scripts/build-guard.mjs backend build
 *   或由 scripts/verify-serial.mjs 复用 acquireBuildLock/releaseBuildLock 锁住整个串行矩阵。
 */
import { closeSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const LOCK_PATH = join(ROOT, '.build-lock')
const STALE_HINT_MS = 30 * 60 * 1000

/** 九个独立安装/构建的包（顺序即串行构建的依赖顺序）。 */
export const PACKAGE_DIRS = {
  core: 'core',
  runtime: 'runtime',
  backend: 'backend',
  workbench: 'workbench',
  aml: 'apps/aml',
  ebc: 'apps/ebc',
  tax: 'apps/tax',
  ucr: 'apps/ucr',
  wst: 'apps/wst',
}

function currentUser() {
  try {
    return userInfo().username
  } catch {
    return process.env.USER || process.env.USERNAME || 'unknown'
  }
}

export function acquireBuildLock(command) {
  const lock = {
    pid: process.pid,
    host: hostname(),
    user: currentUser(),
    startedAt: new Date().toISOString(),
    command,
    cwd: process.cwd(),
    token: `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
  }
  let fd
  try {
    fd = openSync(LOCK_PATH, 'wx')
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      let holder = null
      let raw = ''
      try {
        raw = readFileSync(LOCK_PATH, 'utf8')
        holder = JSON.parse(raw)
      } catch {
        // 锁内容不可解析（半写/损坏）：按占用处理，不自动删
      }
      const lines = [
        '[build-lock] 构建锁已被占用（另一个构建/验证进程正在运行）：',
        `  lock: ${LOCK_PATH}`,
      ]
      if (holder) {
        const age = Date.now() - Date.parse(holder.startedAt || '')
        const ageText = Number.isFinite(age) ? `已持续 ${Math.round(age / 1000)}s` : '时长为未知'
        lines.push(
          `  holder: pid=${holder.pid} host=${holder.host} user=${holder.user} startedAt=${holder.startedAt}（${ageText}）`,
        )
        lines.push(`  command: ${holder.command} (cwd=${holder.cwd})`)
        if (Number.isFinite(age) && age > STALE_HINT_MS) {
          lines.push('  该锁已超过 30 分钟，疑似陈旧锁：请先核验持有进程是否仍在运行。')
        }
      } else {
        lines.push(`  锁内容不可解析: ${JSON.stringify(raw.slice(0, 200))}`)
      }
      lines.push('  若确认持有进程已退出（异常中断/断电残留），请人工核验后手动删除 .build-lock 再重试；')
      lines.push('  本脚本不会自动删除他人的锁。')
      const e = new Error(lines.join('\n'))
      e.code = 'BUILD_LOCKED'
      throw e
    }
    throw err
  }
  try {
    writeSync(fd, JSON.stringify(lock, null, 2) + '\n')
    closeSync(fd)
    return lock
  } catch (err) {
    // 写入/关闭失败：清理自己刚以 wx 创建的空/半截锁，避免遗留假占用
    try {
      closeSync(fd)
    } catch {
      // fd 可能已关闭或关闭失败，忽略
    }
    try {
      unlinkSync(LOCK_PATH)
    } catch {
      // best-effort；unlink 失败不掩盖原始错误
    }
    throw err
  }
}

export function releaseBuildLock(lock) {
  if (!lock) return
  try {
    const cur = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
    if (cur && cur.token === lock.token) {
      unlinkSync(LOCK_PATH)
    } else {
      console.error('[build-lock] 锁文件 token 不匹配（可能已被替换），保留不删：' + LOCK_PATH)
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.error(`[build-lock] 释放锁失败: ${err.message}`)
    }
  }
}

function sameRealPath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  sameRealPath(fileURLToPath(import.meta.url), resolve(process.argv[1]))

if (isMain) {
  const [pkg, script] = process.argv.slice(2)
  if (!pkg || !script || !PACKAGE_DIRS[pkg] || !/^[A-Za-z0-9:_-]+$/.test(script)) {
    console.error(
      '用法: node scripts/build-guard.mjs <pkg> <script>\n  pkg: ' +
        Object.keys(PACKAGE_DIRS).join(' | ') +
        '\n  script: 包内 package.json scripts 名（如 build / test）',
    )
    process.exit(2)
  }
  const dir = join(ROOT, PACKAGE_DIRS[pkg])
  let lock
  try {
    lock = acquireBuildLock(`${pkg}:${script} (pnpm run ${script})`)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  const release = () => {
    if (lock) {
      releaseBuildLock(lock)
      lock = null
    }
  }
  process.on('exit', release)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      release()
      process.exit(130)
    })
  }
  console.log(`[build-guard] ${pkg} -> pnpm run ${script}`)
  const res = spawnSync(`pnpm run ${script}`, {
    cwd: dir,
    stdio: 'inherit',
    shell: true,
  })
  release()
  process.exit(res.status ?? 1)
}
