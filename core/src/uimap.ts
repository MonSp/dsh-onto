/**
 * UI 生成映射（吸收 OMF v9 §8，ontology_modeling_framework）：
 * - ① 控件推导（§8.3）：M1 属性类型 → 界面控件类型强制映射；
 * - ② 布局默认规则（§8.4）：界面类型四分类的布局默认值（标签右对齐/控件左对齐/每行控件数）；
 * - ⑥ 审批双按钮纪律（§8.5）+ 审批路径覆盖（§6.5）：草稿/提交分离、通过/驳回/退回全覆盖。
 *
 * 纯函数 + 生成期契约：scaffold 把 `buildUiMap` 结果冻结进生成物 `src/uimap.ts`。
 * 页面仍由**签发包派生**（不引入手写 UI 元文件——派生防漂移不变式）；
 * 布局规则只作**默认值**不作门禁（ASCII 布局强制不吸收）。
 * @module @dsh-onto/core/uimap
 */
import type { ActionFieldSpec, AttributeType, OntologyPackage, OntoAttribute } from './types.js'

/** v9 §8 控件枚举（10 类收敛为生成面用到的 7 类；TEXTAREA=备注类，经 widget 建模声明产出）。 */
export type FormControlType = 'TEXTBOX' | 'TEXTAREA' | 'NUMBER' | 'CHECKBOX' | 'DATEPICKER' | 'COMBO' | 'POPUP_SELECT'

/**
 * v9 §8.3 属性类型 → 控件类型强制映射：
 * 备注类（widget:'textarea' 建模声明）→TEXTAREA、Date→DATEPICKER、Enum/DictionaryRef→COMBO、
 * AggregateRootRef→POPUP_SELECT、Boolean→CHECKBOX。
 */
export function controlTypeForAttribute(attr: Pick<OntoAttribute, 'type' | 'widget'>): FormControlType {
  if (attr.widget === 'textarea') return 'TEXTAREA'
  switch (attr.type) {
    case 'bool':
      return 'CHECKBOX'
    case 'date':
      return 'DATEPICKER'
    case 'int':
    case 'float':
      return 'NUMBER'
    case 'enum':
      return 'COMBO'
    case 'ref':
      return 'POPUP_SELECT'
    case 'string':
      return 'TEXTBOX'
  }
}

/** 动作载荷字段（ActionFieldSpec）同口径控件推导（备注类 widget 同样优先）。 */
export function controlTypeForActionField(field: Pick<ActionFieldSpec, 'type' | 'widget'>): FormControlType {
  if (field.widget === 'textarea') return 'TEXTAREA'
  switch (field.type) {
    case 'bool':
      return 'CHECKBOX'
    case 'date':
      return 'DATEPICKER'
    case 'int':
    case 'float':
      return 'NUMBER'
    case 'ref':
      return 'POPUP_SELECT'
    case 'string':
      return 'TEXTBOX'
  }
}

/** v9 §8.2 界面类型四分类。 */
export type ScreenKind = 'SINGLE_FORM' | 'LIST_MAINTENANCE' | 'MASTER_DETAIL_FORM' | 'QUERY_LIST'

export const SCREEN_KINDS: readonly ScreenKind[] = [
  'SINGLE_FORM',
  'LIST_MAINTENANCE',
  'MASTER_DETAIL_FORM',
  'QUERY_LIST',
]

export interface ScreenLayout {
  kind: ScreenKind
  /** v9 §8.4：标签右对齐 + 控件左对齐。 */
  labelAlign: 'right'
  controlAlign: 'left'
  /** 每行控件数（单表维护一行 2 控件；主从主表 3 控件；查询条件 3 列）。 */
  controlsPerRow: number
  /** 占整行的控件（备注类 TEXTAREA）。 */
  fullRowTypes: readonly FormControlType[]
  /** v9 §8.4：列表维护增改走 Modal 弹窗。 */
  editInModal: boolean
}

/**
 * v9 §8.4 布局默认规则（作默认值不作门禁）：
 * 单表维护一行 2 控件；主从主表一行 3 控件；查询条件 3 列 + 结果分页；
 * 列表维护 = 工具栏 + 列表、增改走 Modal；备注类占整行。
 */
export function defaultLayout(kind: ScreenKind): ScreenLayout {
  const controlsPerRow = kind === 'MASTER_DETAIL_FORM' || kind === 'QUERY_LIST' ? 3 : 2
  return {
    kind,
    labelAlign: 'right',
    controlAlign: 'left',
    controlsPerRow,
    fullRowTypes: ['TEXTAREA'],
    editInModal: kind === 'LIST_MAINTENANCE',
  }
}

/** v9 §6.5 审批路径覆盖：审批必须覆盖通过/驳回/退回。 */
export type ApprovalOutcome = 'APPROVE' | 'REJECT' | 'RETURN'

export interface ApprovalButtonSpec {
  decisionKind: 'business-review' | 'approval' | 'both'
  /**
   * v9 §8.5 双按钮纪律：带审批功能必须「保存草稿 / 提交」分离——
   * 草稿不进审批入口，提交才是审批流入口。
   */
  buttons: Array<{ id: 'DRAFT' | 'SUBMIT'; role: 'draft' | 'submit' }>
  outcomes: ApprovalOutcome[]
}

/** v9 §8.5 + §6.5：审批类动作双按钮 + 路径全覆盖；复核类动作单提交按钮。 */
export function approvalButtonSpec(decisionKind: 'business-review' | 'approval' | 'both'): ApprovalButtonSpec {
  if (decisionKind === 'business-review') {
    return {
      decisionKind,
      buttons: [{ id: 'SUBMIT', role: 'submit' }],
      outcomes: ['APPROVE', 'REJECT'],
    }
  }
  return {
    decisionKind,
    buttons: [
      { id: 'DRAFT', role: 'draft' },
      { id: 'SUBMIT', role: 'submit' },
    ],
    outcomes: ['APPROVE', 'REJECT', 'RETURN'],
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 生成期 UI 契约（scaffold 冻结进生成物 src/uimap.ts）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface UiMapAttr {
  name: string
  type: AttributeType
  control: FormControlType
  required: boolean
  enumValuesRef?: string
  refObject?: string
}

export interface UiMapBehavior {
  id: string
  name: string
  /** 动作载荷字段 → 控件（无 actionContract = 空表，走自由 JSON）。 */
  fields: Array<{
    name: string
    type: ActionFieldSpec['type']
    control: FormControlType
    required: boolean
    /** ref 字段允许的对象类型（POPUP_SELECT 选项过滤面；其余类型缺省）。 */
    refTypes?: string[]
  }>
  /** 审批双按钮 + 路径覆盖（仅 actionContract 声明的动作）。 */
  approval?: ApprovalButtonSpec
}

export interface UiMap {
  scenarioId: string
  layouts: Record<ScreenKind, ScreenLayout>
  objects: Record<string, { id: string; name: string; attributes: UiMapAttr[] }>
  behaviors: Record<string, UiMapBehavior>
  /** 字典（COMBO 选项源）：values=在册项、disabled=退役项（停用不删除）、labels=code→显示名。 */
  dicts: Record<string, { values: string[]; disabled: string[]; labels: Record<string, string> }>
  /** 规则 ID → 中文名（打分规则 + 排除规则）：UI 主表显示中文名，ID 进悬停。旧生成物可缺省。 */
  ruleNames?: Record<string, string>
}

function attrMap(a: OntoAttribute): UiMapAttr {
  return {
    name: a.name,
    type: a.type,
    control: controlTypeForAttribute(a),
    required: a.required === true,
    ...(a.enumValuesRef !== undefined ? { enumValuesRef: a.enumValuesRef } : {}),
    ...(a.refObject !== undefined ? { refObject: a.refObject } : {}),
  }
}

/** 由已签发包构建生成期 UI 契约（纯函数；页面仍由包派生）。 */
export function buildUiMap(pkg: OntologyPackage, scenarioId: string): UiMap {
  const layouts = Object.fromEntries(SCREEN_KINDS.map((k) => [k, defaultLayout(k)])) as Record<ScreenKind, ScreenLayout>
  const objects: UiMap['objects'] = {}
  for (const o of pkg.objects) {
    objects[o.id] = { id: o.id, name: o.name, attributes: o.attributes.map(attrMap) }
  }
  const behaviors: UiMap['behaviors'] = {}
  for (const b of pkg.behaviors) {
    const ac = b.actionContract
    behaviors[b.id] = {
      id: b.id,
      name: b.name,
      fields: (ac?.fields ?? []).map((f) => ({
        name: f.name,
        type: f.type,
        control: controlTypeForActionField(f),
        required: f.required === true,
        ...(f.refTypes !== undefined ? { refTypes: [...f.refTypes] } : {}),
      })),
      ...(ac !== undefined ? { approval: approvalButtonSpec(ac.scenarioBinding.decisionKind) } : {}),
    }
  }
  const dicts: UiMap['dicts'] = {}
  for (const d of pkg.dictionaries) {
    dicts[d.id] = {
      values: [...d.values],
      disabled: [...(d.disabled ?? [])],
      labels: { ...(d.labels ?? {}) },
    }
  }
  const ruleNames: Record<string, string> = {}
  for (const r of pkg.scoreRules ?? []) ruleNames[r.id] = r.name
  for (const r of pkg.exclusionRules ?? []) ruleNames[r.id] = r.name
  return { scenarioId, layouts, objects, behaviors, dicts, ruleNames }
}
