/**
 * A1 typert-generator 正式生成流水：facade 工作区组装 → harness generator → 产物落 backend/lib。
 *
 * 机制（自 .typert-spike 实证固化，76 个 @Remote 方法全量生成、result 无 decode）：
 *  - 生成工作区 `build/typert-ws/`（gitignored）：把 backend/src、core/src、runtime/src 复制进
 *    `packages/backend/src/{backend,core,runtime}`，harness typert-protocol/src 复制进
 *    `packages/typert-protocol/src`；tsconfig paths 把 `@dsh-onto/core|runtime` 与协议包指向复制体
 *    （typert program 只在包目录内分析，故三包源码必须同包），dsh-tools/llm/skill/session 等指向
 *    宽松 stub（spike 口径原样迁移），node_modules junction 补齐 yaml/zod/@types/cordis 等裸解析。
 *  - 工作区内 `packages/backend/src/types.ts` 用**相对路径**聚合边界类型（publicRemoteType 要求
 *    边界类型从非根子路径导出，生成的 remote-client.d.ts 经 `@dsh-onto/backend/types` 引用）；
 *    真 `backend/src/types.ts` 是包名 re-export 的同构面。
 *  - `WorkspaceTypertGenerator(root, { checkDiagnostics: false, rejectBuildOutputs: false })`
 *    `.generateContributors(['host'])` → `writeWorkspaceArtifacts` → `backend/lib/typert.host.*` +
 *    `typert.remote-client.{js,d.ts,d.ts.map}`（生成器校验 package.json `./typert` `./remote`
 *    exports 形状与 files 白名单，故 facade 清单与真包清单须同步满足契约）。
 *
 * 用法（generator 源码为 .ts 扩展名风格，须 harness tsx 跑）：
 *   node ../deepseek-harness/node_modules/tsx/dist/cli.mjs scripts/typert-gen.mts   # 仓库根
 *   pnpm run typert:gen                                                             # backend/ 内
 *
 * 产物入库：client.ts 打包与 tool-claims「@Remote ↔ 生成产物」对账都消费 `backend/lib/`，
 * 改 @Remote 签名后须重跑本脚本并提交产物（对账测试抓陈旧）。
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TypertAnalysisError,
  TypertEmitError,
  WorkspaceTypertGenerator,
  writeWorkspaceArtifacts,
} from '../../deepseek-harness/packages/typert/generator/src/index.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HARNESS = join(ROOT, '..', 'deepseek-harness')
const WS = join(ROOT, 'build', 'typert-ws')
const BACKEND_LIB = join(ROOT, 'backend', 'lib')

const GENERATOR_ENTRY = join(HARNESS, 'packages', 'typert', 'generator', 'src', 'index.ts')
if (!existsSync(GENERATOR_ENTRY)) {
  console.error(`[typert-gen] 找不到 harness typert generator：${GENERATOR_ENTRY}`)
  console.error('[typert-gen] deepseek-harness 须与 dsh-onto 同级检出（link: 依赖同口径）。')
  process.exit(1)
}

/* ── 宽松 stub（spike ws/stubs 原样迁移：dsh-tools/llm/skill/session 仅类型面） ── */

const STUBS: Record<string, string> = {
  'dsh-llm.d.ts': `// typert-gen stub：类型 + cordis Events augment（agent-tools 监听 llm/stream）
// 价值面两枚（llm-harness 适配 useApi 路径）：BlockAssembler 组块、extractTextContent 取正文。
export type GenerateOptions = any
export type RequestMessage = any
export type StreamChunk = any
export declare const BlockAssembler: any
export declare function extractTextContent(content: unknown, options?: unknown): string
declare module '@deepseek-ai/cordis' {
  interface Context {
    llm: any
  }
  interface Events {
    'llm/stream'(options: any, next: () => AsyncIterable<any>): AsyncIterable<any>
  }
}
`,
  'dsh-session.d.ts': `// typert-gen stub：仅提供 dsh-tools/llm/skill 实际引用的类型，剔除 session 的
// declare module '@deepseek-ai/dsh-typert-protocol' 增强（避免跨 face 合并失败）。
export type SessionSeq = number
export interface UserMessage {
  readonly role: 'user'
  readonly content: unknown
  readonly id?: string
}
`,
  'dsh-skill.d.ts': `// typert-gen stub
export type SkillCandidate = any
export type SkillDefinition = any
export type SkillLookupOptions = any
export type SkillProvider = any
`,
  'dsh-tools.d.ts': `// typert-gen stub：Remote 面不经过工具类型；宽松签名足够 facade tsc。
export declare function defineTool<T = any>(definition: T): T
export type ToolDefinition = any
export type ToolContext = any
`,
  'session-persistence-jsonl.d.ts': `// typert-gen stub：eval-collect 仅以插件形态挂载，Remote 面不需要其具体类型。
export declare const plugin: (...args: unknown[]) => unknown
declare const _default: (...args: unknown[]) => unknown
export default _default
`,
}

/** stubs 的 paths 映射（root 与 package 两级 tsconfig 共用同一组裸模块名）。 */
const STUB_PATH_ENTRIES: Record<string, string[]> = {
  '@deepseek-ai/dsh-session': ['../../stubs/dsh-session.d.ts'],
  '@deepseek-ai/dsh-session/*': ['../../stubs/dsh-session.d.ts'],
  '@deepseek-ai/dsh-session-persistence-jsonl': ['../../stubs/session-persistence-jsonl.d.ts'],
  '@deepseek-ai/dsh-session-persistence-jsonl/*': ['../../stubs/session-persistence-jsonl.d.ts'],
  '@deepseek-ai/dsh-tools': ['../../stubs/dsh-tools.d.ts'],
  '@deepseek-ai/dsh-tools/*': ['../../stubs/dsh-tools.d.ts'],
  '@deepseek-ai/dsh-skill': ['../../stubs/dsh-skill.d.ts'],
  '@deepseek-ai/dsh-skill/*': ['../../stubs/dsh-skill.d.ts'],
  '@deepseek-ai/dsh-llm': ['../../stubs/dsh-llm.d.ts'],
  '@deepseek-ai/dsh-llm/*': ['../../stubs/dsh-llm.d.ts'],
}

function stubPaths(prefix: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(STUB_PATH_ENTRIES)) {
    out[key] = value.map((p) => prefix + p.slice('../../'.length))
  }
  return out
}

/* ── 工作区配置（spike ws 配置原样固化） ── */

const HOST_TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    lib: ['ES2022', 'DOM', 'DOM.Iterable'],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['node'],
    allowImportingTsExtensions: true,
    paths: {
      '@dsh-onto/core': ['./packages/backend/src/core/index.ts'],
      '@dsh-onto/runtime': ['./packages/backend/src/runtime/index.ts'],
      '@dsh-onto/runtime/*': ['./packages/backend/src/runtime/*'],
      '@deepseek-ai/dsh-typert-protocol': ['./packages/typert-protocol/src/index.ts'],
      '@deepseek-ai/dsh-typert-protocol/*': ['./packages/typert-protocol/src/*'],
      ...stubPaths('./'),
    },
  },
  files: [],
  references: [{ path: './packages/backend/tsconfig.json' }, { path: './packages/typert-protocol/tsconfig.json' }],
}

const BACKEND_TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    lib: ['ES2022', 'DOM', 'DOM.Iterable'],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['node'],
    paths: {
      '@dsh-onto/core': ['./src/core/index.ts'],
      '@dsh-onto/runtime': ['./src/runtime/index.ts'],
      '@dsh-onto/runtime/*': ['./src/runtime/*'],
      '@deepseek-ai/dsh-typert-protocol': ['../typert-protocol/src/index.ts'],
      '@deepseek-ai/dsh-typert-protocol/*': ['../typert-protocol/src/*'],
      ...stubPaths('../../'),
    },
    allowImportingTsExtensions: true,
  },
  include: ['src/**/*.ts'],
}

const PROTOCOL_TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    lib: ['ESNext', 'DOM', 'DOM.Iterable'],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    allowImportingTsExtensions: true,
  },
  include: ['src/**/*.ts'],
}

/** 生成工作区的边界类型聚合（相对路径；真包同构面见 backend/src/types.ts）。 */
const FACADE_TYPES = `// typert-gen facade：边界类型聚合导出（public non-root type subpath 要求）
export * from './core/index.ts'
export * from './runtime/index.ts'
export * from './backend/source-face.ts'
export type * from './runtime/agent-tools.ts'
export type * from './runtime/agent-skills.ts'
export type * from './runtime/agent-experts.ts'
`

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

/** 幂等 junction（Windows 免管理员；lstat 视角存在即跳过，含悬空链）。 */
function ensureJunction(link: string, target: string): void {
  try {
    lstatSync(link)
    return
  } catch {
    /* missing */
  }
  if (!existsSync(target)) {
    console.warn(`[typert-gen] 跳过 junction（目标缺失）：${link} -> ${target}`)
    return
  }
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link, 'junction')
}

function main(): void {
  const realManifest = JSON.parse(readFileSync(join(ROOT, 'backend', 'package.json'), 'utf8')) as {
    name: string
    version: string
  }

  // 1) 重建包树（绝不 rm node_modules——junction 穿透 rmSync 有误删真身前科，链接幂等重建）
  rmSync(join(WS, 'packages'), { recursive: true, force: true })
  mkdirSync(join(WS, 'packages', 'backend', 'src'), { recursive: true })
  mkdirSync(join(WS, 'packages', 'typert-protocol'), { recursive: true })

  // 2) 源码复制：三包同包（typert 分析只扫包目录内）+ harness 协议包
  cpSync(join(ROOT, 'backend', 'src'), join(WS, 'packages', 'backend', 'src', 'backend'), { recursive: true })
  cpSync(join(ROOT, 'core', 'src'), join(WS, 'packages', 'backend', 'src', 'core'), { recursive: true })
  cpSync(join(ROOT, 'runtime', 'src'), join(WS, 'packages', 'backend', 'src', 'runtime'), { recursive: true })
  cpSync(join(HARNESS, 'packages', 'typert', 'protocol', 'src'), join(WS, 'packages', 'typert-protocol', 'src'), {
    recursive: true,
  })

  // 3) 配置与聚合面
  writeJson(join(WS, 'tsconfig.host.json'), HOST_TSCONFIG)
  writeJson(join(WS, 'packages', 'backend', 'tsconfig.json'), BACKEND_TSCONFIG)
  writeJson(join(WS, 'packages', 'typert-protocol', 'tsconfig.json'), PROTOCOL_TSCONFIG)
  cpSync(
    join(HARNESS, 'packages', 'typert', 'protocol', 'package.json'),
    join(WS, 'packages', 'typert-protocol', 'package.json'),
  )
  // facade 清单：真包名/版本 + typert 契约 exports/files（validateExport 读这份）
  writeJson(join(WS, 'packages', 'backend', 'package.json'), {
    name: realManifest.name,
    version: realManifest.version,
    type: 'module',
    exports: {
      '.': './lib/backend/index.js',
      './typert': { types: './lib/typert.host.d.ts', default: './lib/typert.host.js' },
      './remote': { types: './lib/typert.remote-client.d.ts', default: './lib/typert.remote-client.js' },
      './types': './lib/types.js',
    },
    files: [
      'lib/typert.host.js',
      'lib/typert.host.d.ts',
      'lib/typert.remote-client.js',
      'lib/typert.remote-client.d.ts',
      'lib/typert.remote-client.d.ts.map',
      'lib/types.js',
      'lib/types.d.ts',
    ],
  })
  writeFileSync(join(WS, 'packages', 'backend', 'src', 'types.ts'), FACADE_TYPES)
  mkdirSync(join(WS, 'stubs'), { recursive: true })
  for (const [name, text] of Object.entries(STUBS)) writeFileSync(join(WS, 'stubs', name), text)

  // 4) node_modules junction（spike 同组：裸解析 + @types/node 类型根）
  ensureJunction(join(WS, 'node_modules', '@types'), join(ROOT, 'backend', 'node_modules', '@types'))
  ensureJunction(join(WS, 'node_modules', 'yaml'), join(ROOT, 'core', 'node_modules', 'yaml'))
  ensureJunction(join(WS, 'node_modules', 'zod'), join(ROOT, 'backend', 'node_modules', 'zod'))
  ensureJunction(join(WS, 'node_modules', '@deepseek-ai', 'cordis'), join(HARNESS, 'vendor', 'cordis'))
  ensureJunction(join(WS, 'node_modules', '@deepseek-ai', 'dsh-brand'), join(HARNESS, 'packages', 'util', 'brand'))
  ensureJunction(join(WS, 'node_modules', '@deepseek-ai', 'dsh-error'), join(HARNESS, 'packages', 'util', 'error'))
  ensureJunction(
    join(WS, 'node_modules', '@deepseek-ai', 'dsh-util-values'),
    join(HARNESS, 'packages', 'util', 'values'),
  )

  // 5) 生成 + 产物落真包
  try {
    const generator = new WorkspaceTypertGenerator(WS, { checkDiagnostics: false, rejectBuildOutputs: false })
    const artifacts = generator.generateContributors(['host'])
    writeWorkspaceArtifacts(WS, artifacts)
    mkdirSync(BACKEND_LIB, { recursive: true })
    const written: string[] = []
    for (const artifact of artifacts) {
      if (artifact.package !== realManifest.name) continue
      for (const file of [
        'typert.host.js',
        'typert.host.d.ts',
        'typert.remote-client.js',
        'typert.remote-client.d.ts',
        'typert.remote-client.d.ts.map',
      ]) {
        cpSync(join(WS, 'packages', 'backend', 'lib', file), join(BACKEND_LIB, file))
        written.push(file)
      }
      const methods = artifact.remote === undefined ? 0 : (artifact.remote.js.match(/kind: 'direct'/g) ?? []).length
      console.log(
        `[typert-gen] ${artifact.package} face=${artifact.face} remote=${artifact.remote !== undefined ? 'yes' : 'no'} methods=${methods}`,
      )
    }
    if (written.length === 0) throw new Error(`未产出 ${realManifest.name} 的 typert 工件（discover 为空？）`)
    console.log(`[typert-gen] OK -> backend/lib/（${written.length} 文件）`)
  } catch (error) {
    if (error instanceof TypertAnalysisError || error instanceof TypertEmitError) {
      console.error(`[typert-gen] GEN_FAIL ${error.name}: ${error.message}`)
      process.exit(1)
    }
    throw error
  }
}

main()
