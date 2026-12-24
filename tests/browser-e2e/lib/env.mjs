/**
 * 浏览器 E2E 测试链 —— 环境生命周期层。
 *
 * 职责：生成插件（plugin generate → build → test）→ 宿主起停（含 token 发现）→
 * mock 依赖检查 → 收尾完整性守卫（deepseek-harness 只读铁律：测试不得穿透 junction 误删）。
 * Windows 运维口径来自项目记忆：node 用 D:\nvm\v24.22.1（harness boot 指纹校验拒 MIMO_NODE），
 * pnpm 用 deepseek-harness/node_modules/.bin，宿主命令 = node --import tsx/esm apps/cli/src/bin.ts。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, lstatSync, unlinkSync, openSync, cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = join(HERE, '..', '..', '..')
export const HARNESS_DIR = join(REPO_ROOT, '..', 'deepseek-harness')
export const NODE_EXE = 'D:\\nvm\\v24.22.1\\node.exe'
export const PNPM = join(HARNESS_DIR, 'node_modules', '.bin', 'pnpm.CMD')
export const OUT_DIR = join(REPO_ROOT, 'tests', 'browser-e2e', '.out')

const PATH_PREFIX = `D:\\nvm\\v24.22.1;${join(HARNESS_DIR, 'node_modules', '.bin')}`

/** 宿主冷启动等待上限（默认 120s；可用环境变量 DSH_E2E_START_TIMEOUT_MS 覆盖，非法值回退默认）。 */
export const START_TIMEOUT_MS = (() => {
  const raw = process.env.DSH_E2E_START_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return 120000
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 120000
})()

function sh(cmd, args, opts = {}) {
  // .CMD/.BAT 不能裸 spawn（Windows）——经 cmd /c 执行
  const isCmd = /\.(cmd|bat)$/i.test(cmd)
  const r = spawnSync(
    isCmd ? 'cmd.exe' : cmd,
    isCmd ? ['/d', '/c', cmd, ...args] : args,
    {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      env: { ...process.env, PATH: `${PATH_PREFIX};${process.env.PATH}` },
      ...opts,
    },
  )
  if (r.error && r.status === null) {
    return { status: -1, stdout: '', stderr: `spawn 失败：${r.error.message}` }
  }
  return r
}

/** 宿主进程发现：netstat -ano 找端口监听 pid。 */
export function findHostPid(port) {
  const r = sh('netstat', ['-ano', '-p', 'tcp'])
  for (const line of (r.stdout ?? '').split(/\r?\n/)) {
    const m = line.match(new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+:\\S+\\s+LISTENING\\s+(\\d+)`))
    if (m) return Number(m[1])
  }
  return null
}

/** 端口是否空闲（用于等待释放/占用）。 */
export function portFree(port) {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

export async function waitPortFree(port, timeoutMs = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (findHostPid(port) === null && (await portFree(port))) return true
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

export async function waitPortListen(port, timeoutMs = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (findHostPid(port) !== null) return true
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

/** 停宿主（阶梯口径：重启前先杀旧监听）。 */
export async function stopHost(port) {
  const pid = findHostPid(port)
  if (pid !== null) {
    sh('taskkill', ['/PID', String(pid), '/F', '/T'])
    await waitPortFree(port)
  }
  return pid
}

/** 从宿主 stdout 日志取 token（dsh web: http://127.0.0.1:PORT/?token=XXX）。 */
export function readToken(logFile) {
  if (!existsSync(logFile)) return null
  const m = readFileSync(logFile, 'utf8').match(/\?token=([A-Za-z0-9_\-]+)/)
  return m ? m[1] : null
}

/**
 * 启动 dsh 宿主（detached，stdout/stderr 直落日志文件——用 fd 不用 pipe：
 * pipe 会在父进程退出后 EPIPE 把宿主拖死），等待监听并解析 token。
 * 返回 { pid, token, url, logFile }。
 */
export async function startHost({ profile, port, env = {}, logStem, timeoutMs }) {
  const limit = timeoutMs ?? START_TIMEOUT_MS
  const logDir = OUT_DIR
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, `${logStem ?? `host-${port}`}.out.log`)
  const errFile = join(logDir, `${logStem ?? `host-${port}`}.err.log`)
  const outFd = openSync(logFile, 'w') // 截断重写：readToken 只认本次实例
  const errFd = openSync(errFile, 'w')
  const child = spawn(
    NODE_EXE,
    ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', profile, '--no-open', '--port', String(port)],
    {
      cwd: HARNESS_DIR,
      detached: true,
      stdio: ['ignore', outFd, errFd],
      env: { ...process.env, PATH: `${PATH_PREFIX};${process.env.PATH}`, ...env },
    },
  )
  child.unref()

  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const token = readToken(logFile)
    if (token && findHostPid(port) !== null) {
      return { pid: child.pid, token, url: `http://127.0.0.1:${port}/?token=${token}`, logFile }
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  // 超时回收：尽力终止已启动的 detached 子进程并等待端口释放（失败不掩盖原超时错误）
  try {
    if (typeof child.pid === 'number') {
      sh('taskkill', ['/PID', String(child.pid), '/F', '/T'])
      await waitPortFree(port, 5000)
    }
  } catch {
    /* 回收失败不掩盖原超时错误 */
  }
  throw new Error(`宿主启动超时（${profile}@${port}，${limit}ms）：${logFile}`)
}

/** mock 依赖（wst-api 只读 mock）在位检查。 */
export async function checkMock(baseUrl) {
  try {
    const r = await fetch(`${baseUrl}/api/v1/bin-snapshot`)
    return r.ok
  } catch {
    return false
  }
}

/**
 * 重生成业务插件（修复后的模板 → 产物），并 build + test（PR 验证口径：tsc + esbuild + e2e），
 * 最后同步发布线（deploy.ps1 步骤 4 同款：seed-release import + 条件激活）。
 * --force 覆盖生成物；.env / node_modules / deploy 日志不在生成集，不受影响。
 *
 * 生成源 = 发布线最新已签发包 wst-ops@1.2.0（含动作契约/字典 labels/控件映射——
 * 勿退回 packages/wst/1.0.0（wst-ops@1.0.0）：那会把 OMF 新面从生成物里回退掉）。
 * 发布线必须跟版：strict release 闸「新运行只绑活动版本」——生成物钉 1.1.0 而活动版
 * 停在旧版时整链 RELEASE_VERSION_NOT_ACTIVE（血泪教训：只重生成不跟版 = 全链红）。
 */
export function regeneratePlugin({ outDir, scenarioId, sourceId, fixture }) {
  mkdirSync(outDir, { recursive: true })
  const srcDir = join(REPO_ROOT, 'packages', 'wst-ops', '1.2.0')
  const args = [
    join(REPO_ROOT, 'core', 'dist', 'cli.js'),
    'plugin', 'generate',
    '--dir', srcDir,
    '--scenario', scenarioId,
    '--out', outDir,
    '--force',
  ]
  if (sourceId) args.push('--source', sourceId)
  if (fixture) args.push('--fixture', fixture)
  const gen = sh(NODE_EXE, args, { cwd: REPO_ROOT })
  if (gen.status !== 0) throw new Error(`plugin generate 失败：${(gen.stderr || '') + (gen.stdout || '')}`)
  const build = sh(PNPM, ['run', 'build'], { cwd: outDir })
  if (build.status !== 0) throw new Error(`生成插件 build 失败：${(build.stdout || '') + (build.stderr || '')}`)
  const test = sh(PNPM, ['run', 'test'], { cwd: outDir })
  if (test.status !== 0) throw new Error(`生成插件 e2e 失败：${(test.stdout || '') + (test.stderr || '')}`)
  const release = syncRelease(outDir, srcDir)
  return { gen: gen.stdout, build: build.stdout, test: test.stdout, release }
}

/**
 * 发布线同步（deploy.ps1 步骤 4 同款）：seed-release import（幂等并入工作区版本目录）+
 * 条件激活（活动版≠生成版才动指针，history 不灌水）。激活是人工授权动作——本链按验收
 * 代办口径署名「验收主持人（人工代办）」（同 issueRecord 先例，用户已授权）。
 */
function syncRelease(outDir, srcDir) {
  const script = join(outDir, 'scripts', 'seed-release.mjs')
  const imp = sh(NODE_EXE, [script], { cwd: outDir })
  if (imp.status !== 0) throw new Error(`seed-release import 失败：${(imp.stderr || '') + (imp.stdout || '')}`)
  const meta = readFileSync(join(srcDir, 'package.yaml'), 'utf8')
  // yaml 标量去引号（name/version 带引号时裸 trim 会判成不等 → 恒激活、history 灌水）
  const scalarOf = (m) => {
    const v = m?.[1]?.trim()
    if (v === undefined || v === '') return undefined
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
    return v
  }
  const name = scalarOf(/^name:\s*(.+)$/m.exec(meta))
  const version = scalarOf(/^version:\s*(.+)$/m.exec(meta))
  const profileDir = process.env.DSH_WST_PROFILE_DIR
    ?? join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'dsh-wst')
  let active = null
  try {
    active = JSON.parse(readFileSync(join(profileDir, 'dsh-onto', 'releases', 'active.json'), 'utf8'))
  } catch {
    /* 无活动指针 → 须激活 */
  }
  if (name !== undefined && active?.packages?.[name] === version) return { activated: false, name, version }
  const act = sh(NODE_EXE, [script, 'activate', '验收主持人（人工代办）'], { cwd: outDir })
  if (act.status !== 0) throw new Error(`seed-release activate 失败：${(act.stderr || '') + (act.stdout || '')}`)
  return { activated: true, name, version }
}

/** dsh-onto profile 工作区根（workbench 宿主数据面：runs/reports/evals 都在其下）。 */
export function workbenchWorkspaceRoot() {
  return join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'dsh-onto', 'dsh-onto', 'workspace')
}

/**
 * 金标夹具种子（J7 金标判定 happy path）：走 CLI `runs golden save`（形状校验 + 落
 * `evals/golden/`，读取即审计红线不变）。同 goldenId 重写 = 同内容（幂等覆盖无副作用）。
 */
export function seedGolden(root, golden) {
  const tmp = join(OUT_DIR, `golden-${golden.goldenId}.json`)
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(tmp, `${JSON.stringify(golden, null, 2)}\n`, 'utf8')
  const r = sh(
    NODE_EXE,
    [join(REPO_ROOT, 'core', 'dist', 'cli.js'), 'runs', 'golden', 'save', '--file', tmp, '--root', root],
    { cwd: REPO_ROOT },
  )
  if (r.status !== 0) throw new Error(`金标夹具种子失败：${(r.stderr || '') + (r.stdout || '')}`)
  return golden.goldenId
}

/**
 * J7 治理面状态种子（干净工作区误红修复）：金标之外还要有「可选包 + 两轮可比运行」，
 * 否则严格路径（选包/金标判定/两轮对比/接入探查）在干净工作区下无状态可依、必红。
 * - 包：缺则从仓库 packages/ 拷入 profile workspace/packages/——
 *   * aml@1.0.0（DRAFT、含 derived 与可盖章元素）：恰合旅程「优先 DRAFT——ISSUED 只读」意图；
 *   * wst-ops@1.1.0（ISSUED，含 SRC-WST-CORE snapshot shape）：J7 接入探查区块（T1）的种子包；
 *   已存在不覆盖（状态丰富工作区零扰动）；`--no-seed` 不调用本函数（空态诚实跳过路径）。
 * - 运行记录：runs/ 不足两轮则用 core CLI 真跑 SCN-AML-FIND-CLUES 补足（同包同场景
 *   可对比；真实 RunRecord，不手搓 JSON）。只补缺、不删不改既有数据，幂等可重入。
 */
export function seedWorkbenchState(root) {
  const packages = [
    { name: 'aml', version: '1.0.0' },
    { name: 'wst-ops', version: '1.2.0' },
  ]
  const seededPackages = []
  for (const { name, version } of packages) {
    const pkgSrc = join(REPO_ROOT, 'packages', name, version)
    const pkgDst = join(root, 'packages', name, version)
    const srcMeta = readFileSync(join(pkgSrc, 'package.yaml'), 'utf8')
    const srcBound = srcMeta.includes('knowledgeRef')
    let dstMeta = ''
    try {
      dstMeta = readFileSync(join(pkgDst, 'package.yaml'), 'utf8')
    } catch {
      /* 缺失 → 走拷贝 */
    }
    // 缺则拷；源已绑定 knowledgeRef 而 profile 副本未绑定（P4 迁移前的旧种子）→ 刷新，
    // 保证 E2E 走迁移后「包 + K」绑定链（否则回退包内解析，测不到 K 路径）
    if (dstMeta === '' || (srcBound && !dstMeta.includes('knowledgeRef'))) {
      mkdirSync(dirname(pkgDst), { recursive: true })
      // dereference：仓库包内若混入链接，落成实体拷贝（种子不带链进 profile）
      cpSync(pkgSrc, pkgDst, { recursive: true, dereference: true, force: true })
      seededPackages.push(`${name}@${version}`)
    }
  }
  // K 层随包（P4 迁移）：aml@1.0.0 绑定 knowledgeRef——profile 数据面须带 K
  //（dataDir = workspace 上一级；host 布局 dataDir/knowledge），否则门禁/校验按回退上墙
  const kSrc = join(REPO_ROOT, 'knowledge')
  const kDst = join(root, '..', 'knowledge')
  const textSame = (a, b) => {
    try {
      return readFileSync(a, 'utf8') === readFileSync(b, 'utf8')
    } catch {
      return false
    }
  }
  // 守卫看**全部** K 版本是否落位（批 5 起 k-1 之外还有 k-2——按版本清单逐一比对）：
  // backend 启动会建**空** index（KStore 构造副作用）——只查 index.yaml 会漏拷（R45 B02 根因）。
  // 另：仓库 K 状态演进（如 k-1 人工签发 DRAFT→ISSUED、批 5 新增 k-2）→ profile 快照/索引须随仓库刷新，
  // 否则种子工作区永远停在旧状态，E2E 测不到发布线真实状态（K 快照不可变，整目录换新即可）。
  const kPresent = existsSync(join(kSrc, 'index.yaml')) || existsSync(join(kSrc, 'versions'))
  const srcVersions = kPresent && existsSync(join(kSrc, 'versions'))
    ? readdirSync(join(kSrc, 'versions')).filter((n) => /^k-\d+$/.test(n))
    : []
  const kMissing = kPresent && srcVersions.some((n) => !existsSync(join(kDst, 'versions', n, 'manifest.yaml')))
  const kStale = kPresent && !kMissing && (
    !textSame(join(kSrc, 'index.yaml'), join(kDst, 'index.yaml'))
    || srcVersions.some((n) => !textSame(join(kSrc, 'versions', n, 'manifest.yaml'), join(kDst, 'versions', n, 'manifest.yaml')))
  )
  if (kMissing || kStale) {
    // 只同步 index.yaml + versions（不覆盖 dst 的 queue/candidates.json 队列数据）
    mkdirSync(kDst, { recursive: true })
    if (existsSync(join(kSrc, 'index.yaml'))) cpSync(join(kSrc, 'index.yaml'), join(kDst, 'index.yaml'), { force: true })
    if (existsSync(join(kSrc, 'versions'))) {
      cpSync(join(kSrc, 'versions'), join(kDst, 'versions'), { recursive: true, force: true })
    }
  }
  // 派生自愈 + 质量报告刷新（R45 B02 / R46 B01 根因）：cpSync 镜像不删除残留 extra 文件
  //（如历史 source map init 留下的空 bindings/source-maps.yaml）→ manifest 缺列即 DERIVED_DRIFT；
  // 先 derive 让 manifest 对齐实际源，再 validate 写新鲜 quality-report——校验页（live summary）
  // 与计量页（读持久文件）同口径；绑定包 derive 同时记录 knowledgeRef 跨层指纹（K 已在上方拷入）。
  for (const { name, version } of packages) {
    const pkgDst = join(root, 'packages', name, version)
    if (!existsSync(join(pkgDst, 'package.yaml'))) continue
    const d = sh(NODE_EXE, [join(REPO_ROOT, 'core', 'dist', 'cli.js'), 'derive', pkgDst], { cwd: REPO_ROOT })
    if (d.status !== 0) {
      console.warn(`seed derive failed: ${name}@${version} (status ${d.status})`)
      continue
    }
    const v = sh(NODE_EXE, [join(REPO_ROOT, 'core', 'dist', 'cli.js'), 'validate', pkgDst], { cwd: REPO_ROOT })
    if (v.status !== 0 && v.status !== 2) {
      console.warn(`seed validate failed: ${name}@${version} (status ${v.status})`)
    }
  }
  const packageSeeded = seededPackages.includes('aml@1.0.0')
  const wstPackageSeeded = seededPackages.includes('wst-ops@1.2.0')
  const runsDir = join(root, 'runs')
  mkdirSync(runsDir, { recursive: true })
  const countRuns = () => readdirSync(runsDir).filter((f) => /^run-[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(f)).length
  let runsSeeded = 0
  while (countRuns() < 2) {
    const r = sh(
      NODE_EXE,
      [
        join(REPO_ROOT, 'core', 'dist', 'cli.js'), 'run',
        join(root, 'packages', 'aml', '1.0.0'), 'SCN-AML-FIND-CLUES',
        '--data', join(REPO_ROOT, 'examples', 'aml-run.json'),
        '--root', root,
      ],
      { cwd: REPO_ROOT },
    )
    if (r.status !== 0) throw new Error(`运行夹具种子失败：${(r.stderr || '') + (r.stdout || '')}`)
    runsSeeded++
    if (runsSeeded > 4) throw new Error('运行夹具种子未收敛（runs/ 计数不增）')
  }
  return { packageSeeded, wstPackageSeeded, seededPackages, runsSeeded }
}

/**
 * 收尾完整性守卫（测试基建血泪教训）：deepseek-harness 不得留下被删文件，
 * core/dist 不得被 junction 穿透清理误删。
 */
export function assertWorkspaceIntact() {
  const problems = []
  const st = sh('git', ['-C', HARNESS_DIR, 'status', '--short'])
  if ((st.stdout ?? '').trim() !== '') problems.push(`deepseek-harness 工作区不干净：${st.stdout.trim()}`)
  if (!existsSync(join(HARNESS_DIR, 'vendor', 'cordis', 'lib', 'index.js'))) problems.push('vendor/cordis/lib 缺失')
  if (!existsSync(join(REPO_ROOT, 'core', 'dist', 'index.js'))) problems.push('core/dist 缺失')
  return problems
}

/** 测试树内摘链（同 helpers.mjs 口径：rmSync 会顺 junction 删真身）。 */
export function stripLinks(dir) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) unlinkSync(p)
    else if (st.isDirectory()) stripLinks(p)
  }
}
