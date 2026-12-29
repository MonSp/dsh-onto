/**
 * 边界类型聚合（public non-root type subpath：`@dsh-onto/backend/types`）。
 *
 * 生成的 `lib/typert.remote-client.d.ts`（typert-generator）以
 * `import type { ... } from '@dsh-onto/backend/types'` 引用全部 wire 边界类型；
 * 生成工作区 facade 内的复制体用相对路径聚合（见 scripts/typert-gen.mts），
 * 此处是真包的同构面——改 wire 签名引入新边界类型时须保证可经本文件导出。
 */
export * from '@dsh-onto/core'
export * from '@dsh-onto/runtime'
export type { GenerateWireRequest, ProbeReport, ReplayWireRequest, SourceProbeRequest } from './source-face.js'
