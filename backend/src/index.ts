/**
 * Host entry of @dsh-onto/backend —— named `apply` only（禁止 default export 混用）。
 * @module @dsh-onto/backend
 */
import { Context } from '@deepseek-ai/cordis'
import * as agentSkills from './agent-skills.js'
import * as agentTools from './agent-tools.js'
import {
  OntoDerive,
  OntoKnowledge,
  OntoModel,
  OntoRuntime,
  OntoSource,
  OntoValidate,
  OntoWorkspace,
} from './services.js'
import { registerTicketSimConnector } from './action-connector-ticketsim.js'
import { registerExtApiConnector } from './action-connector-ext.js'
import { createExtDataConnector } from './data-source-ext.js'
import { dataSources } from './data-sources.js'
import { businessPolicy, createLazyUserResolver } from './business-policy.js'
import { setFormalActionEnabled } from './action-executor.js'
import { runtimeContextForHost, restoreManagedDataSources, resolveDataDir } from '@dsh-onto/runtime'

export * from './services.js'
export * from './source-face.js'
export * from './agent-hooks.js'

/**
 * 注册全部 dsh-onto* wire 服务与 agent 工具/skill 面。
 * @param ctx - Cordis context supplied by the dsh loader.
 */
export function apply(ctx: Context): void {
  const runtime = runtimeContextForHost(ctx[Context.root])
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
  ctx.plugin(OntoWorkspace)
  ctx.plugin(OntoModel)
  ctx.plugin(OntoValidate)
  ctx.plugin(OntoDerive)
  ctx.plugin(OntoKnowledge)
  ctx.plugin(OntoRuntime)
  ctx.plugin(OntoSource)
  // agent 面按服务依赖各自挂载：tools/skills 缺席只跳过对应能力。
  ctx.plugin(agentTools)
  ctx.plugin(agentSkills)
  // F1 模拟连接器（kind=simulated）：显式配置 DSH_TICKET_SIM_URL 才注册（缺省 dryrun，不触达外部）。
  const ticketSimUrl = process.env.DSH_TICKET_SIM_URL
  if (typeof ticketSimUrl === 'string' && ticketSimUrl !== '') {
    registerTicketSimConnector({ baseUrl: ticketSimUrl })
    console.log('[dsh-onto] ticket-sim connector registered (kind=simulated):', ticketSimUrl)
  }
  // M3/F2 外部业务 API：显式配置才注册。client_credentials（DSH_EXT_API_CLIENT_ID/SECRET）
  // 优先——自动续签（静态 token 必然过期）；DSH_EXT_API_TOKEN 仅作静态兼容。
  // 演练 kind=simulated；真实验收经 DSH_EXT_API_KIND=formal 走正式动作开关。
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
    console.log('[dsh-onto] ext-api connector + data source registered (kind=' + extKind
      + ', auth=' + (hasCreds ? 'client_credentials' : 'static') + '):', extApiUrl)
  }
  // M1-C 六元组身份提供者：userId 优先取宿主账号会话（可信宿主，迟到读取），部署断言 DSH_BIZ_USER_ID 兜底；
  // tenant/roles/dataScope 只认部署断言（环境变量；账号服务不承载业务角色），不认工具参数自称。
  // 拿不到完整身份 → null（正式模式保持关闭，不以自由字符串替代身份集成）。
  // roles 只认部署断言（DSH_BIZ_ROLES）——模型/工具参数自称的角色一律无效。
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
        // 两态语义（P1-4 防混淆，与 apps/插件模板同口径）：env 显式配置（含空串）= 显式
        // 白名单才落 objectTypes（空值=空白名单=拒一切）；env 未配置 = 不限域（省略键）。
        ...(scopeTypes !== undefined ? { objectTypes: types } : {}),
        ...(typeof filter === 'string' && filter !== '' ? { instanceFilter: filter } : {}),
      },
    }
  })
  // 正式动作总开关（部署面）：DSH_FORMAL_ACTION_ENABLED=1 由用户在部署侧显式开启——
  // AI/工具面不得代开（方案红线）。缺省关闭：formal 动作一律 FORMAL_ACTION_DISABLED（零外部效应）。
  setFormalActionEnabled(process.env.DSH_FORMAL_ACTION_ENABLED === '1')
  if (process.env.DSH_FORMAL_ACTION_ENABLED === '1') {
    console.log('[dsh-onto] formal action ENABLED by deployment config')
  }
  // 发布业务 v1：受控数据源配置随宿主启动恢复（免重启发布只保即时生效；重启存活靠此重建登记）。
  // 已登记 sourceId 不覆盖（env/部署登记优先）；配置缺失或复核失败 fail-closed（跳过登记，运行按未登记拒）。
  // 恢复失败不得拖垮整个 mount（如 profileContext 缺席）：降级为不登记，运行面照常未登记拒。
  try {
    restoreManagedDataSources(resolveDataDir(ctx))
  } catch (e) {
    console.warn(`[dsh-onto] 受控数据源启动恢复未执行（fail-closed，全部不登记）：${e instanceof Error ? e.message : String(e)}`)
  }
}
