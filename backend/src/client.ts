/**
 * Client half of @dsh-onto/backend —— 挂载 typert 生成的 Remote 贡献进 Gateway，
 * 让所有消费方 bundle 能注入 `remote.dsh-onto*` 命名空间。无 UI。
 *
 * A1：描述符不再手写——`lib/typert.remote-client.js` 由 `scripts/typert-gen.mts`
 * 从全部 @Remote 方法生成（改 @Remote 须重跑 `pnpm run typert:gen` 并提交产物，
 * tool-claims「@Remote ↔ 生成产物」对账抓陈旧/挂错命名空间 = 客户端 404）。
 *
 * Runtime shape: dsh loads bundle clients as CLASSIC scripts。生成物是 ESM
 * （import zod + createTypertRemoteInfo），故本入口经 esbuild 打成 IIFE
 * （产物零 runtime import/export）；zod 与协议实现由打包器内联——factory 的
 * require 是模块表局部函数、脚本求值期不可用，故不走 external seed 词。
 *
 * Namespaces: ontoWorkspace, ontoModel, ontoValidate, ontoDerive,
 * ontoKnowledge, ontoRuntime, ontoSource.
 */
import { TYPERT_REMOTE } from '../lib/typert.remote-client.js'

declare global {
  interface Window {
    __ModuleLoader__: {
      load(entry: { id: string; factory(require: (id: string) => unknown): unknown }): void
    }
  }
}

interface Remote {
  $mount(contribution: typeof TYPERT_REMOTE): Promise<() => Promise<void>>
}

interface Ctx {
  effect(dispose: void | (() => void) | Promise<void>, key?: string): void
  remote: Remote
}

interface PluginModule {
  inject?: string[]
  apply(ctx: Ctx): void | Promise<void>
}

window.__ModuleLoader__.load({
  id: '@dsh-onto/backend',
  factory(): PluginModule {
    return {
      inject: ['remote'],
      async apply(ctx: Ctx): Promise<void> {
        try {
          await ctx.remote.$mount(TYPERT_REMOTE)
          console.log('[dsh-onto-backend] $mount ok, descriptors:', TYPERT_REMOTE.descriptors.length)
        } catch (e) {
          console.error('[dsh-onto-backend] $mount FAILED:', e)
          throw e
        }
      },
    }
  },
})
