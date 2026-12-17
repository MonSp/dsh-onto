#!/usr/bin/env node
/**
 * 浏览器 E2E 测试链入口 —— 真实用户自然语言旅程（可复跑）。
 *
 * 用法：
 *   node tests/browser-e2e/run.mjs                 # 全链：重生成插件 → 重启双宿主 → 全部旅程 → 报告
 *   node tests/browser-e2e/run.mjs --list           # 列旅程
 *   node tests/browser-e2e/run.mjs --journey action-approval [--journey ...]
 *   node tests/browser-e2e/run.mjs --reuse-host     # 复用 3081/3082 在跑宿主（跳过重生成与重启）
 *   node tests/browser-e2e/run.mjs --skip-regen     # 不重生成插件（仍会重启宿主）
 *   node tests/browser-e2e/run.mjs --no-seed        # 不种 workbench 状态（包/两轮运行）——验空态诚实跳过守卫
 *   node tests/browser-e2e/run.mjs --stop-host      # 跑完停宿主（默认保留）
 *
 * 宿主：dsh-wst@3081（生成业务页旅程 J1-J6）+ dsh-onto@3082（workbench 治理面旅程 J7，
 * 金标判定/元素盖章新面）。依赖：wst-api mock（3912，缺则自动拉起）、Tabbit CLI、
 * D:\nvm\v24.22.1 node、deepseek-harness（只读铁律：收尾做完整性守卫）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  REPO_ROOT, OUT_DIR, NODE_EXE,
  findHostPid, stopHost, startHost, readToken, waitPortFree,
  checkMock, regeneratePlugin, assertWorkspaceIntact,
  seedGolden, seedWorkbenchState, workbenchWorkspaceRoot,
} from './lib/env.mjs'
import { tabbitAvailable, createJourneyContext, finishTask, diagnose } from './lib/tabbit.mjs'
import { writeReport } from './lib/report.mjs'

const PLUGIN_DIR = join(REPO_ROOT, 'apps', 'wst')
const MOCK_URL = 'http://127.0.0.1:3912'
const HOST_PORT = 3081
// workbench 宿主（dsh-onto profile）：治理面旅程（金标判定/元素盖章）专用——
// wst profile 无 backend/workbench（生成插件只挂业务页），治理面必须另起宿主。
const WB_PORT = 3082
const WB_PROFILE = 'dsh-onto'
// 金标夹具 id：同金标同版本已判定走幂等跳过（不重读金标、不新增读取审计），
// 故读审计署名断言需要一份「首次判定」即落 host:* 行的夹具——`e2e-golden-smoke`
// 是历史夹具（旧版 UI 署名留下的非 host 行），不复用以免与幂等语义打架。
const GOLDEN_ID = 'e2e-golden-host-sign'
const HOST_ENV = {
  DSH_WST_API_URL: MOCK_URL,
  DSH_BIZ_USER_ID: 'demo-analyst',
  DSH_BIZ_TENANT: 'demo-tenant',
  DSH_BIZ_ROLES: 'analyst',
  DSH_BIZ_SCOPE_TYPES: 'OBJ-WST-BIN,OBJ-WST-ROUTE',
}
// workbench 宿主身份（部署断言六元组）：金标读取审计署名 = 宿主身份（requireAuditHostId
// fail-closed，不收自称）——宿主缺身份即判不了金标。不设 DSH_BIZ_SCOPE_TYPES（不限域）：
// J7 元素认证面须全量可见（白名单会把认证徽章面裁剪掉）。
const WB_ENV = {
  DSH_BIZ_USER_ID: 'demo-ops',
  DSH_BIZ_TENANT: 'demo-tenant',
  DSH_BIZ_ROLES: 'analyst',
}

const JOURNEYS = [
  () => import('./journeys/01-run-analysis.mjs').then((m) => m.default),
  () => import('./journeys/02-review-decision.mjs').then((m) => m.default),
  () => import('./journeys/03-action-approval.mjs').then((m) => m.default),
  () => import('./journeys/04-object-explore.mjs').then((m) => m.default),
  () => import('./journeys/05-report-compare.mjs').then((m) => m.default),
  () => import('./journeys/06-agent-nl.mjs').then((m) => m.default),
  () => import('./journeys/07-workbench-gov.mjs').then((m) => m.default),
]

function parseArgs(argv) {
  const args = { journeys: [], list: false, reuseHost: false, skipRegen: false, stopHost: false, noSeed: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--list') args.list = true
    else if (a === '--reuse-host') args.reuseHost = true
    else if (a === '--skip-regen') args.skipRegen = true
    else if (a === '--stop-host') args.stopHost = true
    else if (a === '--no-seed') args.noSeed = true
    else if (a === '--journey') args.journeys.push(argv[++i])
    else if (a === '--help' || a === '-h') args.help = true
  }
  return args
}

async function ensureMock() {
  if (await checkMock(MOCK_URL)) return { started: false }
  const child = spawn(NODE_EXE, [join(REPO_ROOT, 'mock-services', 'wst-api', 'server.mjs'), '--port', '3912'], {
    detached: true, stdio: 'ignore', cwd: REPO_ROOT,
  })
  child.unref()
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 400))
    if (await checkMock(MOCK_URL)) return { started: true, pid: child.pid }
  }
  throw new Error('wst-api mock（3912）起不来——请检查 mock-services/wst-api')
}

async function resolveToken(port) {
  for (const f of [join(OUT_DIR, `host-${port}.out.log`), join(PLUGIN_DIR, `deploy-${port}.out.log`)]) {
    const token = readToken(f)
    if (token) {
      const r = await fetch(`http://127.0.0.1:${port}/?token=${token}`, { redirect: 'manual' }).catch(() => null)
      if (r && r.status !== 401) return token
    }
  }
  return null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('见文件头注释。--list 列旅程。')
    return 0
  }

  const all = await Promise.all(JOURNEYS.map((load) => load()))
  const picked = args.journeys.length > 0 ? all.filter((j) => args.journeys.includes(j.id)) : all
  if (args.list) {
    for (const j of all) console.log(`${j.id}\t${j.title}`)
    return 0
  }
  if (picked.length === 0) {
    console.error(`无匹配旅程：${args.journeys.join(',')}（--list 查看）`)
    return 2
  }

  // —— 预检 ——
  if (!tabbitAvailable()) {
    console.error('Tabbit CLI 不可用（%LOCALAPPDATA%\\Tabbit\\LocalAgent\\bin\\tabbit-cli.exe）')
    return 2
  }
  await ensureMock()

  // —— 插件与宿主 ——
  let token = null
  let hostUrl = null
  if (args.reuseHost && findHostPid(HOST_PORT) !== null) {
    token = await resolveToken(HOST_PORT)
    if (token) hostUrl = `http://127.0.0.1:${HOST_PORT}/?token=${token}`
    else console.warn('在跑宿主 token 未识别——将重启宿主')
  }
  if (!token) {
    if (!args.skipRegen && !args.reuseHost) {
      console.log('…重生成业务插件（模板 → build → e2e）')
      regeneratePlugin({
        outDir: PLUGIN_DIR,
        scenarioId: 'SCN-WST-HAZARD-MIX',
        sourceId: 'SRC-WST-CORE',
      })
    }
    console.log('…重启 dsh-wst 宿主（3081）')
    await stopHost(HOST_PORT)
    const host = await startHost({ profile: 'dsh-wst', port: HOST_PORT, env: HOST_ENV, logStem: `host-${HOST_PORT}` })
    token = host.token
    hostUrl = host.url
  }
  console.log(`宿主：${hostUrl}`)

  // —— workbench 宿主（治理面旅程）——
  const needWb = picked.some((j) => j.host === 'workbench')
  let wbUrl = null
  if (needWb) {
    let wbToken = null
    if (args.reuseHost && findHostPid(WB_PORT) !== null) {
      wbToken = await resolveToken(WB_PORT)
      if (wbToken) console.log('复用在跑 workbench 宿主（3082）')
      else console.warn('在跑 workbench 宿主 token 未识别——将重启')
    }
    if (!wbToken) {
      console.log(`…重启 ${WB_PROFILE} 宿主（${WB_PORT}）`)
      await stopHost(WB_PORT)
      const wb = await startHost({ profile: WB_PROFILE, port: WB_PORT, env: WB_ENV, logStem: `host-${WB_PORT}` })
      wbToken = wb.token
    }
    wbUrl = `http://127.0.0.1:${WB_PORT}/?token=${wbToken}`
    console.log(`workbench 宿主：${wbUrl}`)
    // 金标夹具种子（J7 判定 happy path；同 id 同内容幂等覆盖，读取即审计红线不变）
    const goldenId = seedGolden(workbenchWorkspaceRoot(), {
      goldenId: GOLDEN_ID,
      expectation: 'exists',
      note: 'browser-e2e 夹具金标（断链⑪ 金标判定入口 e2e；判定不作认定）',
    })
    console.log(`金标夹具：${goldenId}`)
    // 状态种子（干净工作区误红修复）：可选 DRAFT 包 aml@1.0.0 + wst-ops@1.1.0 + 两轮可比运行——
    // 金标之外 J7 严格路径（选包/判定表单/两轮对比/接入探查）依赖的最小状态面。
    // --no-seed 可关（验空态守卫）。
    if (!args.noSeed) {
      const seeded = seedWorkbenchState(workbenchWorkspaceRoot())
      // 优先消费 seededPackages；旧字段 packageSeeded/wstPackageSeeded 作为回退兼容
      const seededSet = new Set(Array.isArray(seeded.seededPackages) ? seeded.seededPackages : [])
      if (!Array.isArray(seeded.seededPackages)) {
        if (seeded.packageSeeded) seededSet.add('aml@1.0.0')
        if (seeded.wstPackageSeeded) seededSet.add('wst-ops@1.1.0')
      }
      const packageStatus = ['aml@1.0.0', 'wst-ops@1.1.0']
        .map((pkg) => `${pkg} ${seededSet.has(pkg) ? '已种入' : '已存在'}`)
        .join(' / ')
      console.log(`工作区状态种子：包 ${packageStatus} · 新增运行 ${seeded.runsSeeded} 轮`)
    } else {
      console.log('工作区状态种子：已跳过（--no-seed，空态诚实跳过守卫验证）')
    }
  }

  // —— 旅程 ——
  // Tabbit 任务跨次复用会带上一实例的冻结/残留状态（项目记忆：长会话冻结、90s 过期落 about:blank）——
  // 每次运行用全新任务名，开跑前顺手收尾可能残留的同前缀任务。
  const TASK = `dsh-onto-e2e-${Date.now().toString(36)}`
  try { finishTask('dsh-onto-browser-e2e', { discard: true }) } catch { /* P1 批三：残留任务收尾同 --discard 机制（残留标签占死连接池，根因同 finally 段）；失败无妨 */ }
  const results = []
  try {
    const diag = diagnose()
    if (diag?.ok === false) console.warn('Tabbit diagnose 异常（继续尝试）：', JSON.stringify(diag).slice(0, 200))
    for (const j of picked) {
      console.log(`\n▶ ${j.id} — ${j.title}`)
      const c = createJourneyContext(TASK, j.id)
      // 旅程按 host 路由：业务页旅程打 dsh-wst 宿主；治理面旅程打 workbench 宿主
      const env = j.host === 'workbench'
        ? { token: wbUrl?.split('token=')[1] ?? '', hostUrl: wbUrl, goldenId: GOLDEN_ID }
        : { token, hostUrl, pluginDir: PLUGIN_DIR }
      await j.run(c, env)
      const failed = c.failed.length
      console.log(`  步骤 ${c.steps.filter((s) => s.ok).length}/${c.steps.length} · 期望 ${c.expects.filter((e) => e.ok).length}/${c.expects.length}${failed ? ` · ❌${failed}` : ' · ✅'}`)
      results.push({ id: j.id, title: j.title, userIntents: j.userIntents, steps: c.steps, expects: c.expects })
    }
  } finally {
    // P1 批二（PM 已批准）：收尾关闭本任务标签（--discard）——残留标签累积会占死
    // 浏览器对宿主的连接池，导致后续会话请求全部挂起（curl 直测服务端健康的真故障根因）。
    try { finishTask(TASK, { discard: true }) } catch { /* 释放失败不掩盖结果 */ }
    if (args.stopHost) {
      await stopHost(HOST_PORT)
      if (needWb) await stopHost(WB_PORT)
    }
  }

  // —— 报告与完整性守卫 ——
  const { verdict, totals } = writeReport({
    journeys: results,
    meta: { hostUrl, wbUrl, pluginDir: PLUGIN_DIR, startedAt: new Date().toISOString() },
  })
  const intact = assertWorkspaceIntact()
  if (intact.length > 0) {
    console.error('\n⚠ 工作区完整性告警（测试基建血泪教训，必须处理）：')
    for (const p of intact) console.error('  -', p)
  }
  console.log(`\n${verdict} · 步骤 ${totals.steps - totals.stepsFailed}/${totals.steps} · 期望 ${totals.expects - totals.expectsFailed}/${totals.expects}`)
  console.log(`报告：${join(OUT_DIR, 'report.md')}`)
  return verdict === 'PASS' && intact.length === 0 ? 0 : 1
}

process.exitCode = await main()
