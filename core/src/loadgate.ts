/**
 * 运行时加载门禁（规范 §8.1）：
 * 缺 manifest / 指纹不符 / 未派生 → 拒绝加载（DERIVED_DRIFT）。
 * 场景执行与规则加载前必须过此门禁；重新派生可恢复。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readManifest, sha256Text, sourceDigestOf, sourceFileSha256 } from './derive.js'
import { isSafeRelPath, listSourceFiles, readPackageMeta, readSourceFile } from './store.js'
import { verifyPackageManifest, type TrustRoot } from './trust.js'
import { resolveKnowledgeBinding } from './knowledge-ref.js'
import type { LoadGateResult, PackageMeta } from './types.js'

/** manifest 条目路径必须是安全 rel（tool-face-policy P2.1 读写成对）；恶意清单直接漂移拒绝。 */
function safeEntryPath(rel: string): boolean {
  return isSafeRelPath(rel)
}

/**
 * 校验派生链指纹。任何不一致都拒绝加载，错误码 `DERIVED_DRIFT`。
 * opts.trustRoot 在手时另验 `derived/manifest` 签名（raas §2.2 他证链，fail-closed）。
 */
export function verifyDerived(versionDir: string, opts?: { trustRoot?: TrustRoot }): LoadGateResult {
  const manifest = readManifest(versionDir)
  if (manifest === null) {
    return { ok: false, code: 'DERIVED_DRIFT', reason: 'missing manifest (never derived)' }
  }

  // 元数据 fail-loud（raas §2.2）：元数据不可读不再静默兜底——锚点与签名校验必须能执行。
  let meta: PackageMeta
  try {
    meta = readPackageMeta(versionDir)
  } catch (e) {
    return { ok: false, code: 'DERIVED_DRIFT', reason: `package meta unreadable: ${(e as Error).message}` }
  }

  // 源指纹：逐一比对 + 聚合摘要 + 清单完整性（磁盘上多出的源文件也算漂移）
  const onDisk = listSourceFiles(versionDir)
  const listed = new Set(manifest.sources.map((e) => e.path))
  for (const rel of onDisk) {
    if (!listed.has(rel)) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `source file not in manifest: ${rel}` }
    }
  }
  for (const entry of manifest.sources) {
    if (!safeEntryPath(entry.path)) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `unsafe manifest path: ${entry.path}` }
    }
    const full = join(versionDir, entry.path)
    if (!existsSync(full)) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `source file missing: ${entry.path}` }
    }
    const actual = sourceFileSha256(entry.path, readSourceFile(versionDir, entry.path))
    if (actual !== entry.sha256) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `source fingerprint mismatch: ${entry.path}` }
    }
  }
  const digest = sourceDigestOf(manifest.sources)
  if (digest !== manifest.sourceDigest) {
    return { ok: false, code: 'DERIVED_DRIFT', reason: 'sourceDigest mismatch' }
  }

  // 跨层指纹（ontology-three-layer P2）：B 派生 manifest 绑定 K 快照摘要；
  // K 绑定漂移/缺失视为拒绝加载（快照语义：K 新版本不影响已绑定 B）。
  if (meta.knowledgeRef !== undefined) {
    const kres = resolveKnowledgeBinding(versionDir, meta)
    if (kres !== null && kres.ok) {
      if (manifest.knowledgeRef === undefined) {
        return { ok: false, code: 'DERIVED_DRIFT', reason: 'manifest knowledgeRef missing (re-derive after K binding resolved)' }
      }
      const want = manifest.knowledgeRef
      const got = kres.binding
      if (
        want.kver !== got.kver
        || want.contentDigest !== got.contentDigest
        || want.version !== got.version
        || want.namespace !== got.namespace
      ) {
        return {
          ok: false,
          code: 'DERIVED_DRIFT',
          reason:
            `knowledge binding mismatch: manifest ${want.kver}@${want.contentDigest.slice(0, 8)}`
            + ` ↔ resolved ${got.kver}@${got.contentDigest.slice(0, 8)}`,
        }
      }
    } else if (manifest.knowledgeRef !== undefined) {
      return {
        ok: false,
        code: 'DERIVED_DRIFT',
        reason:
          'knowledge binding unresolved: '
          + (kres === null ? 'missing knowledgeRef' : `${kres.code}: ${kres.reason}`),
      }
    }
  } else if (manifest.knowledgeRef !== undefined) {
    return {
      ok: false,
      code: 'DERIVED_DRIFT',
      reason: 'manifest knowledgeRef present but package.yaml has no knowledgeRef',
    }
  }

  // 派生物指纹
  for (const entry of manifest.derived) {
    if (!safeEntryPath(entry.path)) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `unsafe manifest path: ${entry.path}` }
    }
    const full = join(versionDir, entry.path)
    if (!existsSync(full)) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `derived file missing: ${entry.path}` }
    }
    const actual = sha256Text(readFileSync(full, 'utf8'))
    if (actual !== entry.sha256) {
      return { ok: false, code: 'DERIVED_DRIFT', reason: `derived fingerprint mismatch: ${entry.path}` }
    }
  }

  // 库外锚点：仅当最后一条签发记录属于**当前版本**时才校验——
  // fork 会原样携带上一版本的 issueRecord（含其 manifestDigest），
  // 旧版本锚点对新 manifest 必然失配，不得阻断新版本门禁（D15）。
  const last = meta.issueRecord[meta.issueRecord.length - 1]
  if (last && last.version === meta.version && last.manifestDigest) {
    const manifestSha = sha256Text(readFileSync(join(versionDir, 'derived/manifest.yaml'), 'utf8'))
    if (manifestSha !== last.manifestDigest) {
      return {
        ok: false,
        code: 'DERIVED_DRIFT',
        reason: 'manifest anchor mismatch (manifest itself was altered)',
      }
    }
  }

  // 他证链（raas §2.2）：信任根在手时验 derived/manifest 签名，fail-closed——
  // ISSUED 包必须持有效签名（删签名 = 他证链缺失即漂移）；可改版本带签名的也必须有效。
  if (opts?.trustRoot !== undefined) {
    const sigResult = verifyPackageManifest(versionDir, opts.trustRoot)
    const unsigned = sigResult.checks.some((c) => c.name === 'signature-present' && !c.ok)
    if (!sigResult.ok && (meta.status === 'ISSUED' || !unsigned)) {
      const failed = sigResult.checks.filter((c) => !c.ok).map((c) => c.name).join(', ')
      return { ok: false, code: 'DERIVED_DRIFT', reason: `manifest signature failed (${failed})` }
    }
  }

  return { ok: true, manifest }
}
