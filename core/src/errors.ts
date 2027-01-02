/**
 * 本体平台错误基类：`code`（机器可读错误码）+ `message` 双字段契约。
 *
 * 收敛前 store/kstore/knowledge 三处平行 Error 子类逐字同构（含 backend
 * `toRemoteError` 按 `err.code` 分派、runtime agent 工具 `instanceof
 * PackageStoreError` 消费）；基类只统一构造与字段，**各旧类名保留为子类**——
 * `instanceof`/`err.code`/`err.name` 消费面零变化。
 */
export class OntoError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OntoError'
    this.code = code
  }
}
