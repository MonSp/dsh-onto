/**
 * OMF v9 吸收验收（ontology_modeling_framework 七项吸收）：
 * ①控件映射 ②布局默认规则 ③反向可追溯门禁 ④规则下沉判定链
 * ⑤值对象+聚合不变性 ⑥审批双按钮/路径覆盖 ⑦数据字典纪律。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  approvalButtonSpec,
  buildUiMap,
  checkBehaviorTraceability,
  controlTypeForActionField,
  controlTypeForAttribute,
  defaultLayout,
  previewSourceMaps,
  runAudit,
  suggestConstraintPlacement,
  validatePackage,
} from '../dist/index.js'
import { minimalPkg } from './helpers.mjs'

function issuesOf(pkg) {
  return validatePackage(pkg)
}

function codes(list) {
  return list.map((i) => i.code)
}

/** 只关心某类码的 helper。 */
function byCode(all, code) {
  return [...all.errors, ...all.warnings, ...all.info].filter((i) => i.code === code)
}

/* ═══ ① 控件映射（§8.3 类型→控件强制映射） ═══ */

test('① 控件映射：属性类型→控件强制映射（§8.3）', () => {
  assert.equal(controlTypeForAttribute({ type: 'string' }), 'TEXTBOX')
  assert.equal(controlTypeForAttribute({ type: 'int' }), 'NUMBER')
  assert.equal(controlTypeForAttribute({ type: 'float' }), 'NUMBER')
  assert.equal(controlTypeForAttribute({ type: 'bool' }), 'CHECKBOX')
  assert.equal(controlTypeForAttribute({ type: 'date' }), 'DATEPICKER')
  assert.equal(controlTypeForAttribute({ type: 'enum' }), 'COMBO')
  assert.equal(controlTypeForAttribute({ type: 'ref' }), 'POPUP_SELECT')
  // 备注类建模声明（widget:'textarea'）→TEXTAREA 占整行——映射出口真实可达（非死分支）
  assert.equal(controlTypeForAttribute({ type: 'string', widget: 'textarea' }), 'TEXTAREA')
})

test('① 控件映射：动作载荷字段同口径', () => {
  assert.equal(controlTypeForActionField({ type: 'string' }), 'TEXTBOX')
  assert.equal(controlTypeForActionField({ type: 'int' }), 'NUMBER')
  assert.equal(controlTypeForActionField({ type: 'float' }), 'NUMBER')
  assert.equal(controlTypeForActionField({ type: 'bool' }), 'CHECKBOX')
  assert.equal(controlTypeForActionField({ type: 'date' }), 'DATEPICKER')
  assert.equal(controlTypeForActionField({ type: 'ref' }), 'POPUP_SELECT')
  assert.equal(controlTypeForActionField({ type: 'string', widget: 'textarea' }), 'TEXTAREA')
})

/* ═══ ② 布局默认规则（§8.4） ═══ */

test('② 布局默认：四类界面 + 标签右对齐/控件左对齐/每行控件数', () => {
  const form = defaultLayout('SINGLE_FORM')
  assert.equal(form.labelAlign, 'right')
  assert.equal(form.controlAlign, 'left')
  assert.equal(form.controlsPerRow, 2)
  assert.ok(form.fullRowTypes.includes('TEXTAREA'))
  assert.equal(defaultLayout('LIST_MAINTENANCE').controlsPerRow, 2)
  assert.equal(defaultLayout('LIST_MAINTENANCE').editInModal, true)
  assert.equal(defaultLayout('MASTER_DETAIL_FORM').controlsPerRow, 3)
  assert.equal(defaultLayout('QUERY_LIST').controlsPerRow, 3)
  assert.equal(defaultLayout('QUERY_LIST').editInModal, false)
})

/* ═══ ⑥ 审批双按钮 + 路径覆盖（§8.5/§6.5） ═══ */

test('⑥ 审批双按钮纪律：草稿/提交分离 + 路径全覆盖', () => {
  for (const kind of ['approval', 'both']) {
    const spec = approvalButtonSpec(kind)
    assert.deepEqual(spec.buttons.map((b) => b.id), ['DRAFT', 'SUBMIT'])
    assert.deepEqual(spec.outcomes, ['APPROVE', 'REJECT', 'RETURN'])
  }
  const review = approvalButtonSpec('business-review')
  assert.deepEqual(review.buttons.map((b) => b.id), ['SUBMIT'])
  assert.deepEqual(review.outcomes, ['APPROVE', 'REJECT'])
})

test('buildUiMap：控件/字典/审批契约随包派生', () => {
  const pkg = minimalPkg({
    objects: [
      {
        id: 'OBJ-TST-A',
        name: '甲',
        attributes: [
          { name: 'a1', type: 'string' },
          { name: 'a2', type: 'enum', enumValuesRef: 'dict-tst-k' },
          { name: 'a3', type: 'bool' },
          { name: 'a4', type: 'string', widget: 'textarea' },
        ],
      },
    ],
    relations: [],
    behaviors: [
      {
        id: 'BHV-TST-X',
        name: '行为X',
        anchor: 'OBJ-TST-A',
        actionContract: {
          fields: [
            { name: 'amount', type: 'float', required: true },
            { name: 'flag', type: 'bool', required: false },
            { name: 'target', type: 'ref', required: true, refTypes: ['OBJ-TST-A'] },
            { name: 'note', type: 'string', required: false, widget: 'textarea' },
          ],
          requiredRoles: ['ops'],
          connector: { capability: 'ticket.write', contractVersion: '1' },
          scenarioBinding: { scenarioId: 'SCN-TST-1', decisionKind: 'approval' },
        },
      },
    ],
    dictionaries: [{ id: 'dict-tst-k', name: '字典K', values: ['x'], disabled: ['y'], labels: { x: '叉' } }],
  })
  const ui = buildUiMap(pkg, 'SCN-TST-1')
  assert.equal(ui.scenarioId, 'SCN-TST-1')
  assert.equal(ui.objects['OBJ-TST-A'].attributes[0].control, 'TEXTBOX')
  assert.equal(ui.objects['OBJ-TST-A'].attributes[1].control, 'COMBO')
  assert.equal(ui.objects['OBJ-TST-A'].attributes[2].control, 'CHECKBOX')
  // 备注类 widget 声明随包冻结为 TEXTAREA（fullRowTypes 占整行可触发）
  assert.equal(ui.objects['OBJ-TST-A'].attributes[3].control, 'TEXTAREA')
  const bh = ui.behaviors['BHV-TST-X']
  assert.equal(bh.fields[0].control, 'NUMBER')
  assert.equal(bh.fields[1].control, 'CHECKBOX')
  // ref 字段 → POPUP_SELECT + refTypes 透传（POPUP_SELECT 选项过滤面）
  assert.equal(bh.fields[2].control, 'POPUP_SELECT')
  assert.deepEqual(bh.fields[2].refTypes, ['OBJ-TST-A'])
  assert.equal(bh.fields[0].refTypes, undefined)
  assert.equal(bh.fields[3].control, 'TEXTAREA')
  assert.deepEqual(bh.approval.buttons.map((b) => b.id), ['DRAFT', 'SUBMIT'])
  assert.deepEqual(ui.dicts['dict-tst-k'], { values: ['x'], disabled: ['y'], labels: { x: '叉' } })
  assert.equal(ui.layouts.QUERY_LIST.controlsPerRow, 3)
})

/* ═══ ④ 规则下沉判定链（§4.1.1） ═══ */

test('④ 下沉判定链：value→refRules、对象内→invariants、跨对象/对象外→o2-rule', () => {
  const owner = { a1: 'OBJ-TST-A', a2: 'OBJ-TST-A', b1: 'OBJ-TST-B' }
  assert.equal(suggestConstraintPlacement('value > 10', owner, { anchorAttr: 'a1' }).placement, 'attribute-refRules')
  assert.equal(suggestConstraintPlacement('a1 > 10', owner, { anchorAttr: 'a1' }).placement, 'attribute-refRules')
  assert.equal(suggestConstraintPlacement('value >= a2', owner, { anchorAttr: 'a1' }).placement, 'object-invariant')
  assert.equal(suggestConstraintPlacement('a1 + a2 < 100', owner).placement, 'object-invariant')
  assert.equal(suggestConstraintPlacement('a1 + b1 < 100', owner).placement, 'o2-rule')
  assert.equal(suggestConstraintPlacement('feat > 1', owner).placement, 'o2-rule')
  assert.equal(suggestConstraintPlacement('a1 >', owner).placement, 'o2-rule')
})

test('④ 下沉判定链：validate 上墙 CONSTRAINT_UPCAST / CONSTRAINT_DOWNCAST', () => {
  const base = {
    objects: [
      {
        id: 'OBJ-TST-A',
        name: '甲',
        attributes: [
          { name: 'a1', type: 'int', refRules: [{ expression: 'value >= a2' }] },
          { name: 'a2', type: 'int' },
        ],
        invariants: [{ expression: 'a2 > 0' }, { expression: 'a1 + a2 < 1000' }],
      },
    ],
  }
  const all = issuesOf(minimalPkg(base))
  assert.deepEqual(codes(byCode(all, 'EXPR_UNRESOLVED')), [])
  const up = byCode(all, 'CONSTRAINT_UPCAST')
  assert.equal(up.length, 1)
  assert.match(up[0].where, /OBJ-TST-A\.a1/)
  const down = byCode(all, 'CONSTRAINT_DOWNCAST')
  assert.equal(down.length, 1)
})

/* ═══ ⑤ 值对象 + 聚合不变性 + 属性级规则 ═══ */

test('⑤ refRules/invariants：语法错 EXPR_INVALID、对象外标识符 EXPR_UNRESOLVED', () => {
  const all = issuesOf(
    minimalPkg({
      objects: [
        {
          id: 'OBJ-TST-A',
          name: '甲',
          attributes: [
            { name: 'a1', type: 'int', refRules: [{ expression: 'value >' }, { expression: 'ghost > 1' }] },
          ],
          invariants: [{ expression: 'a1 + ghost < 10' }],
        },
      ],
    }),
  )
  assert.equal(byCode(all, 'EXPR_INVALID').length, 1)
  assert.equal(byCode(all, 'EXPR_UNRESOLVED').length, 2)
})

test('⑤ 值对象：合法零 error；重名/字段外 equality/缺 equality 上 error', () => {
  const ok = issuesOf(
    minimalPkg({
      objects: [
        {
          id: 'OBJ-TST-A',
          name: '甲',
          idRule: '<c>:<a>',
          attributes: [
            { name: 'a1', type: 'string' },
            { name: 'a2', type: 'enum', enumValuesRef: 'dict-tst-k' },
          ],
          valueObjects: [
            {
              name: 'money',
              immutable: true,
              equalityFields: ['amount'],
              attributes: [
                { name: 'amount', type: 'float' },
                { name: 'ccy', type: 'enum', enumValuesRef: 'dict-tst-k' },
              ],
            },
          ],
        },
        { id: 'OBJ-TST-B', name: '乙', attributes: [{ name: 'b1', type: 'float' }] },
      ],
    }),
  )
  assert.deepEqual(codes(ok.errors), [])
  const bad = issuesOf(
    minimalPkg({
      objects: [
        {
          id: 'OBJ-TST-A',
          name: '甲',
          attributes: [{ name: 'money', type: 'string' }],
          valueObjects: [{ name: 'money', equalityFields: ['nope'], attributes: [{ name: 'x', type: 'int' }] }],
        },
        {
          id: 'OBJ-TST-B',
          name: '乙',
          attributes: [{ name: 'b1', type: 'float' }],
          valueObjects: [{ name: 'vo', equalityFields: [], attributes: [] }],
        },
      ],
    }),
  )
  assert.ok(codes(bad.errors).includes('VO_NAME_CONFLICT'))
  assert.ok(codes(bad.errors).includes('VO_EQUALITY_UNKNOWN'))
  assert.ok(codes(bad.errors).includes('VO_EQUALITY_EMPTY'))
  assert.ok(codes(bad.errors).includes('VO_EMPTY'))
})

test('⑤ 值对象字段参与引用闭合（enum/ref 可解析）', () => {
  const all = issuesOf(
    minimalPkg({
      objects: [
        {
          id: 'OBJ-TST-A',
          name: '甲',
          attributes: [],
          valueObjects: [
            {
              name: 'vo',
              equalityFields: ['k'],
              attributes: [
                { name: 'k', type: 'enum', enumValuesRef: 'dict-tst-missing' },
                { name: 'r', type: 'ref', refObject: 'OBJ-TST-GHOST' },
              ],
            },
          ],
        },
      ],
    }),
  )
  assert.ok(codes(all.errors).includes('DICT_UNRESOLVED'))
  assert.ok(codes(all.errors).includes('REF_UNCLOSED'))
})

/* ═══ ⑦ 数据字典纪律（§2.3.5 停用不删除、code 稳定 label 可改） ═══ */

test('⑦ 字典纪律：disabled/labels 合法零 error', () => {
  const all = issuesOf(
    minimalPkg({
      dictionaries: [{ id: 'dict-tst-k', name: '字典K', values: ['x', 'y'], disabled: ['w'], labels: { x: '叉', w: '达布溜' } }],
    }),
  )
  assert.deepEqual(codes(all.errors), [])
})

test('⑦ 字典纪律：重叠/重复/labels 外键上 error', () => {
  const all = issuesOf(
    minimalPkg({
      dictionaries: [
        {
          id: 'dict-tst-k',
          name: '字典K',
          values: ['x', 'x', 'y'],
          disabled: ['y', 'y'],
          labels: { z: '贼' },
        },
      ],
    }),
  )
  const errs = codes(all.errors)
  assert.ok(errs.includes('DICT_ITEM_OVERLAP'))
  assert.ok(errs.includes('DICT_CODE_DUP'))
  assert.ok(errs.includes('DICT_LABEL_UNKNOWN'))
})

test('⑦ 退役 code 是合法历史值：数据面校验按 values ∪ disabled（audit/sourcemap）', () => {
  const pkg = minimalPkg({
    dictionaries: [{ id: 'dict-tst-k', name: '字典K', values: ['x'], disabled: ['w'] }],
  })
  const instanceSchemaOf = (a2) =>
    runAudit({
      pkg,
      scenario: pkg.scenarios[0],
      dataset: {
        objects: [{ id: 'OBJ-TST-A:1', type: 'OBJ-TST-A', attrs: { a1: '样', a2 } }],
        relations: [],
        candidates: [],
      },
      behaviorInstances: [],
      ruleHitLog: [],
      outputStrings: [],
      mustIncludeSatisfied: {},
    }).checks.find((c) => c.check === 'INSTANCE_SCHEMA')
  // 退役项保留在册——历史数据携带 disabled code 不算类型不符
  const retired = instanceSchemaOf('w')
  assert.equal(retired.closed, true, retired.detail)
  // 真未知 code 仍拒
  const unknown = instanceSchemaOf('ghost')
  assert.equal(unknown.closed, false, unknown.detail)
  // 映射预览同口径
  pkg.sourceMaps = [{ id: 'SM-TST-1', collection: 'rows', objectType: 'OBJ-TST-A', idTemplate: '<c>:<a1>' }]
  const pRetired = previewSourceMaps(pkg, { rows: [{ c: '1', a1: 'x', a2: 'w' }] })
  assert.ok(!pRetired.diagnostics.some((d) => d.code === 'SM_TYPE_MISMATCH'), JSON.stringify(pRetired.diagnostics))
  const pUnknown = previewSourceMaps(pkg, { rows: [{ c: '1', a1: 'x', a2: 'ghost' }] })
  assert.ok(pUnknown.diagnostics.some((d) => d.code === 'SM_TYPE_MISMATCH'))
})

/* ═══ ③ 防孤儿门禁 + ⑥ 审批路径覆盖（validate 与 scaffold 共享口径） ═══ */

test('③ 孤儿行为：无场景承载 → ORPHAN_BEHAVIOR；动作绑定圈内 → 不报', () => {
  const orphan = issuesOf(
    minimalPkg({
      behaviors: [{ id: 'BHV-TST-X', name: '行为X', anchor: 'OBJ-TST-A', relations: ['REL-TST-AB'] }],
      scenarios: [
        {
          ...minimalPkg().scenarios[0],
          behaviorRefs: ['BHV-TST-OTHER'],
        },
      ],
    }),
  )
  const warns = codes(orphan.warnings)
  assert.ok(warns.includes('ORPHAN_BEHAVIOR'))

  const covered = issuesOf(
    minimalPkg({
      behaviors: [
        {
          id: 'BHV-TST-X',
          name: '行为X',
          anchor: 'OBJ-TST-A',
          relations: ['REL-TST-AB'],
          actionContract: {
            fields: [{ name: 'amount', type: 'float', required: true }],
            requiredRoles: ['ops'],
            connector: { capability: 'ticket.write', contractVersion: '1' },
            scenarioBinding: { scenarioId: 'SCN-TST-1', decisionKind: 'business-review' },
          },
        },
      ],
      scenarios: [
        {
          ...minimalPkg().scenarios[0],
          behaviorRefs: ['BHV-TST-OTHER'],
        },
      ],
    }),
  )
  assert.ok(!codes(covered.warnings).includes('ORPHAN_BEHAVIOR'))
})

test('③ 动作面孤儿：绑定场景 behaviorRefs 不含本行为 → ACTION_UNREACHABLE', () => {
  const all = issuesOf(
    minimalPkg({
      behaviors: [
        {
          id: 'BHV-TST-X',
          name: '行为X',
          anchor: 'OBJ-TST-A',
          relations: ['REL-TST-AB'],
          actionContract: {
            fields: [{ name: 'amount', type: 'float', required: true }],
            requiredRoles: ['ops'],
            connector: { capability: 'ticket.write', contractVersion: '1' },
            scenarioBinding: { scenarioId: 'SCN-TST-1', decisionKind: 'business-review' },
          },
        },
      ],
      scenarios: [
        {
          ...minimalPkg().scenarios[0],
          behaviorRefs: ['BHV-TST-OTHER'],
        },
      ],
    }),
  )
  assert.ok(codes(all.warnings).includes('ACTION_UNREACHABLE'))
})

test('⑥ 审批路径覆盖：审批类动作绑定场景 reviewGate 未开 → APPROVAL_NO_REVIEW_GATE', () => {
  const scn = { ...minimalPkg().scenarios[0], reviewGate: { required: false, threshold: 0.75 } }
  const all = issuesOf(
    minimalPkg({
      behaviors: [
        {
          id: 'BHV-TST-X',
          name: '行为X',
          anchor: 'OBJ-TST-A',
          relations: ['REL-TST-AB'],
          actionContract: {
            fields: [{ name: 'amount', type: 'float', required: true }],
            requiredRoles: ['ops'],
            connector: { capability: 'ticket.write', contractVersion: '1' },
            scenarioBinding: { scenarioId: 'SCN-TST-1', decisionKind: 'both' },
          },
        },
      ],
      scenarios: [scn],
    }),
  )
  assert.ok(codes(all.warnings).includes('APPROVAL_NO_REVIEW_GATE'))
})

test('③⑥ checkBehaviorTraceability：validate 与 scaffold 共享口径（空载面）', () => {
  assert.deepEqual(checkBehaviorTraceability(minimalPkg()), [])
})
