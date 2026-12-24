/**
 * ID 命名与属性引用语法（规范 §3.3）。
 *
 * `<TYPE>-<PKG_TAG>-<NAME>`  例：OBJ-AML-ACCOUNT、RULE-AML-SCORE-FANOUT
 * `dict-<slug>`              例：dict-txn-type
 * 属性引用：`<OBJ|REL ID>.<attrName>`
 */
import { createHash } from 'node:crypto'

export const ID_TYPES = [
  'PKG',
  'OBJ',
  'REL',
  'BHV',
  'RULE',
  'SKL',
  'SCN',
  'TOOL',
  'FM',
  'SRC',
  'SM',
  'AGT',
  'AUD',
  // 三层本体 K 层（ontology-three-layer P1）：术语为正式知识要素
  'TERM',
  // 类型判定指引（ontology-modeling-type-guide）全量统一：
  // K 层对象/关系改 KOBJ/R（批 5 迁移存量），行为 BHV→BEHAVIOR，O4/O5 新层 PLAN/QUERY。
  // 旧 OBJ/REL/BHV 永久保留解析——ISSUED 旧版本包不可变、须持续可加载。
  'KOBJ',
  'R',
  'BEHAVIOR',
  'PLAN',
  'QUERY',
] as const

export type IdType = (typeof ID_TYPES)[number]

/** 允许未被引用的派生端点前缀（§7.1 warn 豁免）。 */
/** 入口/派生物天然无上游引用，豁免 ID_UNREFERENCED（SCN 是场景入口，同理；
 *  SRC-/SM- 是绑定入口层：api-source/源映射由转换引擎与发布工具消费，
 *  包内没有也不会有引用位——待 source-map 增加 source 回引字段后可收紧）。 */
export const UNREFERENCED_EXEMPT_PREFIXES = ['AGT-', 'AUD-', 'TOOL-', 'SCN-', 'SRC-', 'SM-'] as const

const ID_PATTERN = /^[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*$/
const DICT_PATTERN = /^dict-[a-z0-9]+(?:-[a-z0-9]+)*$/
const ATTR_REF_PATTERN = /^([A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*)\.([A-Za-z_][A-Za-z0-9_]*)$/
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 判断字符串是否是本体 ID（`TYPE-TAG-NAME` 或 `dict-<slug>`）。
 */
export function isOntoId(value: string): boolean {
  return ID_PATTERN.test(value) || DICT_PATTERN.test(value)
}

/**
 * 判断字符串是否是合法的字典 ID。
 */
export function isDictId(value: string): boolean {
  return DICT_PATTERN.test(value)
}

/**
 * 校验 `<TYPE>-<PKG_TAG>-<NAME>` 语法；返回解析出的类型前缀，非法返回 null。
 */
export function parseIdType(value: string): IdType | null {
  if (!ID_PATTERN.test(value)) return null
  const prefix = value.split('-')[0]
  return (ID_TYPES as readonly string[]).includes(prefix) ? (prefix as IdType) : null
}

/**
 * 校验 ID 语法是否符合 §3.3（含类型前缀合法性）。
 */
export function isValidId(value: string): boolean {
  if (DICT_PATTERN.test(value)) return true
  return parseIdType(value) !== null
}

/**
 * 判断是否是合法 slug（包短名、字典名等）。
 */
export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value)
}

export interface AttrRef {
  ownerId: string
  attrName: string
}

/**
 * 解析属性引用 `<OBJ|REL ID>.<attrName>`；非引用返回 null。
 */
export function parseAttrRef(value: string): AttrRef | null {
  const m = ATTR_REF_PATTERN.exec(value)
  if (!m) return null
  return { ownerId: m[1], attrName: m[2] }
}

/**
 * 从任意文本中提取所有形如 `<ID>.<attr>` 的属性引用。
 */
export function extractAttrRefs(text: string): AttrRef[] {
  const out: AttrRef[] = []
  const re = /[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*\.[A-Za-z_][A-Za-z0-9_]*/g
  for (const m of text.matchAll(re)) {
    const ref = parseAttrRef(m[0])
    if (ref) out.push(ref)
  }
  return out
}

/**
 * 从任意文本中提取所有本体 ID 引用（不含属性引用的 owner 部分单独处理）。
 */
export function extractIdRefs(text: string): string[] {
  const out: string[] = []
  const re = /\b(?:[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*|dict-[a-z0-9]+(?:-[a-z0-9]+)*)\b/g
  for (const m of text.matchAll(re)) {
    if (isValidId(m[0])) out.push(m[0])
  }
  return out
}

/** 记录 ID 共用派生：sha256 截 128-bit（32 hex）——原 32-bit FNV 可离线定向碰撞，
 * 撞 id 后 writeFileSync 无独占标志会覆盖他人记录（round-13 major）。 */
function recordId(prefix: string, seed: string): string {
  return `${prefix}-${createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32)}`
}

/** 生成候选记录 ID（知识库运行时用；非 Schema ID）。 */
export function draftCandidateId(seed: string): string {
  return recordId('dc', seed)
}

/** 生成 K 层草案候选记录 ID（knowledge/queue/candidates.json 用；非 Schema ID）。 */
export function kDraftCandidateId(seed: string): string {
  return recordId('kd', seed)
}

/** 生成知识原料记录 ID。 */
export function knowledgeSourceId(seed: string): string {
  return recordId('ks', seed)
}
