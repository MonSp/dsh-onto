/**
 * agent-skills 纯函数测试（SKL → skill 命名、版本去重、正文渲染）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPackage } from '@dsh-onto/core'
import {
  MODELING_GUIDE_NAME,
  candidateNameForSkl,
  collectSkillSources,
  compareVersions,
  createModelingGuideProvider,
  dedupeSkillNames,
  locatorInWorkspace,
  parseSkillLocator,
  pickSkillSources,
  renderModelingGuideBody,
  renderSkillBody,
  skillListDescription,
  skillNameFromId,
} from '../dist/agent-skills.js'
import { invalidateSkillCatalog, registerSkillInvalidator } from '../dist/agent-hooks.js'

const AML_DIR = fileURLToPath(new URL('../../packages/aml/1.0.0', import.meta.url))
const MED_DIR = fileURLToPath(new URL('../../packages/med/1.0.0', import.meta.url))

test('skill 命名：SKL id → kebab-case', () => {
  assert.equal(skillNameFromId('SKL-AML-NARRATIVE'), 'skl-aml-narrative')
  assert.match(skillNameFromId('SKL-AML-NARRATIVE'), /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.equal(skillNameFromId('SKL-AML-'), 'skl-aml')
  assert.match(skillNameFromId('SKL-AML-'), /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
})

test('版本去重：ISSUED 优先，同状态版本号降序', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  const draft = { versionDir: '/a/1.0.1', status: 'DRAFT', version: '1.0.1', template: tpl('SKL-AML-N') }
  const issuedOld = { versionDir: '/a/1.0.0', status: 'ISSUED', version: '1.0.0', template: tpl('SKL-AML-N') }
  const picked = pickSkillSources([draft, issuedOld])
  assert.equal(picked.get('SKL-AML-N').status, 'ISSUED')

  const d1 = { versionDir: '/a/1.0.0', status: 'DRAFT', version: '1.0.0', template: tpl('SKL-MED-N') }
  const d2 = { versionDir: '/a/1.1.0', status: 'DRAFT', version: '1.1.0', template: tpl('SKL-MED-N') }
  assert.equal(pickSkillSources([d1, d2]).get('SKL-MED-N').version, '1.1.0')
})

test('正文渲染：红线段与规则引用在场（权重值不进 LLM 面，黑盒化判断二）', () => {
  const body = renderSkillBody(
    {
      id: 'SKL-AML-NARRATIVE',
      name: '线索叙述模板',
      weights: { 'RULE-AML-SCORE-FANOUT': 0.25 },
      steps: ['回填证据模板', '汇总待核实点'],
      outputTemplate: '候选 {candidateId}',
      description: '用于 AML 线索叙述',
    },
    { name: 'aml-analysis', version: '1.0.0', domain: 'AML' },
  )
  assert.match(body, /## 红线/)
  assert.match(body, /禁止认定性表述/)
  assert.match(body, /## 规则引用/)
  assert.match(body, /RULE-AML-SCORE-FANOUT/)
  assert.doesNotMatch(body, /RULE-AML-SCORE-FANOUT: 0\.25/, '权重值不得进技能正文（LLM 面）')
  assert.doesNotMatch(body, /0\.25/, '权重数值不得进技能正文')
  assert.match(body, /线索叙述模板/)
  assert.match(body, /SKL-AML-NARRATIVE/)
})

test('aml 包 SKL 模板可渲染成 skill', () => {
  const pkg = loadPackage(AML_DIR)
  assert.ok(pkg.skillTemplates.length > 0, 'aml 包应含 SKL 方法论模板')
  for (const t of pkg.skillTemplates) {
    const name = skillNameFromId(t.id)
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    const body = renderSkillBody(t, {
      name: pkg.meta.name,
      version: pkg.meta.version,
      domain: pkg.meta.domain,
    })
    assert.match(body, /## 红线/)
  }
})

test('provider 扫描：aml/med 包均返回 skl-* skill', () => {
  const collected = collectSkillSources([
    { dir: AML_DIR, status: 'DRAFT', version: '1.0.0' },
    { dir: MED_DIR, status: 'DRAFT', version: '1.0.0' },
  ])
  const names = [...collected.values()].map((s) => skillNameFromId(s.template.id))
  assert.ok(names.includes('skl-aml-narrative'), `aml skill 缺失: ${names}`)
  assert.ok(names.includes('skl-med-narrative'), `med skill 缺失: ${names}`)
  for (const n of names) assert.match(n, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
})

test('版本去重：预发布版本排在同号正式版之前（1.0.0-rc1 < 1.0.0）', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  const pre = { versionDir: '/a/1.0.0-rc1', status: 'DRAFT', version: '1.0.0-rc1', template: tpl('SKL-AML-N') }
  const rel = { versionDir: '/a/1.0.0', status: 'DRAFT', version: '1.0.0', template: tpl('SKL-AML-N') }
  assert.equal(pickSkillSources([pre, rel]).get('SKL-AML-N').version, '1.0.0')
  assert.equal(pickSkillSources([rel, pre]).get('SKL-AML-N').version, '1.0.0')
})

test('版本去重：预发布标识符按数值序（rc.10 > rc.2）', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  const rc2 = { versionDir: '/a/1.0.0-rc.2', status: 'DRAFT', version: '1.0.0-rc.2', template: tpl('SKL-AML-N') }
  const rc10 = { versionDir: '/a/1.0.0-rc.10', status: 'DRAFT', version: '1.0.0-rc.10', template: tpl('SKL-AML-N') }
  assert.equal(pickSkillSources([rc2, rc10]).get('SKL-AML-N').version, '1.0.0-rc.10')
  assert.equal(pickSkillSources([rc10, rc2]).get('SKL-AML-N').version, '1.0.0-rc.10')
  // 数字段低于字母段（semver）
  const rcA = { versionDir: '/a/1.0.0-alpha', status: 'DRAFT', version: '1.0.0-alpha', template: tpl('SKL-AML-N') }
  const rc1 = { versionDir: '/a/1.0.0-1', status: 'DRAFT', version: '1.0.0-1', template: tpl('SKL-AML-N') }
  assert.equal(pickSkillSources([rcA, rc1]).get('SKL-AML-N').version, '1.0.0-alpha')
})

test('skill 命名：空/全非法 id 返回空串（调用方跳过）', () => {
  assert.equal(skillNameFromId(''), '')
  assert.equal(skillNameFromId('___'), '')
  assert.equal(skillNameFromId('---'), '')
  assert.match(skillNameFromId('SKL-AML-NARRATIVE'), /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
})

test('skill 命名撞名去重：同名以 ISSUED 优先、版本降序胜出（不再静默遮蔽）', () => {
  const tpl = (id) => ({ id, name: id, weights: {} })
  // 两个不同 SKL id 规范化到同一个 skill 名（skl-aml-narrative）
  const draft = { versionDir: '/a/1.0.0', status: 'DRAFT', version: '1.0.0', template: tpl('SKL-AML-NARRATIVE') }
  const issued = { versionDir: '/b/1.0.0', status: 'ISSUED', version: '1.0.0', template: tpl('SKL_AML_NARRATIVE') }
  const picked = dedupeSkillNames([draft, issued])
  assert.equal(picked.size, 1)
  assert.equal(picked.get('skl-aml-narrative').status, 'ISSUED')
  // 空归一 id 不进目录
  assert.equal(dedupeSkillNames([{ versionDir: '/c', status: 'DRAFT', version: '1.0.0', template: tpl('---') }]).size, 0)
  // 同名同状态按版本降序
  const old = { versionDir: '/d/1.0.0', status: 'DRAFT', version: '1.0.0', template: tpl('SKL-AML-N') }
  const neu = { versionDir: '/e/1.1.0', status: 'DRAFT', version: '1.1.0', template: tpl('SKL_AML_N') }
  assert.equal(dedupeSkillNames([old, neu]).get('skl-aml-n').version, '1.1.0')
})

test('候选名与 sklId 归一结果不一致即拒载（stale/spoofed 候选）', () => {
  assert.equal(candidateNameForSkl('skl-aml-narrative', 'SKL-AML-NARRATIVE'), 'skl-aml-narrative')
  assert.equal(candidateNameForSkl('skl-wrong-name', 'SKL-AML-NARRATIVE'), undefined)
  assert.equal(candidateNameForSkl(undefined, 'SKL-AML-NARRATIVE'), undefined)
  assert.equal(candidateNameForSkl('skl-x', '---'), undefined)
})

test('locator：versionDir 必须落在 workspace 内', () => {
  assert.equal(locatorInWorkspace('/ws/pkg/1.0.0', '/ws'), true)
  assert.equal(locatorInWorkspace('/ws', '/ws'), false)
  assert.equal(locatorInWorkspace('/other/pkg', '/ws'), false)
  assert.equal(locatorInWorkspace('/ws/../etc', '/ws'), false)
  assert.equal(locatorInWorkspace('/wsfoo/pkg', '/ws'), false)
  // 非字符串 / 空串输入直接拒绝，不抛 TypeError
  assert.equal(locatorInWorkspace(undefined, '/ws'), false)
  assert.equal(locatorInWorkspace(null, '/ws'), false)
  assert.equal(locatorInWorkspace(123, '/ws'), false)
  assert.equal(locatorInWorkspace('', '/ws'), false)
})

test('locator：workspace 内 junction 指向外部即拒绝（realpath 兜底）', () => {
  const wsRoot = mkdtempSync(join(tmpdir(), 'onto-locator-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'onto-locator-out-'))
  try {
    mkdirSync(join(outside, 'pkg', '1.0.0'), { recursive: true })
    symlinkSync(outside, join(wsRoot, 'link'), 'junction')
    assert.equal(locatorInWorkspace(join(wsRoot, 'link', 'pkg', '1.0.0'), wsRoot), false)
    // 对照：真实内部路径仍放行
    mkdirSync(join(wsRoot, 'pkg', '1.0.0'), { recursive: true })
    assert.equal(locatorInWorkspace(join(wsRoot, 'pkg', '1.0.0'), wsRoot), true)
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('locator 窄化：畸形输入返回 undefined，合法输入解构出字段', () => {
  assert.equal(parseSkillLocator(undefined), undefined)
  assert.equal(parseSkillLocator(null), undefined)
  assert.equal(parseSkillLocator('x'), undefined)
  assert.equal(parseSkillLocator(42), undefined)
  assert.equal(parseSkillLocator({}), undefined)
  assert.equal(parseSkillLocator({ versionDir: 1, sklId: 'SKL-X' }), undefined)
  assert.equal(parseSkillLocator({ versionDir: '/ws/p', sklId: null }), undefined)
  assert.deepEqual(parseSkillLocator({ versionDir: '/ws/p', sklId: 'SKL-X' }), {
    versionDir: '/ws/p',
    sklId: 'SKL-X',
  })
})

test('失效钩子：注册/注销生命周期（dispose 后不泄漏、不再触发）', () => {
  let n = 0
  const un1 = registerSkillInvalidator(() => {
    n += 1
  })
  const un2 = registerSkillInvalidator(() => {
    n += 1
  })
  invalidateSkillCatalog()
  assert.equal(n, 2)
  un1()
  invalidateSkillCatalog()
  assert.equal(n, 3)
  un2()
  invalidateSkillCatalog()
  assert.equal(n, 3)
})

// ── 第 10 轮修复回归：semver build metadata / 非数字段不猜 0 ──

test('版本比较：build metadata 不参与优先级（1.0.0+build-1 ≡ 1.0.0）', () => {
  assert.equal(compareVersions('1.0.0+build-1', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.0', '1.0.0+build-1'), 0)
  assert.ok(compareVersions('1.0.0+build-1', '1.0.1') < 0)
  assert.ok(compareVersions('1.0.0-rc.1+meta', '1.0.0') < 0)
  assert.equal(compareVersions('1.0.0-rc.1+meta', '1.0.0-rc.1'), 0)
})

test('版本比较：非数字段不猜 0（1.x.0 ≠ 1.0.0，确定性回退串比较）', () => {
  assert.notEqual(compareVersions('1.x.0', '1.0.0'), 0)
  assert.notEqual(compareVersions('1.x.0', '1.y.0'), 0)
  assert.equal(compareVersions('1.x.0', '1.x.0'), 0)
})

// ── E3-1：攒批点头（NL 建模对话点头次数减少的工具面杠杆） ──

test('E3-1：引导正文攒批点头——分片不逐片索要批准、一次点头一次 apply 同批物化', () => {
  const body = renderModelingGuideBody()
  assert.ok(body.includes('不逐片索要批准'), '引导正文须告知分片起草期间不逐片索要批准')
  assert.ok(body.includes('一次点头一次 apply'), '引导正文须告知一次点头一次 apply 同批物化')
  assert.ok(body.includes('一次传入 candidateIds 同批物化'), '引导正文须保留 candidateIds 同批语义')
  assert.ok(body.includes('画布节点内嵌'), '引导正文须指路画布内嵌人审动作')
  // 人审契约不回退：humanApproved 语义仍在
  assert.ok(body.includes('humanApproved'), 'humanApproved 人审契约不得被改写削弱')
})

// ── D15：humanApproved 语义外推收口——「明确批准」可操作判据 ──

test('D15：引导正文「明确批准」判据——指代动作对象本身、反例清单、两次独立人审', () => {
  const body = renderModelingGuideBody()
  assert.ok(body.includes('「明确批准」'), '引导正文须给出「明确批准」判据标题')
  assert.ok(body.includes('指代**本次动作对象本身**'), '批准须指代动作对象本身')
  assert.ok(body.includes('这批草案清单'), '物化批准须指代这批草案清单')
  assert.ok(body.includes('ask_user_question'), '批准卡（ask_user_question）为认可信号之一')
  // D15 三处外推的反例必须显式列出
  assert.ok(body.includes('包形态'), '包形态/范围选择不得构成批准')
  assert.ok(body.includes('推进类台词'), '恢复/推进类台词不得构成批准')
  assert.ok(body.includes('按提案继续/落盘'), '恢复台词样例须在场（D15 ①）')
  assert.ok(body.includes('骨架确认（只放行 save_skeleton'), '骨架确认不代用作物化批准（D15 ②）')
  assert.ok(body.includes('两次独立人审，不得互代'), '骨架点头与物化点头互不代用')
  assert.ok(body.includes('批准卡（或明确问一句）再物化'), '未见明确批准须先出示批准请求再物化（D15 ③）')
})

test('D1：平台建模引导技能内置提供方（list/get/拒 spoof/正文要点）', async () => {
  const provider = createModelingGuideProvider()
  const cands = await provider.list({})
  assert.equal(cands.length, 1)
  const c = cands[0]
  assert.equal(c.name, MODELING_GUIDE_NAME)
  assert.equal(c.provider, 'onto-modeling-guide')
  assert.match(c.description, /本体建模/)
  assert.match(c.description, /骨架/)
  const def = await provider.get(c)
  assert.ok(def, '内置引导技能可加载')
  for (const marker of [
    '建包', '骨架', 'draft_elements', 'apply_draft', 'RedLine', 'humanApproved',
    'ISSUED', 'ontology-business-map', 'mustInclude', 'candidateId', 'behaviorRefs', 'scoreRefs',
    'SKELETON_OUT_OF_SCOPE',
    'payload.id 必须显式', 'write_quality_report', '禁止全盘扫盘',
    'ID 语法', 'apply_draft 回执', 'isValidId', 'list_drafts status=pending',
  ]) {
    assert.ok(def.content.includes(marker), '引导正文缺少要点: ' + marker)
  }
  // spoofed name 拒载
  assert.equal(await provider.get({ ...c, name: 'spoofed-name' }), undefined)
  // 非本提供方候选拒载
  assert.equal(await provider.get({ ...c, provider: 'onto-skill-templates' }), undefined)
})

test('skillListDescription：目录描述带【包@版本 · 域】身份前缀（跨包平铺可识别）', () => {
  const tpl = { id: 'SKL-AML-NARRATIVE', name: '线索叙述', description: '按证据模板叙述', weights: {} }
  const d = skillListDescription(tpl, { name: 'aml-analysis', version: '1.0.0', domain: 'AML' })
  assert.equal(d, '【aml-analysis@1.0.0 · AML】按证据模板叙述')
  // 无 description 回退模板名
  const d2 = skillListDescription({ id: 'SKL-TFD-CLUE-NARRATIVE', name: '线索叙述', weights: {} }, { name: 'telecom-fraud', version: '1.0.0', domain: 'TFD' })
  assert.match(d2, /^【telecom-fraud@1\.0\.0 · TFD】线索叙述$/)
})
