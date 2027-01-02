/**
 * Host entry of @dsh-aml/app —— named `apply` only（禁止 default export 混用）。
 *
 * M2 AML 独立只读运行：注册 ontoRuntime wire + RUN 工具/技能面；
 * **不**注册 DEV 服务（Workspace/Model/Validate/Derive/Knowledge）。
 * 依赖方向：core <- runtime <- AML host；不 import backend/workbench。
 * @module @dsh-aml/app
 */
import { Context } from '@deepseek-ai/cordis'
import { enableStrictReleaseMode, OntoRuntime, runtimeContextForHost } from '@dsh-onto/runtime'
import { applyRun } from '@dsh-onto/runtime/agent-tools'
import { apply as applySkills } from '@dsh-onto/runtime/agent-skills'
import {
  businessPolicy,
  createLazyUserResolver,
  registerExtApiConnector,
  registerTicketSimConnector,
  setFormalActionEnabled,
} from '@dsh-onto/runtime'
import { createExtDataConnector } from '@dsh-onto/runtime'
import { dataSources } from '@dsh-onto/runtime'

/** Bare apply functions lose module-level `inject`; reattach for cordis DI. */
const runToolsPlugin = {
  name: 'dsh-onto-agent-tools-run',
  inject: ['tools'] as string[],
  apply: applyRun,
}
const skillsPlugin = {
  name: 'dsh-onto-agent-skills',
  inject: ['skills'] as string[],
  apply: applySkills,
}

export function apply(ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
  // 同宿主仅允许一个本体运行服务提供者（A4：与 backend 冲突时 fail-loud）。
  runtime.claim()
  ctx.effect(() => () => runtime.dispose())
  try {
    runtime.run(() => mount(ctx))
  } catch (error) {
    runtime.dispose()
    throw error
  }
}

function mount(ctx: Context): void {
  enableStrictReleaseMode()
  // RUN wire only — DEV namespaces (ontoWorkspace/Model/Validate/Derive/Knowledge) 未注册（A2）。
  ctx.plugin(OntoRuntime)
  ctx.plugin(runToolsPlugin)
  ctx.plugin(skillsPlugin)

  // 身份/正式开关与 backend 同口径：缺省关闭；DSH_FORMAL_ACTION_ENABLED=1 才开。
  const resolveHostUserId = createLazyUserResolver(async () => {
    const svc = (ctx as {
      deepseekAccount?: { getDeviceIdentity?: () => Promise<{ userId?: unknown }> }
    }).deepseekAccount
    if (svc === undefined || typeof svc.getDeviceIdentity !== 'function') return null
    const id = await svc.getDeviceIdentity()
    return typeof id?.userId === 'string' ? id.userId : null
  }, 5_000)
  businessPolicy.setIdentityProvider(() => {
    const userId = resolveHostUserId() ?? process.env.DSH_BIZ_USER_ID
    const tenant = process.env.DSH_BIZ_TENANT
    const roles = (process.env.DSH_BIZ_ROLES ?? '').split(',').map((r) => r.trim()).filter((r) => r !== '')
    if (typeof userId !== 'string' || userId === '' || typeof tenant !== 'string' || tenant === '' || roles.length === 0) {
      return null
    }
    const scopeTypes = process.env.DSH_BIZ_SCOPE_TYPES
    const types = (scopeTypes ?? '').split(',').map((t) => t.trim()).filter((t) => t !== '')
    const filter = process.env.DSH_BIZ_SCOPE_FILTER
    return {
      userId,
      tenant,
      roles,
      dataScope: {
        // 两态语义（P1-4 防混淆）：env 显式配置（含空串）= 显式白名单才落 objectTypes
        //（空值=空白名单=拒一切）；env 未配置 = 不限域（省略键）——按 env 存在性区分
        // 显式空与未配置，混用即访问控制 bug（清空白名单不得放大成不限域）
        ...(scopeTypes !== undefined ? { objectTypes: types } : {}),
        ...(typeof filter === 'string' && filter !== '' ? { instanceFilter: filter } : {}),
      },
    }
  })
  setFormalActionEnabled(process.env.DSH_FORMAL_ACTION_ENABLED === '1')
  if (process.env.DSH_FORMAL_ACTION_ENABLED === '1') {
    console.log('[dsh-aml] formal action ENABLED by deployment config')
  }

  // M3/F1 工单模拟连接器（kind=simulated）：显式 DSH_TICKET_SIM_URL 才注册；缺省 dryrun 零外部效应。
  const ticketSimUrl = process.env.DSH_TICKET_SIM_URL
  if (typeof ticketSimUrl === 'string' && ticketSimUrl !== '') {
    registerTicketSimConnector({ baseUrl: ticketSimUrl })
    console.log('[dsh-aml] ticket-sim connector registered (kind=simulated):', ticketSimUrl)
  }

  // M5/F2 外部业务测试系统（ext-business-test-svc）：显式配置才注册。
  // 演练 kind=simulated；真实验收 DSH_EXT_API_KIND=formal 且 DSH_FORMAL_ACTION_ENABLED=1。
  const extApiUrl = process.env.DSH_EXT_API_URL
  const extClientId = process.env.DSH_EXT_API_CLIENT_ID
  const extClientSecret = process.env.DSH_EXT_API_CLIENT_SECRET
  const extApiToken = process.env.DSH_EXT_API_TOKEN
  const hasCreds = typeof extClientId === 'string' && extClientId !== ''
    && typeof extClientSecret === 'string' && extClientSecret !== ''
  const hasStatic = typeof extApiToken === 'string' && extApiToken !== ''
  if (typeof extApiUrl === 'string' && extApiUrl !== '' && (hasCreds || hasStatic)) {
    const extKind = process.env.DSH_EXT_API_KIND === 'formal' ? 'formal' : 'simulated'
    const auth = hasCreds
      ? { clientId: extClientId as string, clientSecret: extClientSecret as string }
      : { token: extApiToken as string }
    registerExtApiConnector({
      baseUrl: extApiUrl,
      ...auth,
      identity: { id: 'ext-api', env: 'test', kind: extKind },
    })
    dataSources.register('ext-api', createExtDataConnector({ baseUrl: extApiUrl, ...auth, kind: extKind }))
    console.log('[dsh-aml] ext-api connector + data source registered (kind=' + extKind
      + ', auth=' + (hasCreds ? 'client_credentials' : 'static') + '):', extApiUrl)
  }

  console.log('[dsh-aml] mounted: OntoRuntime + RUN tools/skills (no DEV services)')
}
