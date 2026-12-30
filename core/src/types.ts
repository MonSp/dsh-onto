/**
 * O1/O2/O3 业务本体模型类型 —— 对应规范 §3/§6 的建模要素。
 *
 * ID 语法（§3.3）：`<TYPE>-<PKG_TAG>-<NAME>`，TYPE ∈ {PKG,OBJ,REL,BHV,RULE,SKL,SCN,TOOL,FM,SRC,AGT,AUD}；
 * 字典 `dict-<slug>`；属性引用 `<OBJ|REL ID>.<attrName>`。
 */
import type { A2uiSurfaceMessage } from './surface.js'

/** 包签发状态机（§3.4）：DRAFT → IN_REVIEW → ISSUED。 */
export type PackageStatus = 'DRAFT' | 'IN_REVIEW' | 'ISSUED'

/** 知识原料七类（§5.1；CONVERSATION 为对话轮次原料，conversational-modeling P3；
 *  DOCUMENT 文档类原料（PDF 提取文本/表格文本），zero-concept-loop P2）。 */
export type SourceType =
  | 'LEGACY_SYS'
  | 'CASE_SAMPLE'
  | 'POLICY'
  | 'SCHEMA_API'
  | 'WORK_ORDER'
  | 'CONVERSATION'
  | 'DOCUMENT'

export const SOURCE_TYPES: readonly SourceType[] = [
  'LEGACY_SYS',
  'CASE_SAMPLE',
  'POLICY',
  'SCHEMA_API',
  'WORK_ORDER',
  'CONVERSATION',
  'DOCUMENT',
]

/* ═══════════════════════════════════════════════════════════════════════════
 * O1 对象层
 * ═══════════════════════════════════════════════════════════════════════════ */

export type AttributeType = 'string' | 'int' | 'float' | 'bool' | 'date' | 'enum' | 'ref'

/** 属性级内置规则（吸收 OMF v9 §4.1.1 下沉判定链第一级）：表达式用 `value` 占位本属性值。 */
export interface AttrRule {
  expression: string
  message?: string
}

/** 对象不变性（吸收 OMF v9 §2.3 聚合不变性）：对象内跨属性约束表达式。 */
export interface ObjectInvariant {
  expression: string
  message?: string
}

/** 值对象（吸收 OMF v9 §2.3.3）：无标识、值相等、默认不可变的嵌入结构。 */
export interface O1ValueObject {
  name: string
  /** 默认 true（框架口径：值对象默认不可变）。 */
  immutable?: boolean
  /** 值相等判定字段（须全部是本值对象的属性名）。 */
  equalityFields: string[]
  attributes: OntoAttribute[]
}

export interface OntoAttribute {
  name: string
  type: AttributeType
  /** type=enum 时指向 dict-<slug>。 */
  enumValuesRef?: string
  /** type=ref 时指向 OBJ-* 对象类型。 */
  refObject?: string
  required?: boolean
  description?: string
  /** 备注类建模声明（OMF §8.3 备注类→TEXTAREA 占整行）：string 属性显式标注多行文本。 */
  widget?: 'textarea'
  /** 属性级内置规则（只依赖本属性值 `value` 或同对象属性；再往上走对象不变性/O2 规则）。 */
  refRules?: AttrRule[]
  /** 来源锚点引用（类型判定指引 §五）：指向已登记 K 来源锚点（SRC-*）；命中校验见 kstore。 */
  sourceRef?: string
}

export interface O1ObjectType {
  id: string
  name: string
  idRule?: string
  attributes: OntoAttribute[]
  /** 值对象组（嵌入结构；默认不可变、按 equalityFields 值相等）。 */
  valueObjects?: O1ValueObject[]
  /** 对象不变性（对象内跨属性约束；表达式标识符 = 本对象属性名/值对象字段名）。 */
  invariants?: ObjectInvariant[]
  lifecycle?: string[]
  description?: string
  /** 元素级认证（吸收清单 P0-3）；编辑即失效（digest 绑定内容，CERT_STALE）。 */
  certification?: ElementCertification
  /** 显式同源声明（P2 版本 diff 配对）：本元素在对方版本中的来源元素 id（fork/改名留痕）。
   * 无声明不推定同源（TYPE-TAG 同构非同源证据）；配对语义见 diffview.pairVersionElements。 */
  lineageOf?: string
  /** B→K 链接（类型判定指引 §一）：指向 K 知识实体（KOBJ-*）。绑定包经此链接参与双算比对；
   * 无链接且与 K 同 id 的旧包维持同 id 配对（k-1 时代兼容）。 */
  knowledgeRef?: string
  /** 来源锚点引用（类型判定指引 §五）：指向已登记 K 来源锚点（SRC-*）。 */
  sourceRef?: string
}

export interface O1RelationType {
  id: string
  name: string
  from: string
  to: string
  attributes?: OntoAttribute[]
  description?: string
  /** B→K 链接（类型判定指引 §一）：指向 K 知识关系（R-*）。语义同 O1ObjectType.knowledgeRef。 */
  knowledgeRef?: string
  /** 来源锚点引用（类型判定指引 §五）：指向已登记 K 来源锚点（SRC-*）。 */
  sourceRef?: string
}

export interface O1Dictionary {
  id: string
  name: string
  values: string[]
  /** 退役项（吸收 OMF v9 §2.3.5「已用项停用而非删除」）：code 保留在册但不再可选。 */
  disabled?: string[]
  /** code → 显示名（code 为稳定存储值，label 可改不影响业务数据）。 */
  labels?: Record<string, string>
  description?: string
}

/* ═══════════════════════════════════════════════════════════════════════════
 * O2 行为规则层
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface O2BehaviorType {
  id: string
  name: string
  /** 锚点对象类型（OBJ-*）。 */
  anchor: string
  /** 该行为产生/使用的关系类型（REL-*）。 */
  relations?: string[]
  states?: string[]
  trigger?: string
  description?: string
  /**
   * 动作契约（M1-C；方案 §6）：行为转正式动作时的受校验契约扩展。
   * 不在本体包中嵌入任意代码——条件为受限可校验表达；真实实例状态由连接器核验。
   */
  actionContract?: ActionContract
}

/** 动作载荷字段契约（白名单/必填/类型/范围；ref 字段限定允许对象类型）。 */
export interface ActionFieldSpec {
  name: string
  type: 'string' | 'int' | 'float' | 'bool' | 'date' | 'ref'
  required: boolean
  /** 数值范围（int/float）。 */
  range?: { min?: number; max?: number }
  /** ref 字段：允许的对象类型（OBJ-*；其余拒绝）。 */
  refTypes?: string[]
  /** 备注类建模声明（OMF §8.3 备注类→TEXTAREA 占整行）：string 字段显式标注多行文本。 */
  widget?: 'textarea'
}

/**
 * 动作契约（M1-C，方案 §6）：载荷字段白名单、对象角色与关系要求、允许的前置状态
 * 及所需权限、支持的连接器能力与契约版本、场景是否允许提出该动作及要求哪类人工决定。
 * 条件为受限合取表达（attr op 常量），不嵌任意代码；派生进 tool-contracts 沿 DERIVED_DRIFT 链。
 */
export interface ActionContract {
  /** 载荷字段白名单（不在表内字段 → 拒绝）。 */
  fields: ActionFieldSpec[]
  /** 对象角色与关系要求（锚点对象须处于的关系/状态）。 */
  requires?: {
    /** 须存在的关系类型 id（REL-*）。 */
    relations?: string[]
    /** 须满足的状态属性条件（受限合取：attr op 常量）。 */
    states?: ActionCondition[]
  }
  /** 允许的前置状态（对象状态机；受限合取）。 */
  precondition?: ActionCondition[]
  /** 所需业务角色（对照 BusinessIdentity.roles；缺省沿操作级角色策略）。 */
  requiredRoles: string[]
  /** 支持的连接器能力与契约版本。 */
  connector: { capability: string; contractVersion: string }
  /** 场景绑定：是否允许提出该动作 + 要求哪类人工决定。 */
  scenarioBinding: { scenarioId: string; decisionKind: 'business-review' | 'approval' | 'both' }
}

/** 受限条件（合取项）：`<attr> <op> <常量>`——可校验，不嵌任意代码。 */
export interface ActionCondition {
  attr: string
  op: '=' | '!=' | '>' | '<' | '>=' | '<='
  value: string | number
}

export interface O2ScoreRule {
  id: string
  name: string
  description?: string
  /** 全包打分规则权重合计必须 = 1.0。 */
  weight: number
  /** 特征表达式，映射到 [0,1]。 */
  expression: string
  threshold?: number
  /** 证据模板，占位符 {featureName} 以特征值回填。 */
  evidenceTemplate?: string
  /**
   * 特征 → 对象/关系 ID（可选，v0.2.1 全链路）：图谱据此画规则→O1 边。
   * 仅图谱/文档语义，不参与打分；值须闭合到 OBJ-* / REL-*。
   */
  featureSources?: Record<string, string>
  /** 元素级认证（吸收清单 P0-3）；编辑即失效（digest 绑定内容，CERT_STALE）。 */
  certification?: ElementCertification
  /** 显式同源声明（P2 版本 diff 配对）：本元素在对方版本中的来源元素 id（fork/改名留痕）。
   * 无声明不推定同源（TYPE-TAG 同构非同源证据）；配对语义见 diffview.pairVersionElements。 */
  lineageOf?: string
}

export interface O2ExclusionRule {
  id: string
  name: string
  /** drop=剔除；downweight=按 factor 降权。 */
  action: 'drop' | 'downweight'
  factor?: number
  /** 条件表达式，打分前执行。 */
  condition: string
  description?: string
  /** 特征 → 对象/关系 ID（可选，同 O2ScoreRule.featureSources）。 */
  featureSources?: Record<string, string>
  /** 元素级认证（吸收清单 P0-3）；编辑即失效（digest 绑定内容，CERT_STALE）。 */
  certification?: ElementCertification
  /** 显式同源声明（P2 版本 diff 配对）：本元素在对方版本中的来源元素 id（fork/改名留痕）。
   * 无声明不推定同源（TYPE-TAG 同构非同源证据）；配对语义见 diffview.pairVersionElements。 */
  lineageOf?: string
}

export interface O2SkillTemplate {
  id: string
  name: string
  /** 方法论模板权重集合必须与打分规则集合一致（同 ID 同权重）。 */
  weights: Record<string, number>
  steps?: string[]
  outputTemplate?: string
  description?: string
  /** 元素级认证（吸收清单 P0-3）；编辑即失效（digest 绑定内容，CERT_STALE）。 */
  certification?: ElementCertification
  /** 显式同源声明（P2 版本 diff 配对）：本元素在对方版本中的来源元素 id（fork/改名留痕）。
   * 无声明不推定同源（TYPE-TAG 同构非同源证据）；配对语义见 diffview.pairVersionElements。 */
  lineageOf?: string
}

/**
 * 元素级认证（吸收清单 P0-3，参考 Auto Ontology Certification）：对象/规则/模板各自可
 * 由专家盖章；`digest` = 元素内容（不含本字段）的 sha256——编辑即认证自动失效
 * （视同草稿）。认证人不得为 agent/llm（认定在人工红线同口径）。
 */
export interface ElementCertification {
  /** 认证人（人工身份）。 */
  by: string
  /** 认证时刻 ISO。 */
  at: string
  /** 元素内容指纹：sha256(canonicalJson(元素去掉本字段))。 */
  digest: string
  note?: string
}

/* ═══════════════════════════════════════════════════════════════════════════
 * O3 场景层
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface O3Input {
  name: string
  type: string
  required: boolean
  description?: string
}

export type PipelineStepType =
  | 'DATA_INGEST'
  | 'BEHAVIOR_CALL'
  | 'RULE_EVALUATE'
  | 'SKILL_RUN'
  | 'AUDIT_CHECK'
  | 'HUMAN_REVIEW'
  // O4 分析计划查询步（类型判定指引；调用 O5 查询）。O3 卡存量不用此值。
  | 'QUERY'

export interface O3PipelineStep {
  stepId: string
  stepType: PipelineStepType
  /** RULE_EVALUATE 专属：before-scoring = 排除段。 */
  order?: 'before-scoring'
  skillRefs?: string[]
  label?: string
}

export interface O3OutputContract {
  mustInclude: string[]
  forbiddenPhrases: string[]
}

export interface O3ReviewGate {
  required: boolean
  threshold: number
  /**
   * 排除件也进人工复核队列（P-1 多场景协作拍板项）：true 时 requireReviewFor
   * 追加被排除候选 ID。缺省/ false = 现状（只收达阈值的有分候选）。
   */
  includeExcluded?: boolean
}

export interface O3ScenarioCard {
  id: string
  name: string
  goal: string
  boundary: string
  inputs: O3Input[]
  outputs: { fields: string[] }
  pipeline: O3PipelineStep[]
  /**
   * 本场景 BEHAVIOR_CALL 步执行的行为范围（conversational-modeling v1.1）。
   * 缺省 = 全部行为（向后兼容）；显式数组 = 限定范围，元素须闭合。
   */
  behaviorRefs?: string[]
  /**
   * O4 分析计划引用（类型判定指引）：场景卡不内嵌流程步骤，经 flowRefs 指向
   * `o4-analysis-plans/` 计划；load 期有命中的 flowRef 时内存 pipeline = 计划步骤
   * （消费点统一读 pipeline），保存时命中计划的场景不回写 pipeline。
   */
  flowRefs?: string[]
  /** O5 查询引用（指引 o5-queries/）；包内闭合由 validate 校验。 */
  queryRefs?: string[]
  /** 平台角色编码引用（由平台角色权限体系解释，本体包不定义主体）。 */
  roleRefs?: string[]
  /** 本场景 before-scoring 步执行的排除规则范围；缺省 = 全部，显式数组须闭合。 */
  exclusionRefs?: string[]
  /**
   * 本场景打分段执行的打分规则范围（D13 多场景协作）：缺省 = 全部（包级权重合计 1.0）；
   * 显式数组 = 只求值圈内规则——范围外规则不参与加权、不因缺特征落待核实。
   */
  scoreRefs?: string[]
  /**
   * 场景内含数据准备（scenario-prep S2.1）：种子由调用方经 run_scenario.seedIds 传入，
   * 场景卡只声明怎么扩/是否投影派生。缺省 = 无准备（输入即全部，零回归）。
   */
  prep?: O3ScenarioPrep
  outputContract: O3OutputContract
  reviewGate: O3ReviewGate
  /** 三层闭合闸门清单，如 [O1_CLOSED, O2_CLOSED, O3_CLOSED]。 */
  auditChecks: string[]
  /**
   * 随包默认报表页契约（chat-run-report 图注「契约＝设计时定义」的布局侧）：
   * 预置可复用报表 surface，随 O3 场景卡发布（进派生指纹/发布台账）。
   * 消费方：生成页客户端（缺省用它替代 buildDefaultReportSurface，不合法时运行面回退默认模板）
   * 与 listScenarios 透出；core reportpage / runtime 对话报表工具暂不消费此字段。
   * 不合法时校验上墙（REPORT_SURFACE_INVALID）。工作区沉淀的 ReportPage 仍可覆盖。
   */
  reportSurface?: A2uiSurfaceMessage
}

/** 场景 prep 声明（S2.1）。`expand` 与 `features` 均可选；两者都缺省 = 无准备。 */
export interface O3ScenarioPrep {
  /** 扩图；声明后调用方可传 seedIds 圈定业务范围。无 seedIds 时不扩图（全量执行合法）。 */
  expand?: {
    /** 0..3，默认 1（沿 subgraph-expansion 硬上限）。 */
    hops?: number
    /** 默认 'both'。 */
    direction?: 'out' | 'in' | 'both'
    relationTypes?: string[]
  }
  /** 打分前执行 projectFeatures + 包级 featureRecipes；默认 false（零回归）。 */
  features?: boolean
}

/* ═══════════════════════════════════════════════════════════════════════════
 * O4 分析计划 / O5 查询 / O6 行为（类型判定指引 ontology-modeling-type-guide §一）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** O4 步骤类型 = O3 六槽 + QUERY（查询步调用 O5）。 */
export type O4StepType = PipelineStepType | 'QUERY'

export interface O4PlanStep {
  stepId: string
  stepType: O4StepType
  /** RULE_EVALUATE 专属：before-scoring = 排除段。 */
  order?: 'before-scoring'
  skillRefs?: string[]
  label?: string
  /** QUERY 步引用的 O5 查询 id（包内闭合由 validate 校验）。 */
  queryRefs?: string[]
  /** BEHAVIOR_CALL 步引用的行为 id（O6 BEHAVIOR-* ∪ 旧 BHV-* 双轨；闭合由 validate 校验）。 */
  behaviorRefs?: string[]
  /** 步骤引用的 O2 规则 id（score/exclusion/derate；闭合由 validate 校验）。 */
  ruleRefs?: string[]
  /** 前置步 stepId；DAG 闭合无环、≤20 步由 validate 校验。 */
  dependsOn?: string[]
}

/** O4 分析计划（指引 §一 o4-analysis-plans/）：端到端协同流与步骤编排；
 * 经 sceneRef 绑定唯一 O3 场景入口，步骤调用 O5/O6/O2，可标记人工复核。 */
export interface O4AnalysisPlan {
  /** PLAN-<TAG>-<NAME>。 */
  id: string
  name: string
  /** 绑定的 O3 场景入口 id（SCN-*，唯一）。 */
  sceneRef: string
  steps: O4PlanStep[]
}

/** O5 聚合声明：一对多来源必须显式声明（none/group-by/count）。 */
export type O5Aggregation = 'none' | 'group-by' | 'count'

export interface O5Join {
  /** 关联路径上的来源对象 id（O1 对象）。 */
  objectId: string
  /** 关联类型（受支持集合由 validate 白名单校验）。 */
  type: string
  /** 关联条件（属性引用对，如 OBJ-A.key=OBJ-B.key）。 */
  on: string
}

/** O5 查询与报表（指引 §一 o5-queries/）：跨对象查询、统计与固定报表；
 * 不引用规则、权限与流程；与 O6 的 QUERY 行为配对。 */
export interface O5Query {
  /** QUERY-<TAG>-<NAME>。 */
  id: string
  name: string
  sourceObjects: string[]
  joins?: O5Join[]
  parameters?: { name: string; type: string; required?: boolean }[]
  conditions?: string[]
  /** 结果列（对象闭合由 validate 校验）。 */
  resultColumns: { objectRef: string; attr: string; as?: string }[]
  aggregation?: O5Aggregation
}

export type O6Capability = 'READ' | 'WRITE'
export type O6FailureSemantics = 'ABORT' | 'COMPENSATE' | 'MANUAL'

export interface O6SyncTrigger {
  /** 下游行为 id；必须作用于其他对象，补偿行为禁止出现在任何联动链（validate 校验）。 */
  behaviorRef: string
  /** 联动条件外置引用 O2 规则。 */
  ruleRef?: string
}

/** O6 行为模型（指引 §一 o6-behaviors/）：业务系统发起的受控动作，
 * 一次行为 = 前置条件 → 工具执行 → 后置条件 → syncTriggers 联动 → 按失败语义处置；
 * 已发生的事实事件归 O1 对象与关系，不写入行为。 */
export interface O6Behavior {
  /** BEHAVIOR-<TAG>-<NAME>，动宾短语命名。 */
  id: string
  name: string
  capability: O6Capability
  /** 发起行为的聚合根（O1 对象 id）。 */
  ownerEntity: string
  /** 行为作用的聚合根（O1 对象 id）。 */
  objectEntity: string
  inputObjectTypes: string[]
  outputs?: string[]
  preconditions?: string[]
  postconditions?: string[]
  failureSemantics: O6FailureSemantics
  /** failureSemantics=COMPENSATE 时必填且指向存在的行为。 */
  compensateBehaviorRef?: string
  syncTriggers?: O6SyncTrigger[]
  /** 联动/判定条件外置引用 O2 规则。 */
  ruleRef?: string
  toolSkillSlug?: string
  toolActionCode?: string
  /** 关联 K 知识行为（领域语义 ↔ 可执行契约）。 */
  knowledgeBehaviorRef?: string
}

/** RunRecord 人审面对账用的 prep 摘要（S2.4；不进模型面）。 */
export interface ScenarioPrepSummary {
  expanded?: {
    seeds: string[]
    hops: number
    objects: number
    truncated: boolean
  }
  projectedWrites?: number
  derived?: string[]
  /**
   * since 派生时间基准 ISO（与本轮 startedAt 同源，单次捕获）。
   * 双 digest 只能发现数据变化，此字段还原「按哪个时刻算 since」的计算条件。
   */
  sinceBasis?: string
  /**
   * 事实覆盖留痕（可信取数 T1.1）：调用方预置特征被对象事实/配方派生值覆盖的冲突对。
   * 仅人审面对账；模型面经 pendingChecks 另行降级提示。
   */
  featureOverrides?: FeatureOverride[]
}

/**
 * 事实覆盖记录（可信取数 T1.1）：调用方预置特征与对象事实/配方派生值冲突时，
 * 事实值写入 features，冲突对留痕供人审对账与审计溯源。
 */
export interface FeatureOverride {
  candidateId: string
  key: string
  caller: number | string
  fact: number | string
}

/**
 * 特征来源状态（R5 无事实特征显式降级）：参与评分/排除的特征逐条记录来源，
 * 声明来源缺失的预置值不得伪装为可复算事实。
 */
export type FeatureSourceKind =
  /** 对象投影（featureSources → 对象 attrs，本轮可复算）。 */
  | 'object-fact'
  /** 合法配方派生（since/count/sum/ratio，记录实际输入与计算条件）。 */
  | 'derived'
  /** 可信连接器供数（provenance=connector 的对象投影/派生）。 */
  | 'connector'
  /** 未核实调用方值（声明源缺失 / 配方缺输入 / 来源未声明——不可复算）。 */
  | 'unverified-caller'

export interface FeatureSourceRecord {
  candidateId: string
  key: string
  source: FeatureSourceKind
  /**
   * 有声明契约（featureSources 或 featureRecipes）——契约在而事实缺 = 伪装面，
   * 须逐候选降级；来源未声明（旧输入面）只留痕。
   */
  declared: boolean
  /** 详情：投影目标 / 配方与实际输入 / 缺失原因（审计与人审对账用）。 */
  detail: string
}

/** 确定性特征配方（PR#18 features.ts；scenario-prep S2.2 包级复用同一类型）。 */
export interface FeatureRecipe {
  /** 写入 features 的键。 */
  name: string
  kind: 'since' | 'count' | 'sum' | 'ratio'
  /** since：对象上的时间戳属性名；sum：行为事件上的数值属性名。 */
  attr?: string
  /**
   * count/sum：统计源——只准 behaviors（O2 行为的发生记录/事件）。
   * 关系是稳定结构（O1），不作流水账统计；流水型数据请建模为行为事件。
   */
  source?: 'behaviors'
  /** count/sum：实例过滤（type 精确匹配；attr+equals 同时给出才过滤字段值）。 */
  filter?: { type?: string; attr?: string; equals?: string | number }
  /** sum：事件时间字段（读直键或 attrs 袋），缺省 occurredAt。仅带窗（windowHours）时生效。 */
  timeField?: string
  /** sum：时间窗小时数（相对注入 now 的闭窗 [now−w, now]）；给出时窗口才有意义。 */
  windowHours?: number
  /** ratio：分子/分母特征键。 */
  num?: string
  den?: string
  /** ratio：分母下限，den < minDen → 缺省（待核实）。 */
  minDen?: number
  /** since / sum(带窗)：基准时刻 ISO；缺省 = 调用方注入（测试/回放固定 now）。包级配方禁写此字段。 */
  now?: string
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 绑定（bindings/）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface O1FieldMap {
  id: string
  /** 源字段名。 */
  source: string
  /** 目标属性引用 `<OBJ|REL ID>.<attrName>`。 */
  target: string
  description?: string
}

/** API 形态（信封/分页）；地址与凭证仍在部署侧，包内只描述结构（api-to-plugin S2.1）。 */
export interface ApiShapePagination {
  /** cursor=游标翻页；offset=偏移翻页；none=一次取完。 */
  mode: 'cursor' | 'offset' | 'none'
  /** cursor 模式：请求游标参数名（缺省 cursor）。 */
  cursorParam?: string
  /** cursor 模式：响应下一页游标字段名（缺省 nextCursor；空/缺=无下一页）。 */
  nextField?: string
  /** offset 模式：limit 参数名（缺省 limit）。 */
  limitParam?: string
  /** offset 模式：offset 参数名（缺省 offset）。 */
  offsetParam?: string
  /** offset 模式：每页条数（缺省 100）。 */
  pageSize?: number
  /** 响应完整性字段名（缺省 complete；显式 false → complete=false）。 */
  completeField?: string
}

export interface ApiShape {
  /** collections=每集合一次 GET；snapshot=单请求多集合。 */
  mode: 'collections' | 'snapshot'
  /** collections 模式：集合路径模板，须含 `{collection}`。 */
  collectionPath?: string
  /** snapshot 模式：单请求路径。 */
  path?: string
  /** collections 模式：items 字段路径（缺省 items）。 */
  itemsPath?: string
  /** snapshot 模式：集合键 → 响应体 JSON 路径（如 `bins`、`data.bins`）。 */
  collectionPaths?: Record<string, string>
  pagination: ApiShapePagination
}

export interface O1ApiSource {
  id: string
  name: string
  sourceType: SourceType
  endpoint?: string
  description?: string
  /** API 形态声明（供配置驱动连接器/采样使用；手写连接器可缺省）。 */
  shape?: ApiShape
}

/** source-maps：源字段 → 目标属性名（对象映射内，target 是本对象类型上的属性名）。 */
export interface O1SourceFieldMap {
  source: string
  target: string
  description?: string
}

/** 关系端点：self=本行对象 id；{field}=字段值即对端对象 id（数组字段→多条关系）。 */
export type SourceMapEndpoint = 'self' | { field: string }

export interface O1ObjectSourceMap {
  id: string
  kind?: 'object'
  collection: string
  /** 目标对象类型（OBJ-*）。 */
  objectType: string
  /** 实例 id 模板：`<field>` 占位 + 字面分隔符（与 O1 idRule 同构）。 */
  idTemplate: string
  /** 业务记录时间字段（业务窗/时效门用）。 */
  timeField?: string
  /** 源字段→属性映射；缺省按同名全映。 */
  fields?: O1SourceFieldMap[]
  description?: string
}

export interface O1RelationSourceMap {
  id: string
  kind: 'relation'
  collection: string
  relationType: string
  from: SourceMapEndpoint
  to: SourceMapEndpoint
  /** 对端所在集合键（断引用检查与提示用）。 */
  targetCollection?: string
  description?: string
}

export interface O1CandidateSourceMap {
  id: string
  kind: 'candidate'
  collection: string
  /** 候选 id 字段。 */
  idField: string
  /** 候选归属对象 id 字段（须命中同批对象 id）。 */
  objectRefField: string
  /** objectRef 指向的对象类型（断引用检查用）。 */
  objectType?: string
  /** 特征名 → 源字段。 */
  features?: Record<string, string>
  /** 标签数组字段。 */
  tagsField?: string
  description?: string
}

export interface O1BehaviorSourceMap {
  id: string
  /** behavior=独立集合即事件行；behavior-list=行内嵌套事件数组。 */
  kind: 'behavior' | 'behavior-list'
  collection: string
  behaviorType: string
  /** 归属对象 id 模板（占位取自归属行：list 模式为父行，否则为本行）。 */
  objectRefTemplate: string
  /** 事件行上的时间字段。 */
  timeField?: string
  /** 行为属性名 → 事件行源字段。 */
  attrMap?: Record<string, string>
  /** behavior-list：行内事件数组字段路径。 */
  eventsPath?: string
  description?: string
}

export type O1SourceMap =
  | O1ObjectSourceMap
  | O1RelationSourceMap
  | O1CandidateSourceMap
  | O1BehaviorSourceMap

/* ═══════════════════════════════════════════════════════════════════════════
 * 包元数据与内存模型
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface IssueRecordEntry {
  version: string
  issuedAt: string
  issuedBy: string
  note?: string
  /** 可选库外锚点：派生 manifest 的 sha256（防「改派生物+改 manifest」双改，§8.1.5）。 */
  manifestDigest?: string
}

/** 数据来源标识（RaaS §2.4 多租户条件化）：包元数据声明所依赖数据源的 provenance（dataTrust 轴）。 */
export interface PackageDataSourceRef {
  id: string
  provenance: 'connector' | 'inline' | 'file' | 'unspecified'
  note?: string
}

export interface PackageMeta {
  kind: 'BusinessOntologyPackage'
  name: string
  version: string
  domain: string
  metaFrameworkVersion: string
  status: PackageStatus
  issueRecord: IssueRecordEntry[]
  /** 跨包引用必须在此声明；未声明的外部 ID 视为未闭合。 */
  externalRefs?: string[]
  /** 业务租户 ID（RaaS §2.4）：可缺省（单租户专部署由部署侧绑定）；格式预埋，后移不返工。 */
  tenant?: string
  /** 数据来源标识（RaaS §2.4）：connector/inline/file/unspecified（dataTrust 轴）。 */
  dataSources?: PackageDataSourceRef[]
  /** K 层绑定（ontology-three-layer P2）：引用 + 快照绑定；包内 O1 优先、K 补齐（双解析兼容）。 */
  knowledgeRef?: KnowledgeRef
}

/** 一个业务本体包版本的完整内存模型。 */
export interface OntologyPackage {
  meta: PackageMeta
  objects: O1ObjectType[]
  relations: O1RelationType[]
  dictionaries: O1Dictionary[]
  behaviors: O2BehaviorType[]
  /** O6 行为模型（类型判定指引 o6-behaviors/）：业务系统受控动作；与 O2 旧 behavior-types 并存至迁移波次收口。 */
  o6Behaviors: O6Behavior[]
  scoreRules: O2ScoreRule[]
  exclusionRules: O2ExclusionRule[]
  /** O2 降权规则 DERATE（类型判定指引批 4）：命中按 derateFactor 连乘降权；缺省 []。 */
  derateRules: O2DerateRule[]
  skillTemplates: O2SkillTemplate[]
  scenarios: O3ScenarioCard[]
  /** O4 分析计划（类型判定指引 o4-analysis-plans/；经场景 flowRefs 绑定，缺省 []）。 */
  analysisPlans: O4AnalysisPlan[]
  /** O5 查询与报表（类型判定指引 o5-queries/；场景 queryRefs 与 O4 QUERY 步引用，缺省 []）。 */
  queries: O5Query[]
  /** O2 处置阈值与特征缩放（类型判定指引 feature-scaling.yaml）；文件缺省不落键。 */
  featureScaling?: FeatureScaling
  fieldMaps: O1FieldMap[]
  apiSources: O1ApiSource[]
  /** 源映射（bindings/source-maps.yaml）：配置驱动取数的转换契约（api-to-plugin S2.1）。 */
  sourceMaps: O1SourceMap[]
  /**
   * 包级特征配方（scenario-prep S2.2 / PR#18 P6）：落 package.yaml，自动进派生指纹。
   * 仅当场景 prep.features=true 时由执行层注入 now 后执行 deriveFeatures；包内禁写 now。
   */
  featureRecipes?: FeatureRecipe[]
}

/** O2 降权规则（类型判定指引 ruleType=DERATE）：只判断计算，不改变对象状态。 */
export interface O2DerateRule {
  id: string
  name: string
  /** 降权因子，0 < derateFactor ≤ 1（命中连乘；1 = 未降权）。 */
  derateFactor: number
  condition: string
  featureSources?: Record<string, string>
  evidenceTemplate?: string
  description?: string
  /** 元素级认证（P0-3）：与其它 O2 元素同口径。 */
  certification?: ElementCertification
}

/** O2 处置阈值与特征缩放（类型判定指引 feature-scaling.yaml）：
 * 0 ≤ reviewThreshold < highRiskThreshold ≤ 1。 */
export interface FeatureScaling {
  disposition: {
    reviewThreshold: number
    highRiskThreshold: number
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 校验与质量分（§7）
 * ═══════════════════════════════════════════════════════════════════════════ */

export type IssueLevel = 'error' | 'warn' | 'info'

export interface ValidationIssue {
  level: IssueLevel
  code: string
  message: string
  where: string
}

export interface QualityReport {
  package: string
  version: string
  generatedAt: string
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  info: ValidationIssue[]
  /** clamp(0, 100, 100 - 10×errors - 2×warnings)。 */
  score: number
  passed: boolean
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 派生（§8）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ManifestEntry {
  path: string
  sha256: string
  /** O→L 层标注（conversational-modeling P4）：L2 工具池 / L3 技能 / L4 专家；引擎配置等可缺省。 */
  layer?: 'L1' | 'L2' | 'L3' | 'L4'
}

export interface DerivedManifest {
  kind: 'DerivedManifest'
  package: string
  version: string
  domain: string
  /** 租户/来源标识镜像（RaaS §2.4，信息性字段；防漂移由 package.yaml 源指纹覆盖）。 */
  tenant?: string
  dataSources?: PackageDataSourceRef[]
  /** 跨层指纹（ontology-three-layer P2）：B 绑定 K 快照的版本与内容摘要（K 改动不触碰已绑定 B）。 */
  knowledgeRef?: KnowledgeBindingInfo
  generatedAt: string
  /** 所有源文件指纹的聚合摘要。 */
  sourceDigest: string
  sources: ManifestEntry[]
  derived: ManifestEntry[]
}

export type LoadGateResult =
  | { ok: true; manifest: DerivedManifest }
  | { ok: false; code: 'DERIVED_DRIFT'; reason: string }

/* ═══════════════════════════════════════════════════════════════════════════
 * 运行时（§9）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface RuntimeObjectInstance {
  id: string
  type: string
  attrs: Record<string, JsonValue>
}

export interface RuntimeRelationInstance {
  id: string
  type: string
  from: string
  to: string
  attrs?: Record<string, JsonValue>
}

export interface RuntimeBehaviorInstance {
  id: string
  type: string
  anchorRef: string
  objectRef: string
  occurredAt: string
  source?: string
  /** 事件属性（source-maps attrMap 落地；可选）。 */
  attrs?: Record<string, JsonValue>
}

export interface RuntimeCandidate {
  candidateId: string
  objectRef: string
  /** 特征值；表达式映射到 [0,1]；缺失特征 → 待核实。 */
  features: Record<string, number | string>
  tags: string[]
}

export interface RuntimeDataset {
  objects: RuntimeObjectInstance[]
  relations: RuntimeRelationInstance[]
  behaviors?: RuntimeBehaviorInstance[]
  candidates: RuntimeCandidate[]
  /**
   * 数据来源信任面（可信取数 T1.2）：inline=Agent 内联提交（未核验）；
   * file=工作区数据文件；connector=可信取数接口。缺省 = 来源未声明（不触发信任检查）。
   */
  provenance?: 'inline' | 'file' | 'connector'
}

/**
 * 六证据态（吸收清单 P2 二轮深比，Auto Ontology query-validation 同判）：
 * 回答里每条陈述标注证据态——观测/计算/建模/预测/建议/承诺，说不清标 `modeled`
 * （最弱假设），不得把 modeled/predicted 说成 observed/committed（认定红线的细粒度形态）。
 */
export type EvidenceState =
  | 'observed'      // 观测：数据/运行记录里直接看到
  | 'computed'      // 计算：规则引擎/特征派生算出
  | 'modeled'       // 建模：本体假设/模板推断
  | 'predicted'     // 预测：模型外推
  | 'recommended'   // 建议：处置推荐（非决定）
  | 'committed'     // 承诺：已批准/已执行的动作

export interface EvidenceChainEntry {
  ruleId: string
  score: number
  evidence: string
  /** 六证据态标注（P2 口径，出口装配层）：规则引擎产出=计算。旧记录/直调路径缺此键。 */
  evidenceState?: EvidenceState
}

export interface PendingCheck {
  ruleId?: string
  missing?: string[]
  note: string
  /**
   * 可执行回指（issue #33 缺口1）：缺特征类待核实 → 回查询/补数重算所需种子与来源。
   * 仅缺特征类条目携带（missing 非空）；旧记录/审计类条目无此键。
   */
  refill?: {
    /** 缺失特征名（与 missing 同源，显式命名便于页面预填）。 */
    missingFeatures: string[]
    /** 缺失特征的声明来源类型（规则 featureSources 解析；未声明则空）。 */
    sourceTypes: string[]
    /** 建议回查/补数种子（候选对象 id，可直接作 seedIds）。 */
    seedIds: string[]
    /** 建议动作：query-objects=先回查询补数；rerun-scenario=直接带种子重算。 */
    suggestedAction: 'query-objects' | 'rerun-scenario'
  }
}

export interface CandidateResult {
  candidateId: string
  objectRef: string
  riskScore: number
  /** P0-5：按 reviewGate.threshold 推导的中文等级（高/中/低）。 */
  riskLevel?: string
  hitRuleIds: string[]
  evidenceChains: EvidenceChainEntry[]
  narrative: string[]
  /**
   * 六证据态标注（P2 口径，出口装配层）：与 narrative 同序同长——每条叙述标注
   * 观测/计算/建模/预测/建议/承诺（模板行=建模，证据链兜底行=计算，推荐措辞=建议）。
   * 旧记录/直调路径缺此键。
   */
  narrativeStates?: EvidenceState[]
  pendingChecks: PendingCheck[]
  pendingVerification: boolean
  /**
   * 降权因子（排除段 downweight 连乘；1=未降权）。审计复算：
   * clamp(ΣruleHitLog.score × weightFactor) = riskScore。旧记录缺此键——
   * 复核面对降权候选按「不可复算」如实归因，不冒充一致。
   */
  weightFactor?: number
  /** 命中的降权排除规则（ruleId + 各自生效 factor；空数组/缺省=未降权）。 */
  exclusionHits?: Array<{ ruleId: string; factor: number }>
}

export interface RuleHitLogEntry {
  ruleId: string
  candidateId: string
  score: number
  ts: string
}

export interface AuditCheckEntry {
  check: string
  closed: boolean
  detail: string
  ts: string
  /** 默认 true（参与 passed 与待核实降级）；false=提示项（如 DATA_TRUST），只留痕不阻断。 */
  blocking?: boolean
}

export interface ForbiddenPhraseHit {
  phrase: string
  where: string
}

export interface ScenarioRunResult {
  scenarioId: string
  runId: string
  startedAt: string
  candidates: CandidateResult[]
  excluded: Array<{ candidateId: string; ruleId: string }>
  /**
   * 排除条件特征缺口全量（含已 drop 候选——存活候选另挂 pendingChecks）。
   * 接入层投影缺失的审计面；模型面渲染按需摘要。
   */
  exclusionFeatureGaps?: Array<{ candidateId: string; ruleId: string; missing: string[] }>
  /** 永远为 true —— 认定出口只在人工（§12.1）。 */
  humanReviewRequired: true
  reviewGate: { threshold: number; required: boolean; requireReviewFor: string[] }
  ruleHitLog: RuleHitLogEntry[]
  audit: {
    checks: AuditCheckEntry[]
    forbiddenPhraseHits: ForbiddenPhraseHit[]
    passed: boolean
  }
  /** 执行层 prep 摘要（scenario-prep S2.4；人审对账，无准备时缺省）。 */
  prep?: ScenarioPrepSummary
  /**
   * 人审屏障（T2.2）：pipeline 里 HUMAN_REVIEW 之后的步骤未自动执行（待人工放行恢复）。
   * 现有包 HUMAN_REVIEW 均为末步 → 缺省无此字段（零回归）。
   */
  reviewBarrier?: { stepId: string; skipped: string[] }
  /**
   * 数据信任提示（可信取数 T1.2）：数据集声明 provenance 时回填。
   * verified 仅当 provenance='connector'；inline 数据经审计 DATA_TRUST 不闭合降级。
   */
  dataTrust?: { provenance: string; verified: boolean; note: string }
  /**
   * 有 prep 时回填的 effective 数据集（buildRunRecord 双 digest 用）。
   * enumerable:false——不进 JSON.stringify / 模型面 / RunRecord.result。
   */
  effectiveDataset?: RuntimeDataset
  /** 契约状态（M1-B）：规则与输出结构是否符合契约。缺省 = 非正式通道不判定。 */
  contractStatus?: ContractStatus
  /** 数据状态（M1-B）：来源/时效/完整性/特征依据。formal 缺依据 → 'insufficient'（不可处置）。 */
  dataStatus?: DataStatus
  /**
   * 草稿元素留痕（吸收清单 P0-3）：认证制度启用时，参与本轮的未认证（草稿/失效）
   * 元素 ID——调用方显式声明（allowDraftElements）后才运行，清单随结果上墙。
   */
  draftElements?: string[]
  /**
   * 未执行步骤留痕（评审 P1-2）：O4 计划 QUERY 步运行期查询通道未接入 → 显式记 stepId 数组
   * （与 reviewBarrier.skipped 同形）；全执行时缺省（零回归）。
   */
  skippedSteps?: string[]
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 可信数据与三状态（M1-B；接口基线 docs/design/bc-shared-interfaces.md）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 受保护存储 locator：完整快照落受控存储，结构只留可回查引用 + 摘要。 */
export interface SnapshotLocator {
  /** 受控存储内的快照键（如 snapshots/<id>.json）。 */
  key: string
  /** 快照内容 sha256（canonical JSON），防换内容保 locator。 */
  sha256: string
}

/**
 * 可信取数快照（方案 §5）：服务端连接器取数的来源证据。
 * 只证明「通过已登记来源获得」，不自动证明数据正确或业务完整——
 * 正式分析另查时效、完整性、必需特征与场景关系覆盖。
 */
export interface DataSnapshot {
  /** 服务端分配快照 ID（snap-<uuid8>）。 */
  snapshotId: string
  /** 服务端登记的 sourceId（apiSources 条目 id）；Agent 不得自称 provenance=connector。 */
  sourceId: string
  /** 连接器实现版本（部署配置登记）。 */
  connectorVersion: string
  /** 业务租户（身份面）；取数范围受 BusinessIdentity.dataScope 约束（C 包）。 */
  tenant: string
  /** 查询摘要：查询条件 canonical JSON 的 sha256（不存敏感参数本体）。 */
  queryDigest: string
  /** 取数时刻（ISO）。 */
  fetchedAt: string
  /** 业务时间范围（数据覆盖窗，时效判定用）。 */
  businessWindow: { from: string; to: string }
  /** 完整性：连接器报告分页/截断状态。complete=false → formal 不可得可处置结果。 */
  completeness: { complete: boolean; paged?: boolean; truncatedReason?: string }
  /** 快照 locator（受保护存储；Agent 上下文只出现 locator+摘要，不内联原始数据）。 */
  locator: SnapshotLocator
  /** 来源性质：simulated=本地/测试闭环（F1 记录须显式标注）；business-source=业务来源。 */
  nature: 'simulated' | 'business-source'
}

/** 规则与输出结构是否符合契约（O1/O2/O3 闭合 + 输出契约）。 */
export type ContractStatus = 'conformant' | 'non-conformant'

/**
 * 数据状态（方案 §5「三种结果不要混为一谈」）：
 * verified=连接器来源且时效/完整性/必需特征全过；conditional=探索通道或部分依据缺失
 * （条件性分数）；insufficient=formal 且缺源/超时效/不完整——不可完成/待补数，
 * 不得把「缺特征后 0 分」展示为低风险；unverified=内联/文件/未声明来源。
 */
export type DataStatus = 'verified' | 'conditional' | 'insufficient' | 'unverified'

/**
 * 人工复核状态（方案 §7；实体由 D 包 ReviewDecision 落，B 包先占位字段位）。
 * 与 humanReviewRequired 恒真声明分离——恒真字段不替代真实复核状态。
 * 三路径（OMF §6.5）：approved=通过 / rejected=驳回 / returned=退回打回修改（非终局否决）。
 */
export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'returned'

/**
 * 映射校验回执（audit-package P1a）：过程层「数据映射正确」的可指认凭据。
 * 随 RunRecord 落盘并入审计包——客户审计员据此复核「这批数据是怎么映射进
 * 对象/候选的、校验过没有」。回执只含结构化计数与诊断码，不展开行数据。
 */
export interface MappingReceipt {
  /** 回执口径版本。 */
  receiptVersion: 1
  /** 数据来源标记（provenance：connector/inline/file，dataTrust 轴）。 */
  provenance: 'connector' | 'inline' | 'file' | 'unspecified'
  /** source-maps 映射是否发生（true=配置映射连接器转换路径）。 */
  mappingApplied: boolean
  /** 映射契约身份（映射证据可得时）。 */
  mapBasis?: {
    package?: { name: string; version: string }
    /** source-maps 契约指纹：sha256(canonicalJson(maps))。 */
    mapsDigest?: string
    /** 包派生 manifest sourceDigest（派生链指纹）。 */
    sourceDigest?: string
  }
  /** 来源锚点（可指认）：connector=快照证据；file=文件指纹。 */
  sourceAnchor?: {
    snapshotId?: string
    sourceId?: string
    queryDigest?: string
    connectorVersion?: string
    nature?: 'simulated' | 'business-source'
    fileLocator?: string
    fileSha256?: string
  }
  /** 映射诊断汇总（错误/警告计数 + 代码归并计数）。 */
  diagnostics?: {
    errors: number
    warnings: number
    codes: Array<{ code: string; level: string; count: number }>
  }
  /** 映射产出计数（与 datasetSummary 对账；prep 前的输入侧）。 */
  counts?: { objects: number; relations: number; behaviors: number; candidates: number }
  businessWindow?: { from: string; to: string }
  /** 对账锚 === RunRecord.datasetDigest（回执与运行数据一致性可查）。 */
  datasetDigest: string
  issuedAt: string
}

/**
 * I 层实例绑定（ontology-three-layer P3）：哪次运行绑定哪份 B/K 快照与哪份数据。
 * 随 RunRecord 落库；审计包 manifest与经验卡随行携带（audit/experience 归层声明）。
 */
export interface InstanceBind {
  /** B 层绑定：包名@版本 + 派生 manifest 的 sourceDigest（同源同指纹，跨重复派生稳定）。 */
  businessOntology: { package: string; manifestDigest: string | null }
  /** K 层绑定：解析到的 k-<seq>；未绑定 knowledgeRef 为 null；K 暂不可解析时记录原始引用。 */
  knowledgeVersion: string | null
  /** 数据指纹（= RunRecord.datasetDigest，同值回指）。 */
  datasetDigest: string
}

/** 映射证据输入（buildRunRecord 汇入 MappingReceipt；连接器/取数路径自报）。 */
export interface MappingEvidenceInput {
  /** source-maps 映射已执行（配置映射连接器转换路径自报 true）。 */
  mappingApplied?: boolean
  mapBasis?: MappingReceipt['mapBasis']
  sourceAnchor?: MappingReceipt['sourceAnchor']
  /** 映射诊断（transformSourceRows 全量；buildRunRecord 归并为汇总）。 */
  diagnostics?: ValidationIssue[]
  businessWindow?: { from: string; to: string }
}

/**
 * 取数上下文（M1-B）：服务端连接器取数时随数据集传入，runScenario 据此统一判定
 * dataStatus——Agent、wire、CLI 同一入口策略（调用方要求 formal ≠ 已满足可信条件）。
 * 缺省 = 来源未声明。nature/complete/fresh 由服务端连接器与快照核验给出，
 * 不接受调用方自称（伪造来源 → 无 basis → 不得 verified）。
 */
export interface DataBasisInput {
  /** 来源性质（快照 nature）。 */
  nature?: 'simulated' | 'business-source'
  /** 取数完整性（连接器报告：分页/截断）。 */
  complete?: boolean
  /** 时效判定（服务端按业务时间窗判定）。 */
  fresh?: boolean
  /** 快照 ID（对账锚点）。 */
  snapshotId?: string
  /** 服务端登记 sourceId。 */
  sourceId?: string
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 答前可答性判定（吸收清单 P0-1；check_answerable）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 缺口建议动作：clarify=反问澄清；query-objects=回查询补数；switch-scenario=换场景。 */
export type AnswerabilityAction = 'clarify' | 'query-objects' | 'switch-scenario'

/** 可答性缺口：维度 × 名称 × 建议动作（答前反问/补数的可执行依据）。 */
export interface AnswerabilityGap {
  kind: 'scenario' | 'input' | 'feature' | 'object' | 'entity'
  name: string
  detail: string
  suggestedAction: AnswerabilityAction
  /**
   * 最接近候选清单（二轮深比增补，Auto Ontology check_answerable 候选回显）：
   * 同维度近邻名（bigram dice 相似度降序、确定性），直接当反问素材
   * （"包里没有 X，是不是想找 Y"）。无近邻时缺省不落键。
   */
  candidates?: string[]
}

/** 可答性报告：coverage = satisfied/checked；answerable = coverage >= threshold。 */
export interface AnswerabilityReport {
  scenarioId: string
  /** 原始问题（只回显，不解析）。 */
  question?: string
  answerable: boolean
  threshold: number
  coverage: number
  checked: number
  satisfied: number
  /** 场景声明的必填输入名（反问预填；未传 inputs 时不计 coverage）。 */
  requiredInputs: string[]
  gaps: AnswerabilityGap[]
  /**
   * 未覆盖实体清单（二轮深比增补）：opts.entities 中既不匹配概念（类型/特征/输入名）
   * 也不值级覆盖（= 数据实例属性值）的具名常量。未传 entities 时缺省不落键。
   */
  uncoveredEntities?: string[]
}

export interface AnswerabilityOptions {
  /** 运行数据（可选）：给出时按实例覆盖度判定特征/对象面。 */
  dataset?: RuntimeDataset
  /** 问题解析出的场景输入值（可选）：给出时校验必填输入齐备。 */
  inputs?: Record<string, string | number>
  /** coverage 阈值（缺省 1 = 全覆盖才可答）。 */
  threshold?: number
  /** 原始问题（只回显，不解析）。 */
  question?: string
  /**
   * 问题中的具名常量（可选，调用方抽取后传入）：逐个判定概念覆盖或**值级覆盖**——
   * 整串与数据实例的属性值/实例 ID 归一后全等（大小写/空白归一，equality-only）
   * 也算覆盖（Auto Ontology `_value_covered_entities` 口径："具名常量是数据里的值，
   * 不是概念"）。未传不计实体轴。
   */
  entities?: readonly string[]
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 知识库 → LLM 解析 → 候选队列（§5）
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface KnowledgeSourceRecord {
  id: string
  packageId: string
  sourceType: SourceType
  name: string
  content: string
  sha256: string
  parseStatus: 'uploaded' | 'parsed' | 'failed'
  uploadedAt: string
}

export type DraftStatus = 'pending' | 'approved' | 'merged' | 'rejected'

/** 草案目标类型全集（唯一事实源；类型与运行时校验共用，防双源漂移）。
 * 类型判定指引（ontology-modeling-type-guide）：起草协议覆盖知识层与 O1/O2/O3/BINDING/AGENT_ASSET；
 * O4/O5/O6 在业务本体源码维护，不进草案全集。 */
export const DRAFT_TARGET_KINDS = [
  'ObjectType',
  'RelationType',
  'Attribute',
  'Dictionary',
  'Term',
  'BehaviorType',
  'ScoreRule',
  'ExclusionRule',
  'SkillTemplate',
  'ScenarioCard',
  'RedLine',
  'FieldMap',
  'ApiSource',
  'SourceMap',
  // K 层三新要素（指引 §一：来源锚点/知识规则/知识行为）
  'KnowledgeSource',
  'KnowledgeRule',
  'KnowledgeBehavior',
] as const

export type DraftTargetKind = (typeof DRAFT_TARGET_KINDS)[number]

/* ═══════════════════════════════════════════════════════════════════════════
 * 三层本体——知识本体层（K 层，ontology-three-layer P1）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** K 层要素 kind（与 DraftTargetKind 同名的子集；知识域归属判据见设计文档）。
 * +三新要素（指引 §一 knowledge/{sources,rules,behaviors}）。 */
export const K_TARGET_KINDS = [
  'ObjectType',
  'RelationType',
  'Attribute',
  'Dictionary',
  'Term',
  'KnowledgeSource',
  'KnowledgeRule',
  'KnowledgeBehavior',
] as const
export type KTargetKind = (typeof K_TARGET_KINDS)[number]

/** K 来源锚点（指引 §一 knowledge/sources/）：数据表、接口、文档、提示词等来源凭证；
 * 实体/属性/关系/规则/行为经 sourceRef 指向已登记锚点。 */
export interface KnowledgeSource {
  /** SRC-<TAG>-<NAME>（与包 bindings SRC- 前缀共用语法，双轨并存至批 5 收口）。 */
  id: string
  name: string
  /** 来源形态：数据表 / 接口 / 文档 / 提示词。 */
  sourceKind: 'TABLE' | 'API' | 'DOCUMENT' | 'PROMPT'
  /** 表名、接口路径或文档定位（凭证指向，非连接配置）。 */
  location?: string
  note?: string
}

/** K 知识规则（指引 §一 knowledge/rules/ → O2 规则模型的领域判定）：只判断计算，不改变对象状态。 */
export interface KnowledgeRule {
  /** RULE-<TAG>-<NAME>。 */
  id: string
  name: string
  ruleType: 'SCORING' | 'EXCLUSION' | 'DERATE'
  inputParams: string[]
  /** 指向已登记 K 聚合根（批 5 迁移后为 KOBJ-*）。 */
  entityRefs: string[]
  /** 必填，命中已登记来源锚点。 */
  sourceRef: string
  description?: string
}

/** K 知识行为（指引 §一 knowledge/behaviors/ → O6 行为模型的领域语义）：
 * 描述业务系统动作的领域语义，不登记已发生的事实事件。 */
export interface KnowledgeBehavior {
  /** BEHAVIOR-<TAG>-<NAME>，动宾短语命名。 */
  id: string
  name: string
  ownerEntity: string
  objectEntity: string
  /** 必填，命中已登记来源锚点。 */
  sourceRef: string
  preconditions?: string[]
  postconditions?: string[]
  description?: string
}

/** K 版本治理状态（复用签发状态机：DRAFT → IN_REVIEW → ISSUED；ISSUED 后不可变）。 */
export type KnowledgeVersionStatus = 'DRAFT' | 'IN_REVIEW' | 'ISSUED'

/** 术语（TERM）：概念、别名/同义词、领域口语映射（K 层新增正式要素）。 */
export interface KnowledgeTerm {
  id: string
  name: string
  aliases?: string[]
  description?: string
  /** 领域/语境限定（可选，如口语场景标签）。 */
  domain?: string
}

export interface KnowledgeVersionSourceEntry {
  path: string
  sha256: string
}

export interface KnowledgeVersionTransitionEntry {
  from: KnowledgeVersionStatus
  to: KnowledgeVersionStatus
  at: string
  by?: string
  note?: string
}

/** K 版本清单（knowledge/versions/<kver>/manifest.yaml）。 */
export interface KnowledgeVersionManifest {
  kind: 'KnowledgeVersionManifest'
  kver: string
  seq: number
  namespace: string
  status: KnowledgeVersionStatus
  createdAt: string
  createdBy?: string
  /** 上一版本 kver（时间线父指针；首版 null）。 */
  parent: string | null
  /** 源文件快照的内容摘要（sha256；同内容跨版本一致，可作内容寻址引用）。 */
  contentDigest: string
  sources: KnowledgeVersionSourceEntry[]
  transitions: KnowledgeVersionTransitionEntry[]
  /** 产出本版本的人审草案 ID（审计回指）。 */
  appliedDrafts?: string[]
  issuedAt?: string
  issuedBy?: string
  note?: string
}

export interface KnowledgeTagEntry {
  tag: string
  registeredAt: string
  registeredBy?: string
  description?: string
}

/** 租户 K 索引（knowledge/index.yaml）：命名空间、TAG 注册表、活跃版本指针。 */
export interface KnowledgeIndex {
  kind: 'KnowledgeIndex'
  namespace: string
  activeVersion: string | null
  nextSeq: number
  tags: KnowledgeTagEntry[]
  updatedAt: string
}

/** K 版本快照（不可变源文件内容）。 */
export interface KnowledgeSnapshot {
  objects: O1ObjectType[]
  relations: O1RelationType[]
  terms: KnowledgeTerm[]
  dicts: O1Dictionary[]
  /** 指引 §一三新要素（批 1）：来源锚点 / 知识规则 / 知识行为。 */
  sources: KnowledgeSource[]
  rules: KnowledgeRule[]
  behaviors: KnowledgeBehavior[]
}

export interface KnowledgeVersionView {
  manifest: KnowledgeVersionManifest
  snapshot: KnowledgeSnapshot
}

/** K 版本快照固定源文件名（knowledge-ref 低层读取与 KStore 共用同一事实源）。 */
export const K_VERSION_FILES = {
  manifest: 'manifest.yaml',
  objects: 'objects.yaml',
  relations: 'relations.yaml',
  terms: 'terms.yaml',
  dicts: 'dicts.yaml',
  // 指引 §一三新要素（批 1）：新版本写全 7 源；旧版本（k-1 时代 4 源）按 manifest.sources 声明校验
  sources: 'sources.yaml',
  rules: 'rules.yaml',
  behaviors: 'behaviors.yaml',
} as const

/** K 版本源文件全集（KStore 与 knowledge-ref 共用，防双源漂移）。 */
export const K_SOURCE_FILES = [
  K_VERSION_FILES.objects,
  K_VERSION_FILES.relations,
  K_VERSION_FILES.terms,
  K_VERSION_FILES.dicts,
  K_VERSION_FILES.sources,
  K_VERSION_FILES.rules,
  K_VERSION_FILES.behaviors,
] as const

/** B 层 → K 层绑定（ontology-three-layer P2）：package.yaml 的 knowledgeRef。 */
export interface KnowledgeRef {
  /** 知识命名空间（可选；给出时须与 K 索引 namespace 一致）。 */
  namespace?: string
  /** K 版本引用：kver:<seq|digest> / k-<seq> / <seq> / 64 位内容摘要。 */
  version: string
}

/** 解析后的知识绑定（进派生 manifest / 校验回执；含快照摘要）。 */
export interface KnowledgeBindingInfo {
  /** package.yaml 原始引用文本。 */
  version: string
  /** 解析后的 K 版本号（k-<seq>）。 */
  kver: string
  namespace: string
  contentDigest: string
  /** K 版本签发态（解析面回执；不进派生 manifest——K 签发/送审不触碰已派生 B，避免误报 DERIVED_DRIFT）。 */
  status?: KnowledgeVersionStatus
}

export interface KnowledgeDualConflict {
  id: string
  kind: 'object' | 'relation' | 'dictionary'
  packageDigest: string
  knowledgeDigest: string
}

/** 双解析比对报告（先包内后 K；同 ID 两边都存在时比对内容，冲突上墙）。 */
export interface KnowledgeDualReport {
  local: { objects: string[]; relations: string[]; dictionaries: string[] }
  fromKnowledge: { objects: string[]; relations: string[]; dictionaries: string[] }
  identical: string[]
  conflicts: KnowledgeDualConflict[]
  /** 批 5：经元素级 knowledgeRef 链接配对的 K 元素（id 不同，链接即消费；不做全文摘要比对——
   * B 侧允许派生特征扩展，比对语义待后续按字段域细化）。 */
  linked?: string[]
}

/** K 绑定解析结果（P2 双解析兼容：失败时调用方回退包内解析，不中断旧路径）。 */
export type KnowledgeResolution =
  | {
      ok: true
      binding: KnowledgeBindingInfo
      snapshot: KnowledgeSnapshot
    }
  | {
      ok: false
      code: 'KNOWLEDGE_REF_INVALID' | 'KNOWLEDGE_REF_UNRESOLVED' | 'K_VERSION_DRIFT'
      reason: string
    }

/** K 草案入参（落 queue 前先过 validateDraftItem；layer 固定 O1）。 */
export interface KDraftItem {
  /** 知识域标签（TAG）：ID 自动分配与租户内命名空间归属；须已在 index 登记。 */
  tag: string
  layer?: 'O1'
  targetKind: KTargetKind
  op?: 'create' | 'update'
  targetId?: string
  name: string
  payload: Record<string, JsonValue>
  confidence: number
  rationale?: string
}

/** K 草案候选（knowledge/queue/candidates.json；复用 knowledge.ts 队列语义）。 */
export interface KDraftCandidate {
  id: string
  tag: string
  layer: 'O1'
  targetKind: KTargetKind
  op?: 'create' | 'update'
  targetId?: string
  name: string
  /** 原始 name（幂等键用，人审改名不破坏同源去重）。 */
  sourceName?: string
  payload: Record<string, JsonValue>
  confidence: number
  rationale?: string
  status: DraftStatus
  forcedReview: boolean
  conclusionLike: boolean
  provenance?: DraftProvenance
  appliedAs?: string
  /** 物化产出的 K 版本 kver。 */
  appliedIn?: string
  reviewedBy?: string
  reviewedAt?: string
  approvedBy?: string
  approvedAt?: string
  approvalDigest?: string
  createdAt: string
}

export interface DraftItem {
  layer: 'O1' | 'O2' | 'O3'
  targetKind: DraftTargetKind
  /** 'update' = 修改/接线既有元素（targetId 必填）；缺省 'create' = 新增元素（conversational-modeling P3）。 */
  op?: 'create' | 'update'
  /** op='update' 时的既有元素 ID（Attribute 为 'OBJ.attr' 形态）。 */
  targetId?: string
  name: string
  payload: Record<string, JsonValue>
  confidence: number
  /** 可缺省；出现即须为字符串（与 validateDraftItem 同口径）。 */
  rationale?: string
}

export interface DraftCandidate extends DraftItem {
  id: string
  packageId: string
  sourceId: string
  /** 解析时的原始 name，幂等键用它而非可编辑的 name（人审改名不破坏同源去重）。 */
  sourceName?: string
  status: DraftStatus
  /** confidence < 0.75 强制人审（§5.3）。 */
  forcedReview: boolean
  /** 结论性表述标记：只允许落红线，禁止进输出契约（§5.3.2）。 */
  conclusionLike: boolean
  /** 溯源（conversational-modeling I2）：对话轮次或知识源。 */
  provenance?: DraftProvenance
  /** 物化后写入的元素 ID（canvas 由元素回查 provenance）；属性类为 'OBJ.attr' 属性引用形态。 */
  appliedAs?: string
  /** 人审留痕：动作执行面（'workbench' 人工直操 / 'host-gate' 系统批准卡 / 'agent-tool' 会话代执行）与时间。 */
  reviewedBy?: string
  reviewedAt?: string
  /** approved→rejected 时保留原批准人/时间（单字段 reviewedBy 会被驳回覆盖，审计链不断）。 */
  approvedBy?: string
  approvedAt?: string
  /** 批准凭证摘要（可信人审 T2.1）：批准时的动作载荷指纹，绑定「批的就是这份内容」。 */
  approvalDigest?: string
  createdAt: string
}

/** 草案来源定位：对话轮次（turnId）或知识源（sourceId）；经验闭环增运行（runId）。 */
export interface DraftProvenance {
  turnId?: string
  sourceId?: string
  /** 经验闭环（experience-loop S4.4）：草案来自哪次运行——人审面回放锚点。 */
  runId?: string
}

export interface LlmParseRequest {
  sourceType: SourceType
  content: string
  packageName: string
}

export interface LlmParseResponse {
  items: DraftItem[]
}

/** LLM 端口：解析原料产出草案；实现可以是 DeepSeek API 或词面启发回落。 */
export interface LlmPort {
  parseSource(request: LlmParseRequest): Promise<LlmParseResponse>
  /**
   * 引擎归属（`parseWithFallback` 的 engine 口径）：真实 LLM 实现标 `deepseek`，
   * 词面启发（及宿主 LLM 缺席时的回落）为 `heuristic`。缺省即 `heuristic`——
   * core 不感知任何具体实现（harness dsh-llm 适配在 runtime，core 零 harness 依赖）。
   */
  readonly engine?: 'deepseek' | 'heuristic'
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 对话式建模：ModelDelta 与图谱（conversational-modeling P1/P3）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 图谱引用边：源/目标为元素 ID 或草案 ID。 */
export interface ModelEdge {
  from: string
  to: string
  /** 边语义：anchor | relation | ref | dict | skill-rule | scenario-step | applies。 */
  kind: string
  label?: string
}

/** 一轮对话产出的模型增量（草案不落包；人审通过才物化）。 */
export interface ModelDelta {
  turnId: string
  drafts: DraftCandidate[]
  edges: ModelEdge[]
  /** 被这轮移除/驳回的草案 ID。 */
  removed?: string[]
  rationale: string
}

export type GraphNodeKind =
  | 'object'
  | 'relation'
  | 'dictionary'
  | 'behavior'
  | 'scoreRule'
  | 'exclusionRule'
  | 'skillTemplate'
  | 'scenario'
  | 'fieldMap'
  | 'apiSource'
  | 'draft'

/** 图谱节点：物化元素或待审草案。 */
export interface GraphNode {
  /** 元素 ID（物化）或草案 ID（draft=true）。 */
  id: string
  kind: GraphNodeKind
  layer: 'O1' | 'O2' | 'O3'
  name: string
  /** 草案态（画布虚线）。 */
  draft: boolean
  provenance?: DraftProvenance
  /** 该节点最重的校验级别（画布标红）。 */
  issueLevel?: IssueLevel
  /** 低置信度强制人审标记。 */
  forcedReview?: boolean
  /** S4：被最近运行命中的规则。 */
  runHit?: boolean
}

/** 对话开局骨架（conversational-modeling P3/I6）：域码 + 全量 ID 清单 + 确认态。 */
export interface SkeletonRecord {
  packageId: string
  /** 全模型唯一域码（如 RD）。 */
  domainCode: string
  /** 确认后方可物化（skeleton 门）。 */
  confirmed: boolean
  /** 骨架内允许的全量 ID 清单（含 dict-*）。 */
  ids: string[]
  /** 能力域清单（可选，覆盖率对照用）。 */
  capabilities?: string[]
  /**
   * 业务问题定义（建模前置轻结构，issue #30 差量①）：先于原料的问题工件——
   * 目标/边界/期望结果/反例。「反例」是业务级「不算命中」的样例说明（建模前置语义），
   * 与经验层 ExperienceNote.counterexample（运行反例）不同层，互不覆盖。
   */
  problem?: {
    goal?: string
    boundary?: string
    expected?: string[]
    counterexamples?: string[]
  }
  updatedAt: string
}

/** 画布数据源（get_model_graph 返回；按收权投影由工具面执行）。 */
export interface ModelGraph {
  package: string
  version: string
  status: PackageStatus
  nodes: GraphNode[]
  edges: ModelEdge[]
  /** 校验 issues；where 为元素 ID 时可定位到节点，'package' 为包级（I3）。 */
  issues: ValidationIssue[]
  /** 最近一次人审/物化后的单调递增版本号（画布刷新信号）。 */
  revision: number
  /** 骨架状态（存在时下发，供画布显示门禁）。 */
  skeleton?: { confirmed: boolean; ids: string[]; problem?: SkeletonRecord['problem'] }
}

/** Wire 边界 JSON 值（Remote 签名用有约束 JSON，替代裸 unknown——typert 可投影）。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
