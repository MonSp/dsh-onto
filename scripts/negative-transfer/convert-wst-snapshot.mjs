#!/usr/bin/env node
/**
 * T2 Q11 供数：campus-waste 快照 API 行 → RuntimeDataset（CLI run 直用）。
 *
 * 背景：
 * - `examples/campus-waste-api-snapshot.json` 是快照 API 源行（bins/routes/dumps/candidates），
 *   不是 RuntimeDataset；`source map preview --dir packages/wst-ops/1.1.0 --data <snapshot> --strict`
 *   实测 counts.candidates=0（包的 source-maps 把候选映射到 `alerts` 集合，而快照用 `candidates`
 *   且无 alertId / features 路径），因此不能直接把快照交给 sourcemap 转换。
 * - 本脚本复用 `scripts/adapt-campus-waste-api.mjs` 的结构适配口径（对象/关系/行为 + 同桶候选
 *   去重保留首条），并补齐 WST 场景 CLI run 所需的三项候选特征（场景无 prep.features）：
 *     fillRatio  = bin.fillLevel
 *     mixCount   = bin.mixEvents.length
 *     hazardFlag = bin.wasteType === 'hazardous' ? 1 : 0
 *   该口径与包内 replay 夹具一致（packages/wst-ops/1.1.0/fixtures/replay-SCN-WST-HAZARD-MIX.json
 *   中 ALERT-BIN-01/02/03 的 fillRatio/mixCount/hazardFlag 与上式逐项相等）。
 * - 对象 attrs 必须补齐 O1 必填属性（OBJ-WST-BIN.binId/binNo、OBJ-WST-ROUTE.routeId/routeNo），
 *   否则 INSTANCE_SCHEMA 审计不过（实测：旧 adapt 脚本缺 binId/routeNo，且把 routeId 写成 routeNo）。
 * - 同桶去重（适配层合同）会把快照后到的 `CAND-BIN-04`（binId=BIN-02，tags=cleared-whitelist）
 *   丢弃 → 原 Q11「CAND-BIN-04 未进入候选」对排除规则不敏感，不成立。`--probe-cleared-candidate`
 *   用于生成等价可验证的 WST 排除题数据集（给指定主候选打 cleared-whitelist 标，由
 *   RULE-WST-EXCL-CLEARED 决定其去留）；默认不写该标（纯适配产物）。
 *
 * 用法：
 *   node scripts/negative-transfer/convert-wst-snapshot.mjs \
 *     --in examples/campus-waste-api-snapshot.json \
 *     --out scripts/negative-transfer/questions/q11.json \
 *     [--probe-cleared-candidate CAND-BIN-02]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const KNOWN_FLAGS = new Set(['in', 'out', 'probe-cleared-candidate'])
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--')) {
    const eq = a.indexOf('=')
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2)
    if (!KNOWN_FLAGS.has(name)) {
      console.error(`unknown flag: ${a}（支持 --in / --out / --probe-cleared-candidate）`)
      process.exit(2)
    }
    let v
    if (eq >= 0) {
      v = a.slice(eq + 1)
    } else {
      v = argv[++i]
      if (v === undefined || v.startsWith('--')) {
        console.error(`--${name} 需要值`)
        process.exit(2)
      }
    }
    if (v === '') {
      console.error(`--${name} 需要非空值`)
      process.exit(2)
    }
    flags[name] = v
  } else {
    positional.push(a)
  }
}
if (positional.length > 2) {
  console.error(`unexpected positional argument: ${positional[2]}（最多 2 个位置参数：in out）`)
  process.exit(2)
}
const inPath = flags['in'] ?? positional[0]
const outPath = flags['out'] ?? positional[1]
if (!inPath || !outPath) {
  console.error(
    'usage: convert-wst-snapshot.mjs --in <snapshot.json> --out <runtime-dataset.json> '
    + '[--probe-cleared-candidate <candidateId>]',
  )
  process.exit(2)
}
const probeCandidate = flags['probe-cleared-candidate']

const raw = JSON.parse(readFileSync(resolve(inPath), 'utf8'))

/** 对象实体：同 binId 后写覆盖前写（实体快照语义 = 最新状态）。 */
const binsById = new Map()
for (const b of raw.bins ?? []) binsById.set(b.binId, b)

const objects = []
for (const b of binsById.values()) {
  objects.push({
    id: b.binId,
    type: 'OBJ-WST-BIN',
    attrs: {
      binId: b.binId,
      binNo: b.binNo,
      zone: b.zone,
      wasteType: b.wasteType,
      fillLevel: b.fillLevel,
      lastEmptiedAt: b.lastEmptiedAt ?? null,
    },
  })
}
for (const r of raw.routes ?? []) {
  objects.push({
    id: r.routeId,
    type: 'OBJ-WST-ROUTE',
    attrs: {
      routeId: r.routeId,
      routeNo: r.routeNo,
      stopCount: r.stopCount,
      plannedMinutes: r.plannedMinutes,
    },
  })
}

const relations = []
for (const r of raw.routes ?? []) {
  for (const binId of r.covers ?? []) {
    relations.push({ id: `R-${r.routeId}-${binId}`, type: 'REL-WST-COVERS', from: r.routeId, to: binId })
  }
}

const behaviors = []
;(raw.dumps ?? []).forEach((d, i) => {
  behaviors.push({
    id: `B-DUMP-${i + 1}`,
    type: 'BHV-WST-DUMP',
    anchorRef: d.binId,
    objectRef: d.binId,
    occurredAt: new Date(d.at).toISOString(),
  })
})
for (const b of binsById.values()) {
  ;(b.mixEvents ?? []).forEach((m, i) => {
    behaviors.push({
      id: `B-MIX-${b.binId}-${i + 1}`,
      type: 'BHV-WST-MIX',
      anchorRef: b.binId,
      objectRef: b.binId,
      occurredAt: new Date(m.at).toISOString(),
    })
  })
}

// 候选：同 binId 去重——保留首条主候选，丢弃后到重复项（与 adapt-campus-waste-api.mjs 同口径）
const candByBin = new Map()
const dedupedIds = []
for (const c of raw.candidates ?? []) {
  if (!binsById.has(c.binId)) continue
  if (candByBin.has(c.binId)) {
    dedupedIds.push(c.candidateId)
    continue
  }
  candByBin.set(c.binId, c)
}

let probeTagged = null
const candidates = [...candByBin.values()].map((c) => {
  const bin = binsById.get(c.binId)
  const tags = Array.isArray(c.tags) ? [...c.tags] : []
  if (probeCandidate !== undefined && c.candidateId === probeCandidate) {
    if (!tags.includes('cleared-whitelist')) tags.push('cleared-whitelist')
    probeTagged = c.candidateId
  }
  return {
    candidateId: c.candidateId,
    objectRef: c.binId,
    features: {
      fillRatio: bin.fillLevel,
      mixCount: (bin.mixEvents ?? []).length,
      hazardFlag: bin.wasteType === 'hazardous' ? 1 : 0,
    },
    tags,
  }
})
if (probeCandidate !== undefined && probeTagged === null) {
  console.error(`--probe-cleared-candidate ${probeCandidate} 不在去重后的候选集内（候选: ${candidates.map((c) => c.candidateId).join(', ')}）`)
  process.exit(2)
}

const outDataset = { objects, relations, behaviors, candidates }
writeFileSync(resolve(outPath), `${JSON.stringify(outDataset, null, 2)}\n`, 'utf8')
console.log(
  JSON.stringify(
    {
      ok: true,
      in: resolve(inPath),
      out: resolve(outPath),
      counts: {
        objects: objects.length,
        relations: relations.length,
        behaviors: behaviors.length,
        candidates: candidates.length,
      },
      dedupedCandidates: dedupedIds,
      probeClearedCandidate: probeTagged,
    },
    null,
    2,
  ),
)
