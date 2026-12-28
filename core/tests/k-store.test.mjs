/** 三层本体 K 层（知识本体 store）验收：时间线版本 / TAG 注册 / 治理状态机 / 草案物化 / 防篡改 / CLI。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KStore, KStoreError, validateKnowledgeSnapshot, emptyKnowledgeSnapshot, loadYaml, dumpYaml } from '../dist/index.js'
import { rmWorkspace, REPO_ROOT } from './helpers.mjs'

const CLI = join(REPO_ROOT, 'core', 'dist', 'cli.js')

function mkRoot() {
  return mkdtempSync(join(tmpdir(), 'dsh-onto-k-'))
}

function expectK(fn, code) {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof KStoreError, `期望 KStoreError，得到 ${e}`)
    assert.equal(e.code, code)
    return e
  }
  assert.fail(`期望抛出 ${code}`)
}

function objDraft(tag, name, payload = {}, extra = {}) {
  return {
    tag,
    targetKind: 'ObjectType',
    name,
    payload: { name, attributes: [], ...payload },
    confidence: 0.9,
    ...extra,
  }
}

function runCli(argv) {
  return spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
}

/* ── 初始化与 TAG 注册 ─────────────────────────────────────────────────── */

test('KStore：布局与索引默认值；TAG 注册幂等/校验；未登记 TAG 拒入队列', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    assert.equal(existsSync(join(root, 'knowledge', 'index.yaml')), true)
    assert.equal(existsSync(join(root, 'knowledge', 'versions')), true)
    assert.equal(existsSync(join(root, 'knowledge', 'queue', 'candidates.json')), true)
    const idx = k.loadIndex()
    assert.equal(idx.kind, 'KnowledgeIndex')
    assert.equal(idx.namespace, 'default')
    assert.equal(idx.activeVersion, null)
    assert.equal(idx.nextSeq, 1)
    assert.deepEqual(idx.tags, [])

    const first = k.registerTag('wst', { description: '市容域', registeredBy: '运营' })
    assert.equal(first.tag, 'WST')
    assert.equal(first.description, '市容域')
    assert.equal(first.registeredBy, '运营')
    const again = k.registerTag('WST')
    assert.equal(again.registeredAt, first.registeredAt, '重复注册幂等')
    assert.equal(k.listTags().length, 1)
    assert.deepEqual(k.loadIndex().tags.map((t) => t.tag), ['WST'])

    expectK(() => k.registerTag('bad tag'), 'K_BAD_TAG')
    expectK(() => k.registerTag(''), 'K_BAD_TAG')
    expectK(() => k.registerTag('1ABC'), 'K_BAD_TAG')
    expectK(() => k.registerTag('ABCDEFGHIJKLM'), 'K_BAD_TAG')

    expectK(() => k.addDraft(objDraft('AML', '账户')), 'K_TAG_UNREGISTERED')
    expectK(
      () => k.addDraft({ tag: 'WST', targetKind: 'ScoreRule', name: '规则', payload: {}, confidence: 0.9 }),
      'K_BAD_DRAFT',
    )
    expectK(
      () => k.addDraft({ tag: 'WST', targetKind: 'ObjectType', name: '对象', payload: {}, confidence: Number.NaN }),
      'K_BAD_DRAFT',
    )
    // 新命名空间显式传入
    const k2 = new KStore(join(root, 'second'), { namespace: 'tenant-a' })
    assert.equal(k2.loadIndex().namespace, 'tenant-a')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 队列语义：幂等 / 强制人审 / 结论拦截 / 编辑 / 驳回重提 / merge ────────── */

test('K 草案队列：幂等（pending 就地更新）/ forcedReview / 结论拦截 / 驳回重提 / 编辑 / merge', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('WST')
    const c1 = k.addDraft(objDraft('WST', '桶', { attributes: [{ name: 'binId', type: 'string' }] }, { confidence: 0.6 }))
    assert.equal(c1.status, 'pending')
    assert.equal(c1.forcedReview, true, 'confidence < 0.75 强制人审')
    assert.equal(c1.tag, 'WST')
    assert.equal(c1.layer, 'O1')
    assert.match(c1.id, /^kd-/)

    // 同 key（TAG+targetKind+name）pending 重提 → 就地更新载荷/置信度
    const c2 = k.addDraft(
      objDraft('WST', '桶', { attributes: [{ name: 'binId', type: 'string' }, { name: 'fillLevel', type: 'float' }] }, { confidence: 0.9 }),
    )
    assert.equal(c2.id, c1.id)
    assert.equal(c2.forcedReview, false)
    assert.equal(c2.payload.attributes.length, 2)
    assert.equal(k.listCandidates({ tag: 'WST', status: 'pending' }).length, 1)

    // 结论性表述：标 conclusionLike，批准被拒（只能落业务包 RedLine，不进入 K）
    const bad = k.addDraft({ ...objDraft('WST', '次品认定结果'), rationale: '该桶认定违规' })
    assert.equal(bad.conclusionLike, true)
    expectK(() => k.reviewCandidate(bad.id, 'approve'), 'CONCLUSION_BLOCKED')
    const rejected = k.reviewCandidate(bad.id, 'reject', { reviewedBy: '审核员' })
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.reviewedBy, '审核员')
    // rejected 不挡同名重提（恢复路径）：新 id（retry 盐），pending
    const retry = k.addDraft(objDraft('WST', '次品认定结果', {}, { rationale: '重提（仍含认定）' }))
    assert.notEqual(retry.id, bad.id)
    assert.equal(retry.status, 'pending')

    // 编辑：仅 pending；改名同步 payload.name；改置信度重算 forcedReview；非法置信度拒
    const edited = k.updateCandidate(c1.id, { name: '垃圾桶', confidence: 0.5 })
    assert.equal(edited.name, '垃圾桶')
    assert.equal(edited.payload.name, '垃圾桶')
    assert.equal(edited.forcedReview, true)
    expectK(() => k.updateCandidate(c1.id, { confidence: 2 }), 'BAD_CONFIDENCE')
    expectK(() => k.updateCandidate(bad.id, { name: '改驳回件' }), 'K_CANDIDATE_FINALIZED')

    // merge：仅 pending + 必填 mergeIntoName；merged 不可驳回
    const m1 = k.addDraft(objDraft('WST', '可并入对象'))
    expectK(() => k.reviewCandidate(m1.id, 'merge'), 'MERGE_TARGET_REQUIRED')
    const merged = k.reviewCandidate(m1.id, 'merge', { mergeIntoName: '垃圾桶', reviewedBy: '审核员' })
    assert.equal(merged.status, 'merged')
    assert.equal(merged.payload.mergeInto, '垃圾桶')
    expectK(() => k.reviewCandidate(m1.id, 'reject'), 'K_CANDIDATE_FINALIZED')

    // 批准 → approve 后再驳回：保留原批准人/时间到 approvedBy/approvedAt
    const ap = k.addDraft(objDraft('WST', '待批对象'))
    k.reviewCandidate(ap.id, 'approve', { reviewedBy: '审核员', approvalDigest: 'dig-1' })
    const back = k.reviewCandidate(ap.id, 'reject', { reviewedBy: '复核员' })
    assert.equal(back.status, 'rejected')
    assert.equal(back.approvedBy, '审核员')
    assert.equal(back.approvalDigest, 'dig-1')
    assert.equal(back.reviewedBy, '复核员')

    expectK(() => k.getCandidate('kd-missing'), 'K_CANDIDATE_NOT_FOUND')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 物化：时间线 / 不可变快照 / 引用解析 / 更新 ─────────────────────────── */

test('K 物化：approved → 新不可变 K 版本；时间线只追加；pending 跳过；重复 ID/断引用逐条跳过', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('WST')
    const dict = k.addDraft({
      tag: 'WST',
      targetKind: 'Dictionary',
      name: '区域',
      payload: { id: 'dict-wst-zone', name: '区域', values: ['canteen', 'dorm'], labels: { canteen: '食堂', dorm: '宿舍' } },
      confidence: 0.95,
    })
    const obj = k.addDraft(
      objDraft('WST', '桶', {
        id: 'OBJ-WST-BIN',
        idRule: '<binNo>',
        attributes: [
          { name: 'binNo', type: 'string', required: true },
          { name: 'zone', type: 'enum', enumValuesRef: 'dict-wst-zone' },
        ],
      }),
    )
    const rel = k.addDraft({
      tag: 'WST',
      targetKind: 'RelationType',
      name: '桶间相邻',
      payload: { name: '桶间相邻', from: 'OBJ-WST-BIN', to: 'OBJ-WST-BIN' },
      confidence: 0.9,
    })
    const term = k.addDraft({
      tag: 'WST',
      targetKind: 'Term',
      name: '垃圾桶',
      payload: { name: '垃圾桶', aliases: ['垃圾箱', '桶'], description: '市容容器' },
      confidence: 0.9,
    })
    const pending = k.addDraft(objDraft('WST', '待审对象'))

    // pending 未批准：全部跳过 → 不产生版本、不落盘 versions
    const none = k.materialize([dict.id, obj.id, rel.id, term.id, pending.id])
    assert.equal(none.applied.length, 0)
    assert.equal(none.version, null)
    assert.ok(none.skipped.every((s) => s.reason.includes('未经人审批准')))
    assert.equal(k.listVersions().length, 0)

    for (const c of [dict, obj, rel, term]) k.reviewCandidate(c.id, 'approve', { reviewedBy: '审核员' })

    // 干跑：不落盘，累积同语义（后条可见前条插入）
    const preview = k.previewMaterialize([dict.id, obj.id, rel.id, term.id])
    assert.deepEqual(preview.map((p) => p.ok), [true, true, true, true], JSON.stringify(preview))
    assert.equal(k.listVersions().length, 0, 'preview 不产生版本')
    assert.match(preview[0].summary, /Dictionary/)
    assert.match(preview[3].summary, /Term/)

    const first = k.materialize([dict.id, obj.id, rel.id, term.id, pending.id], { createdBy: '运营' })
    assert.deepEqual(first.applied, [dict.id, obj.id, rel.id, term.id])
    assert.equal(first.skipped.length, 1)
    assert.equal(first.version.kver, 'k-1')
    assert.equal(first.version.seq, 1)
    assert.equal(first.version.status, 'DRAFT')
    assert.equal(first.version.parent, null)
    assert.equal(first.version.createdBy, '运营')
    assert.equal(first.version.sources.length, 7, '七源文件入 manifest（批 1 扩三新要素）')
    assert.match(first.version.contentDigest, /^[0-9a-f]{64}$/)
    assert.deepEqual(first.version.appliedDrafts, [dict.id, obj.id, rel.id, term.id])

    const v1 = k.getVersion('k-1')
    assert.equal(v1.snapshot.objects.length, 1)
    assert.equal(v1.snapshot.objects[0].id, 'OBJ-WST-BIN')
    assert.equal(v1.snapshot.relations.length, 1)
    assert.equal(v1.snapshot.terms.length, 1)
    assert.equal(v1.snapshot.terms[0].id, 'TERM-WST-1')
    assert.deepEqual(v1.snapshot.terms[0].aliases, ['垃圾箱', '桶'])
    assert.equal(v1.snapshot.dicts.length, 1)
    assert.equal(v1.snapshot.dicts[0].labels.canteen, '食堂')

    // 候选落 merged 留痕
    const mergedObj = k.getCandidate(obj.id)
    assert.equal(mergedObj.status, 'merged')
    assert.equal(mergedObj.appliedAs, 'OBJ-WST-BIN')
    assert.equal(mergedObj.appliedIn, 'k-1')

    // 第二版：基于 k-1 追加；父指针 k-1；旧版本快照不变
    const area = k.addDraft(objDraft('WST', '片区', { attributes: [{ name: 'areaId', type: 'string' }] }))
    k.reviewCandidate(area.id, 'approve')
    const second = k.materialize([area.id])
    assert.equal(second.version.kver, 'k-2')
    assert.equal(second.version.parent, 'k-1')
    assert.notEqual(second.version.contentDigest, first.version.contentDigest)
    const v2 = k.getVersion('k-2')
    assert.equal(v2.snapshot.objects.length, 2)
    assert.equal(v2.snapshot.objects[1].id, 'OBJ-WST-1')
    assert.equal(k.getVersion('k-1').snapshot.objects.length, 1, '旧版本不可变')

    // update 草案：改写对象名 → 新版本；旧版本保持原名
    const upd = k.addDraft({
      tag: 'WST',
      targetKind: 'ObjectType',
      op: 'update',
      targetId: 'OBJ-WST-BIN',
      name: '垃圾桶改名',
      payload: { name: '垃圾桶' },
      confidence: 0.9,
    })
    k.reviewCandidate(upd.id, 'approve')
    const third = k.materialize([upd.id])
    assert.equal(third.version.kver, 'k-3')
    assert.equal(k.getVersion('k-3').snapshot.objects[0].name, '垃圾桶')
    assert.equal(k.getVersion('k-2').snapshot.objects[0].name, '桶')

    // 重复显式 ID / 断引用 / 未登记 TAG 的显式 ID：逐条跳过，不产生空版本
    const dup = k.addDraft(objDraft('WST', '重复对象', { id: 'OBJ-WST-BIN' }))
    const badRel = k.addDraft({
      tag: 'WST',
      targetKind: 'RelationType',
      name: '断引用关系',
      payload: { name: '断引用关系', from: 'OBJ-WST-MISSING', to: 'OBJ-WST-BIN' },
      confidence: 0.9,
    })
    k.registerTag('AML')
    const foreign = k.addDraft(objDraft('AML', '跨界对象', { id: 'OBJ-OTHER-X' }))
    k.reviewCandidate(dup.id, 'approve')
    k.reviewCandidate(badRel.id, 'approve')
    k.reviewCandidate(foreign.id, 'approve')
    const badBatch = k.materialize([dup.id, badRel.id, foreign.id])
    assert.equal(badBatch.applied.length, 0)
    assert.equal(badBatch.version, null)
    assert.equal(badBatch.skipped.length, 3)
    assert.match(badBatch.skipped[0].reason, /K_DUP_ID/)
    assert.match(badBatch.skipped[1].reason, /K_REF_BROKEN/)
    assert.match(badBatch.skipped[2].reason, /K_TAG_UNREGISTERED/)
    assert.equal(k.listVersions().length, 3, '失败批次不产生版本')

    // 版本引用解析：k-<seq> / 序号 / kver: 前缀 / 内容摘要
    assert.equal(k.resolveVersionRef('k-2'), 'k-2')
    assert.equal(k.resolveVersionRef('2'), 'k-2')
    assert.equal(k.resolveVersionRef('kver:k-2'), 'k-2')
    assert.equal(k.resolveVersionRef(second.version.contentDigest), 'k-2')
    expectK(() => k.resolveVersionRef('k-99'), 'K_VERSION_NOT_FOUND')
    expectK(() => k.resolveVersionRef('nonsense'), 'K_VERSION_NOT_FOUND')
    expectK(() => k.getVersion('k-99'), 'K_VERSION_NOT_FOUND')
    expectK(() => k.materialize(['kd-missing']), 'K_CANDIDATE_NOT_FOUND')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 治理状态机 / 活跃指针 / ISSUED 不可变 / 防篡改 ──────────────────────── */

test('K 治理：DRAFT → IN_REVIEW → ISSUED 不可跳级；人工署名；ISSUED 后不可变；篡改检测', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('WST')
    const c = k.addDraft(objDraft('WST', '桶', { id: 'OBJ-WST-BIN' }))
    k.reviewCandidate(c.id, 'approve')
    const made = k.materialize([c.id])
    const kver = made.version.kver

    // 不可跳级 / 不可回退
    expectK(() => k.transition(kver, 'ISSUED', { issuedBy: '审核员' }), 'K_BAD_TRANSITION')
    const inReview = k.transition(kver, 'IN_REVIEW', { issuedBy: '送审员', note: '送审' })
    assert.equal(inReview.status, 'IN_REVIEW')
    assert.equal(inReview.transitions.length, 1)
    assert.equal(inReview.transitions[0].by, '送审员')
    expectK(() => k.transition(kver, 'IN_REVIEW'), 'K_BAD_TRANSITION')
    expectK(() => k.transition(kver, 'DRAFT'), 'K_BAD_TRANSITION')

    // ISSUED 必须人工署名；agent/llm 拒
    expectK(() => k.transition(kver, 'ISSUED'), 'K_ISSUE_REQUIRES_HUMAN')
    expectK(() => k.transition(kver, 'ISSUED', { issuedBy: 'agent-bot' }), 'K_ISSUE_REQUIRES_HUMAN')
    expectK(() => k.transition(kver, 'ISSUED', { issuedBy: '  ' }), 'K_ISSUE_REQUIRES_HUMAN')
    const issued = k.transition(kver, 'ISSUED', { issuedBy: '验收主持人', note: '首版签发' })
    assert.equal(issued.status, 'ISSUED')
    assert.equal(issued.issuedBy, '验收主持人')
    assert.equal(issued.issuedAt !== undefined, true)
    assert.equal(issued.transitions.length, 2)
    assert.equal(issued.transitions[1].note, '首版签发')
    assert.equal(k.loadIndex().activeVersion, kver, 'ISSUED 成为活跃版本指针')
    // ISSUED 后不可再迁
    expectK(() => k.transition(kver, 'ISSUED', { issuedBy: '验收主持人' }), 'K_BAD_TRANSITION')

    // 新物化基于最新快照追加：活跃指针仍指 k-1，直到 k-2 签发
    const c2 = k.addDraft({ tag: 'WST', targetKind: 'Term', name: '桶位', payload: { name: '桶位' }, confidence: 0.9 })
    k.reviewCandidate(c2.id, 'approve')
    const second = k.materialize([c2.id])
    assert.equal(second.version.kver, 'k-2')
    assert.equal(second.version.parent, kver)
    assert.equal(k.loadIndex().activeVersion, kver, '未签发的新版本不抢占活跃指针')
    k.transition('k-2', 'IN_REVIEW')
    k.transition('k-2', 'ISSUED', { issuedBy: '验收主持人' })
    assert.equal(k.loadIndex().activeVersion, 'k-2')
    // 旧 ISSUED 版本内容保持原样
    assert.equal(k.getVersion('k-1').snapshot.terms.length, 0)
    assert.equal(k.getVersion('k-2').snapshot.terms.length, 1)

    // 防篡改：源文件被改 → verifyVersion 报 K_VERSION_DRIFT；getVersion 拒绝
    assert.equal(k.verifyVersion('k-1').ok, true)
    const objPath = join(root, 'knowledge', 'versions', 'k-1', 'objects.yaml')
    const original = readFileSync(objPath, 'utf8')
    writeFileSync(objPath, `${original}# tampered\n`, 'utf8')
    const drifted = k.verifyVersion('k-1')
    assert.equal(drifted.ok, false)
    assert.equal(drifted.code, 'K_VERSION_DRIFT')
    expectK(() => k.getVersion('k-1'), 'K_VERSION_DRIFT')
    writeFileSync(objPath, original, 'utf8')
    assert.equal(k.verifyVersion('k-1').ok, true)
    expectK(() => k.transition('k-99', 'IN_REVIEW'), 'K_VERSION_NOT_FOUND')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 快照校验规则 ───────────────────────────────────────────────────────── */

test('validateKnowledgeSnapshot：ID 唯一/语法/TAG/引用闭合/属性重复/字典形状', () => {
  const base = emptyKnowledgeSnapshot()
  base.dicts.push({ id: 'dict-zone', name: '区域', values: ['a', 'b'] })
  base.objects.push({
    id: 'OBJ-WST-BIN',
    name: '桶',
    attributes: [
      { name: 'binNo', type: 'string' },
      { name: 'zone', type: 'enum', enumValuesRef: 'dict-zone' },
    ],
  })
  base.relations.push({ id: 'REL-WST-NEAR', name: '相邻', from: 'OBJ-WST-BIN', to: 'OBJ-WST-BIN' })
  base.terms.push({ id: 'TERM-WST-BIN', name: '垃圾桶', aliases: ['桶'] })
  assert.deepEqual(validateKnowledgeSnapshot(base, ['WST']), [])

  const bad = structuredClone(base)
  bad.objects.push({ id: 'OBJ-WST-BIN', name: '重复', attributes: [] })
  bad.objects.push({
    id: 'OBJ-OTHER-X',
    name: '别名',
    attributes: [
      { name: 'dup', type: 'string' },
      { name: 'dup', type: 'enum', enumValuesRef: 'dict-missing' },
      { name: 'ref', type: 'ref', refObject: 'OBJ-WST-MISSING' },
    ],
  })
  bad.relations.push({ id: 'REL-WST-BAD', name: '断', from: 'OBJ-WST-MISSING', to: 'OBJ-WST-BIN' })
  bad.terms.push({ id: 'OBJ-WST-NOTTERM', name: '', aliases: ['ok', 1] })
  bad.dicts.push({ id: 'dict-bad', name: '坏字典', values: ['a', 2] })
  const issues = validateKnowledgeSnapshot(bad, ['WST'])
  const codes = issues.map((i) => i.code)
  assert.ok(codes.includes('K_DUP_ID'), '重复 ID')
  assert.ok(codes.includes('K_REF_BROKEN'), '引用断裂')
  assert.ok(codes.includes('K_ATTR_DUP'), '属性名重复')
  assert.ok(codes.includes('K_BAD_ID'), 'ID 语法/前缀')
  assert.ok(codes.includes('K_TAG_UNREGISTERED'), 'TAG 未登记')
  assert.ok(codes.includes('K_MALFORMED'), '值域/别名形状')
  assert.ok(issues.some((i) => i.message.includes('enumValuesRef') && i.code === 'K_REF_BROKEN'))
  assert.ok(issues.some((i) => i.message.includes('refObject') && i.code === 'K_REF_BROKEN'))
})

/* ── CLI k 命令组 ───────────────────────────────────────────────────────── */

test('CLI k：tag register / draft / queue / review / preview / materialize / transition / show / index', () => {
  const root = mkRoot()
  try {
    let r = runCli(['k', 'tag', 'register', '--tag', 'wst', '--description', '市容域', '--by', '运营', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).tag, 'WST')

    r = runCli(['k', 'tags', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout).map((t) => t.tag), ['WST'])

    // draft 文件（含 BOM 容错）：单条 + 两条对象
    const draftFile = join(root, 'drafts.json')
    writeFileSync(
      draftFile,
      `\uFEFF${JSON.stringify([
        {
          targetKind: 'ObjectType',
          name: '桶',
          payload: { name: '桶', attributes: [{ name: 'binNo', type: 'string' }] },
          confidence: 0.95,
        },
        { targetKind: 'Term', name: '垃圾桶', payload: { name: '垃圾桶', aliases: ['桶'] }, confidence: 0.9 },
      ])}`,
      'utf8',
    )
    r = runCli(['k', 'draft', '--file', draftFile, '--tag', 'WST', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    const added = JSON.parse(r.stdout).added
    assert.equal(added.length, 2)
    assert.equal(added[0].tag, 'WST')
    const ids = added.map((c) => c.id)

    r = runCli(['k', 'queue', '--status', 'pending', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).length, 2)

    // update 命令（改名，同步 payload.name）
    r = runCli(['k', 'update', '--id', ids[0], '--name', '垃圾桶本体', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    const updated = JSON.parse(r.stdout)
    assert.equal(updated.name, '垃圾桶本体')
    assert.equal(updated.payload.name, '垃圾桶本体')

    for (const id of ids) {
      r = runCli(['k', 'review', '--id', id, '--action', 'approve', '--by', '审核员', '--root', root])
      assert.equal(r.status, 0, r.stderr)
      assert.equal(JSON.parse(r.stdout).status, 'approved')
    }

    r = runCli(['k', 'preview', '--ids', ids.join(','), '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout).map((p) => p.ok), [true, true])

    r = runCli(['k', 'materialize', '--ids', ids.join(','), '--by', '运营', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    const mat = JSON.parse(r.stdout)
    assert.equal(mat.version.kver, 'k-1')
    assert.equal(mat.version.status, 'DRAFT')
    assert.deepEqual(mat.applied, ids)

    r = runCli(['k', 'versions', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).length, 1)

    r = runCli(['k', 'show', '--version', 'kver:k-1', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    const shown = JSON.parse(r.stdout)
    assert.equal(shown.manifest.kver, 'k-1')
    assert.equal(shown.snapshot.objects[0].name, '垃圾桶本体')
    assert.equal(shown.snapshot.terms.length, 1)

    r = runCli(['k', 'transition', '--version', 'k-1', '--to', 'IN_REVIEW', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).status, 'IN_REVIEW')

    r = runCli(['k', 'transition', '--version', 'k-1', '--to', 'ISSUED', '--by', 'agent-x', '--root', root])
    assert.notEqual(r.status, 0, 'agent 签发必须失败')
    assert.match(r.stderr, /agent|K_ISSUE_REQUIRES_HUMAN|人工/i)

    r = runCli(['k', 'transition', '--version', 'k-1', '--to', 'ISSUED', '--by', '验收主持人', '--note', '首版', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).status, 'ISSUED')

    r = runCli(['k', 'index', '--root', root])
    assert.equal(r.status, 0, r.stderr)
    const idx = JSON.parse(r.stdout)
    assert.equal(idx.index.activeVersion, 'k-1')
    assert.equal(idx.index.nextSeq, 2)
    assert.equal(idx.versions.length, 1)

    r = runCli(['k', 'nope', '--root', root])
    assert.notEqual(r.status, 0)
    r = runCli(['k', 'show', '--version', 'k-99', '--root', root])
    assert.notEqual(r.status, 0)
  } finally {
    rmWorkspace(root)
  }
})

/* ── 落盘形状（YAML 可读、结构稳定） ────────────────────────────────────── */

test('K 落盘形状：index.yaml / manifest.yaml / 七源文件 YAML 可读', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('WST', { description: '市容' })
    const c = k.addDraft({ tag: 'WST', targetKind: 'Term', name: '桶', payload: { name: '桶', aliases: ['bin'] }, confidence: 0.9 })
    k.reviewCandidate(c.id, 'approve')
    k.materialize([c.id])

    const indexDoc = loadYaml(readFileSync(join(root, 'knowledge', 'index.yaml'), 'utf8'))
    assert.equal(indexDoc.kind, 'KnowledgeIndex')
    assert.equal(indexDoc.tags[0].tag, 'WST')
    const dir = join(root, 'knowledge', 'versions', 'k-1')
    const manifest = loadYaml(readFileSync(join(dir, 'manifest.yaml'), 'utf8'))
    assert.equal(manifest.kind, 'KnowledgeVersionManifest')
    assert.equal(manifest.contentDigest.length, 64)
    assert.deepEqual(manifest.sources.map((s) => s.path).sort(), [
      'behaviors.yaml',
      'dicts.yaml',
      'objects.yaml',
      'relations.yaml',
      'rules.yaml',
      'sources.yaml',
      'terms.yaml',
    ])
    const terms = loadYaml(readFileSync(join(dir, 'terms.yaml'), 'utf8'))
    assert.equal(terms.kind, 'KnowledgeTerms')
    assert.equal(terms.terms[0].id, 'TERM-WST-1')
    const objects = loadYaml(readFileSync(join(dir, 'objects.yaml'), 'utf8'))
    assert.equal(objects.kind, 'KnowledgeObjects')
  } finally {
    rmWorkspace(root)
  }
})

/* ── 指引 §一三新要素（批 1）：来源锚点 / 知识规则 / 知识行为 ────────────── */

/** 构造 4 源时代旧版本（manifest 只声明 objects/relations/terms/dicts），验证声明式校验兼容。 */
function writeLegacyKVersion(root, kver, seq) {
  const dir = join(root, 'knowledge', 'versions', kver)
  mkdirSync(dir, { recursive: true })
  const files = {
    'objects.yaml': 'kind: KnowledgeObjects\nobjects: []\n',
    'relations.yaml': 'kind: KnowledgeRelations\nrelations: []\n',
    'terms.yaml': 'kind: KnowledgeTerms\nterms: []\n',
    'dicts.yaml': 'kind: KnowledgeDicts\ndicts: []\n',
  }
  const sources = Object.entries(files).map(([path, text]) => ({
    path,
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  }))
  const contentDigest = createHash('sha256')
    .update(sources.map((s) => `${s.path}:${s.sha256}`).join('\n'), 'utf8')
    .digest('hex')
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text, 'utf8')
  writeFileSync(
    join(dir, 'manifest.yaml'),
    `kind: KnowledgeVersionManifest\nkver: ${kver}\nseq: ${seq}\nnamespace: default\nstatus: ISSUED\ncreatedAt: 2026-01-01T00:00:00.000Z\nissuedBy: 验收主持人（人工代办）\ncontentDigest: ${contentDigest}\nsources:\n${sources
      .map((s) => `  - path: ${s.path}\n    sha256: ${s.sha256}`)
      .join('\n')}\ntransitions: []\n`,
    'utf8',
  )
}

test('K 三新要素：SRC/RULE/BEHAVIOR 草案→物化七源新版本；sourceRef 缺失/断链拒绝；4 源旧版本声明式校验兼容', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('ARC', { description: '档案域' })

    const obj = k.addDraft(objDraft('ARC', '档案', { id: 'OBJ-ARC-DOSSIER' }))
    k.reviewCandidate(obj.id, 'approve')
    const src = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeSource',
      name: '话单表',
      payload: { id: 'SRC-ARC-CDR', name: '话单表', sourceKind: 'TABLE', location: 'db.call_detail' },
      confidence: 1,
    })
    k.reviewCandidate(src.id, 'approve')
    // 先物化对象与来源锚点（后续规则/行为引用的落点）
    const base = k.materialize([obj.id, src.id])
    assert.equal(base.skipped.length, 0, JSON.stringify(base.skipped))

    // sourceRef 缺失 → 拒绝物化（K_BAD_PAYLOAD，不静默）
    const noRef = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeRule',
      name: '缺来源规则',
      payload: { name: '缺来源规则', ruleType: 'SCORING', inputParams: ['x'], entityRefs: ['OBJ-ARC-DOSSIER'] },
      confidence: 1,
    })
    k.reviewCandidate(noRef.id, 'approve')
    const miss = k.materialize([noRef.id])
    assert.equal(miss.version, null, '缺 sourceRef 不得产出版本')
    assert.match(miss.skipped[0].reason, /K_BAD_PAYLOAD.*sourceRef/)

    // 合规规则 + 行为 → 物化出七源新版本
    const rule = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeRule',
      name: '线索置信',
      payload: {
        name: '线索置信',
        ruleType: 'SCORING',
        inputParams: ['changeScore'],
        entityRefs: ['OBJ-ARC-DOSSIER'],
        sourceRef: 'SRC-ARC-CDR',
      },
      confidence: 1,
    })
    k.reviewCandidate(rule.id, 'approve')
    const beh = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeBehavior',
      name: '合并建档',
      payload: {
        name: '合并建档',
        ownerEntity: 'OBJ-ARC-DOSSIER',
        objectEntity: 'OBJ-ARC-DOSSIER',
        sourceRef: 'SRC-ARC-CDR',
        preconditions: ['身份核验通过'],
      },
      confidence: 1,
    })
    k.reviewCandidate(beh.id, 'approve')
    const ok = k.materialize([rule.id, beh.id])
    assert.equal(ok.skipped.length, 0, JSON.stringify(ok.skipped))
    const kver = ok.version.kver
    assert.equal(ok.version.sources.length, 7, '新版本七源入 manifest')
    const v = k.getVersion(kver)
    assert.equal(v.snapshot.sources.length, 1)
    assert.equal(v.snapshot.sources[0].id, 'SRC-ARC-CDR')
    assert.equal(v.snapshot.rules.length, 1)
    assert.equal(v.snapshot.rules[0].sourceRef, 'SRC-ARC-CDR')
    assert.equal(v.snapshot.behaviors.length, 1)
    assert.equal(v.snapshot.behaviors[0].ownerEntity, 'OBJ-ARC-DOSSIER')

    // entityRefs 断引用 → 校验拒绝（K_REF_BROKEN）
    const broken = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeRule',
      name: '断引用规则',
      payload: { name: '断引用规则', ruleType: 'EXCLUSION', inputParams: [], entityRefs: ['OBJ-NOPE'], sourceRef: 'SRC-ARC-CDR' },
      confidence: 1,
    })
    k.reviewCandidate(broken.id, 'approve')
    const bad = k.materialize([broken.id])
    assert.equal(bad.version, null)
    assert.match(bad.skipped[0].reason, /K_REF_BROKEN/)

    // sourceRef 指向未登记锚点 → 拒绝
    const badRef = k.addDraft({
      tag: 'ARC',
      targetKind: 'KnowledgeRule',
      name: '断来源规则',
      payload: { name: '断来源规则', ruleType: 'EXCLUSION', inputParams: [], entityRefs: ['OBJ-ARC-DOSSIER'], sourceRef: 'SRC-ARC-NOPE' },
      confidence: 1,
    })
    k.reviewCandidate(badRef.id, 'approve')
    const bad2 = k.materialize([badRef.id])
    assert.equal(bad2.version, null)
    assert.match(bad2.skipped[0].reason, /K_REF_BROKEN.*sourceRef/)

    // 4 源旧版本：manifest 声明式校验通过；磁盘多出允许集内未声明源文件 = 漂移
    writeLegacyKVersion(root, 'k-9', 9)
    const leg = k.verifyVersion('k-9')
    assert.equal(leg.ok, true, leg.ok ? '' : leg.reason)
    writeFileSync(join(root, 'knowledge', 'versions', 'k-9', 'sources.yaml'), 'kind: KnowledgeSources\nsources: []\n', 'utf8')
    const drift = k.verifyVersion('k-9')
    assert.equal(drift.ok, false)
    assert.equal(drift.code, 'K_VERSION_DRIFT')
    assert.match(drift.reason, /undeclared source file/)
  } finally {
    rmWorkspace(root)
  }
})

test('K verify 反自证（评审 P1）：manifest 删基础源声明+重算 digest 仍判 K_VERSION_DRIFT', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('T')
    const c = k.addDraft({ tag: 'T', targetKind: 'Term', name: '词', payload: { name: '词' }, confidence: 0.9 })
    k.reviewCandidate(c.id, 'approve')
    k.materialize([c.id])
    const dir = join(root, 'knowledge', 'versions', 'k-1')
    const manifest = loadYaml(readFileSync(join(dir, 'manifest.yaml'), 'utf8'))
    manifest.sources = manifest.sources.filter((s) => s.path !== 'objects.yaml')
    manifest.contentDigest = createHash('sha256')
      .update(manifest.sources.map((s) => `${s.path}:${s.sha256}`).join('\n'), 'utf8')
      .digest('hex')
    writeFileSync(join(dir, 'manifest.yaml'), dumpYaml(manifest), 'utf8')
    const v = k.verifyVersion('k-1')
    assert.equal(v.ok, false)
    assert.equal(v.code, 'K_VERSION_DRIFT')
    assert.match(v.reason, /missing base source declaration/)
  } finally {
    rmWorkspace(root)
  }
})

test('K verify 反自证（评审 P1）：manifest 源清单声明重复 path+重算 digest 仍判 K_VERSION_DRIFT', () => {
  const root = mkRoot()
  try {
    const k = new KStore(root)
    k.registerTag('T')
    const c = k.addDraft({ tag: 'T', targetKind: 'Term', name: '词', payload: { name: '词' }, confidence: 0.9 })
    k.reviewCandidate(c.id, 'approve')
    k.materialize([c.id])
    const dir = join(root, 'knowledge', 'versions', 'k-1')
    const manifest = loadYaml(readFileSync(join(dir, 'manifest.yaml'), 'utf8'))
    // 重复声明同一源（objects.yaml 两条）：声明条目数不变但去重后缺项——防重复项抵消缺失项自证
    manifest.sources = [...manifest.sources, { ...manifest.sources.find((s) => s.path === 'objects.yaml') }]
    manifest.contentDigest = createHash('sha256')
      .update(manifest.sources.map((s) => `${s.path}:${s.sha256}`).join('\n'), 'utf8')
      .digest('hex')
    writeFileSync(join(dir, 'manifest.yaml'), dumpYaml(manifest), 'utf8')
    const v = k.verifyVersion('k-1')
    assert.equal(v.ok, false)
    assert.equal(v.code, 'K_VERSION_DRIFT')
    assert.match(v.reason, /duplicate source path in manifest/)
  } finally {
    rmWorkspace(root)
  }
})
