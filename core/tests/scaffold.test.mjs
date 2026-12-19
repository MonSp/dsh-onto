/** 插件脚手架验收（api-to-plugin T6）：生成 ≠ 签发、占位替换、契约冻结、包零改动。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { derivePackage, generatePlugin, loadPackage, readPackageMeta } from '../dist/index.js'
import { mkWorkspace, rmWorkspace, REPO_ROOT } from './helpers.mjs'

const SCN = 'SCN-WST-HAZARD-MIX'

/**
 * 真跑生成物 e2e（dataset/connector 两臂都要过）：把 @dsh-onto/core 以 junction 挂进
 * 生成物 node_modules 后执行 tests/run-e2e.test.mjs——分支不只锚字符串在位。
 */
function runGeneratedE2E(outDir) {
  const nm = join(outDir, 'node_modules', '@dsh-onto')
  mkdirSync(nm, { recursive: true })
  const coreLink = join(nm, 'core')
  if (!existsSync(coreLink)) symlinkSync(join(REPO_ROOT, 'core'), coreLink, 'junction')
  try {
    execFileSync(process.execPath, ['--test', join(outDir, 'tests', 'run-e2e.test.mjs')], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  } catch (e) {
    assert.fail(`生成物 e2e 失败:\n${e.stdout ?? ''}\n${e.stderr ?? ''}`)
  }
}

/**
 * 生成的 .ps1 落盘须带 UTF-8 BOM（scaffold.ts 写盘加 \uFEFF；PS 5.1 无 BOM 的 UTF-8 按 ANSI 读，
 * 中文注释/字符串会咬掉引号致解析失败）。断言字节头 EF BB BF——用 Buffer 读，utf8 读会吞 BOM。
 */
function assertPs1Bom(outDir, files) {
  const ps1s = files.filter((f) => f.endsWith('.ps1'))
  assert.ok(ps1s.length > 0, '模板树应含 .ps1 脚本')
  for (const rel of ps1s) {
    const buf = readFileSync(join(outDir, ...rel.split('/')))
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 落盘应带 UTF-8 BOM（EF BB BF）`)
  }
}

/**
 * 生成插件 tsc --noEmit（构建闸）：不 install——把仓库/harness 侧类型依赖 junction 进生成物
 * node_modules，用 core 的 typescript 过生成源（模板 app.ts/locale.ts + bindings.ts）。
 * 类型源缺失（未 pnpm install 的检出）时跳过并告警，不硬撑。
 */
function runGeneratedTsc(outDir) {
  const nm = join(outDir, 'node_modules')
  const harness = join(REPO_ROOT, '..', 'deepseek-harness')
  const link = (name, candidates) => {
    const target = candidates.find((p) => existsSync(p))
    if (target === undefined) return `缺类型源 ${name}（试过: ${candidates.join(' / ')}）`
    const dst = join(nm, ...name.split('/'))
    if (!existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true })
      symlinkSync(target, dst, 'junction')
    }
    return null
  }
  const missing = [
    link('@dsh-onto/core', [join(REPO_ROOT, 'core')]),
    link('@dsh-onto/runtime', [join(REPO_ROOT, 'runtime')]),
    link('@deepseek-ai/cordis', [join(harness, 'vendor', 'cordis')]),
    link('@types/node', [join(REPO_ROOT, 'core', 'node_modules', '@types', 'node'), join(harness, 'node_modules', '@types', 'node')]),
    link('@types/react', [join(REPO_ROOT, 'workbench', 'node_modules', '@types', 'react'), join(harness, 'node_modules', '@types', 'react')]),
    link('zod', [join(REPO_ROOT, 'backend', 'node_modules', 'zod'), join(harness, 'node_modules', 'zod')]),
  ].filter((m) => m !== null)
  const tscBin = join(REPO_ROOT, 'core', 'node_modules', 'typescript', 'bin', 'tsc')
  if (missing.length > 0 || !existsSync(tscBin)) {
    const why = [...missing, ...(existsSync(tscBin) ? [] : ['缺 typescript（core 未 install）'])]
    console.warn(`[scaffold] 跳过生成插件 tsc 构建断言：${why.join('；')}`)
    return
  }
  try {
    execFileSync(process.execPath, [tscBin, '--noEmit', '-p', join(outDir, 'tsconfig.json')], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  } catch (e) {
    assert.fail(`生成插件 tsc 构建失败:\n${e.stdout ?? ''}\n${e.stderr ?? ''}`)
  }
}

function mapsYaml() {
  return `kind: O1SourceMaps
maps:
  - id: SM-WST-BIN
    collection: bins
    objectType: OBJ-WST-BIN
    idTemplate: <binId>
  - id: SM-WST-ALERT
    kind: candidate
    collection: alerts
    idField: alertId
    objectRefField: binId
    objectType: OBJ-WST-BIN
    features:
      fillRatio: features.fillRatio
    tagsField: tags
`
}

function shapeYaml() {
  return `kind: O1ApiSources
sources:
  - id: SRC-WST-CORE
    name: wst
    sourceType: SCHEMA_API
    endpoint: "api://wst-snapshot"
    shape:
      mode: snapshot
      path: /api/v1/bin-snapshot
      collectionPaths:
        bins: bins
        alerts: alerts
      pagination:
        mode: none
`
}

function setupIssuedWst(mutate) {
  const ws = mkWorkspace()
  const dir = ws.versionDir('wst-ops', '1.0.0')
  cpSync(join(REPO_ROOT, 'packages', 'wst', '1.0.0'), dir, { recursive: true })
  writeFileSync(join(dir, 'bindings', 'api-sources.yaml'), shapeYaml(), 'utf8')
  writeFileSync(join(dir, 'bindings', 'source-maps.yaml'), mapsYaml(), 'utf8')
  mkdirSync(join(dir, 'fixtures'), { recursive: true })
  cpSync(
    join(REPO_ROOT, 'mock-services', 'wst-api', 'data', 'snapshot.json'),
    join(dir, 'fixtures', `replay-${SCN}.json`),
  )
  // 测试夹具直接置签发态（状态机的人审语义在 transition 端点断言，此处模拟人工步骤完成）；
  // 清 issueRecord 锚（manifestDigest 与重派生不符会触发 manifest anchor mismatch）
  const metaPath = join(dir, 'package.yaml')
  let text = readFileSync(metaPath, 'utf8')
  text = text.replace(/^status:.*$/m, 'status: ISSUED')
  text = text.replace(/^issueRecord:\s*\n(?:[ \t]+.*\n?)*/m, 'issueRecord: []\n')
  if (/^issueRecord:\s*\[\s*\]/m.test(text)) {
    text = text.replace(
      /^issueRecord:\s*\[\s*\]/m,
      "issueRecord:\n  - version: 1.0.0\n    issuedAt: '2026-11-22T00:00:00Z'\n    issuedBy: 测试主持人（人工）",
    )
  }
  text = text.split('\n').filter((l) => !l.includes('manifestDigest')).join('\n')
  writeFileSync(metaPath, text, 'utf8')
  if (mutate !== undefined) mutate(dir)
  derivePackage(dir)
  return { ws, dir, root: ws.root }
}

test('plugin generate：文件齐全、占位清零、契约冻结、包零改动', () => {
  const { dir, root } = setupIssuedWst()
  const outDir = join(root, 'gen-app')
  try {
    const before = readFileSync(join(dir, 'package.yaml'), 'utf8')
    const result = generatePlugin({
      versionDir: dir,
      scenarioId: SCN,
      sourceId: 'SRC-WST-CORE',
      outDir,
    })
    assert.equal(result.warnings.length, 0, JSON.stringify(result.warnings))
    for (const rel of [
      'package.json',
      'tsconfig.json',
      'pnpm-workspace.yaml',
      'cordis.patch.yml',
      'icon.svg',
      '.env.example',
      'src/index.ts',
      'src/client.ts',
      'src/client/app.ts',
      'src/client/report.ts',
      'src/client/locale.ts',
      'src/bindings.ts',
      'src/uimap.ts',
      'plugin.config.json',
      'tests/run-e2e.test.mjs',
      'tests/fixtures/replay.json',
      'scripts/setup-profile.ps1',
      'scripts/dump-config.ps1',
      'scripts/seed-release.mjs',
      'scripts/deploy.ps1',
    ]) {
      assert.ok(existsSync(join(outDir, rel)), `缺文件: ${rel}`)
    }
    // 占位清零（抽查关键文件）
    for (const rel of ['package.json', 'src/index.ts', 'src/client.ts', 'src/client/app.ts', 'scripts/setup-profile.ps1']) {
      const text = readFileSync(join(outDir, rel), 'utf8')
      assert.ok(!/__[A-Z][A-Z0-9_]*__/.test(text), `${rel} 残留占位`)
    }
    // .ps1 落盘带 UTF-8 BOM（PS 5.1 兼容；写盘机制见 scaffold.ts `\uFEFF` 前缀）
    assertPs1Bom(outDir, result.files)
    // chat-run-report：对话报表面（toolview keyed show_run_report + getRunReport 描述符 + 共享校验）
    const clientTs = readFileSync(join(outDir, 'src', 'client.ts'), 'utf8')
    assert.ok(clientTs.includes('getRunReport'))
    // 答前可答性预检：客户端描述符须登记（否则运行期 api.checkAnswerable is not a function）
    assert.ok(clientTs.includes("desc('ontoRuntime', 'checkAnswerable'"), '生成 client.ts 须登记 checkAnswerable 描述符')
    const appTs = readFileSync(join(outDir, 'src', 'client', 'app.ts'), 'utf8')
    assert.ok(appTs.includes('tool.call.toolview'))
    assert.ok(appTs.includes('show_run_report'))
    assert.ok(appTs.includes('getRunReport'))
    assert.ok(appTs.includes('listReportPages'))
    assert.ok(appTs.includes('api.checkAnswerable'), '生成 app.ts 须含 checkAnswerable 调用')
    const reportTs = readFileSync(join(outDir, 'src', 'client', 'report.ts'), 'utf8')
    assert.ok(reportTs.includes('@dsh-onto/core/surface'))
    assert.ok(reportTs.includes('@dsh-onto/core/report'))
    for (const comp of ['KeyValue', 'Badge', 'Callout', 'Progress', 'Timeline', 'TabsBox']) {
      assert.ok(reportTs.includes(comp), `report.ts 须渲染 ${comp}`)
    }
    assert.ok(reportTs.includes('ChartBox'), 'report.ts 须渲染 ChartBox')
    assert.ok(reportTs.includes("case 'Chart'"))
    for (const extra of ['evalWhen', 'renderCell', 'renderSpark', 'palette']) {
      assert.ok(reportTs.includes(extra), `report.ts 须渲染 ${extra}`)
    }
    for (const extra of ['projectChartGroups', 'projectChartStacks', 'projectChartSeries', 'collectUiDefaults', 'filterBy', 'case \'Input\'', 'case \'Select\'']) {
      assert.ok(reportTs.includes(extra), `report.ts 须渲染 ${extra}`)
    }
    for (const extra of ['ComparePanel', 'createDiffToolView', 'copyTableText']) {
      assert.ok(reportTs.includes(extra), `report.ts 须渲染 ${extra}`)
    }
    assert.ok(appTs.includes('show_run_diff'), 'app.ts 须注册 show_run_diff toolview')
    // 同 run 对比互斥 + 换 pair/换页清旧卡（防残留）；表格筛选可空判空（堵 Number(null)=0）
    assert.ok(appTs.includes('compareRunId === runId'), 'app.ts 须含同 run 对比互斥')
    assert.ok(reportTs.includes('filterNum'), 'report.ts 须含筛选数值化判空')
    // 契约冻结
    const bindings = readFileSync(join(outDir, 'src', 'bindings.ts'), 'utf8')
    assert.ok(bindings.includes('SRC-WST-CORE'))
    assert.ok(bindings.includes('OBJ-WST-BIN'))
    // OMF §8 吸收：UI 生成契约随包冻结（控件映射/布局默认/审批双按钮），页面仍由签发包派生
    const uimapTs = readFileSync(join(outDir, 'src', 'uimap.ts'), 'utf8')
    assert.ok(uimapTs.includes('export const UI_MAP'))
    const uiMap = JSON.parse(uimapTs.slice(uimapTs.indexOf('{', uimapTs.indexOf('UI_MAP'))))
    assert.equal(uiMap.scenarioId, SCN)
    assert.equal(uiMap.layouts.SINGLE_FORM.controlsPerRow, 2)
    assert.equal(uiMap.layouts.QUERY_LIST.controlsPerRow, 3)
    assert.ok(Object.keys(uiMap.objects).includes('OBJ-WST-BIN'))
    for (const spec of Object.values(uiMap.behaviors)) {
      for (const f of spec.fields) {
        assert.ok(['TEXTBOX', 'TEXTAREA', 'NUMBER', 'CHECKBOX', 'DATEPICKER', 'COMBO', 'POPUP_SELECT'].includes(f.control), `${spec.id}.${f.name} 控件非法: ${f.control}`)
      }
    }
    const config = JSON.parse(readFileSync(join(outDir, 'plugin.config.json'), 'utf8'))
    assert.equal(config.scenarioId, SCN)
    assert.equal(config.shape.mode, 'snapshot')
    assert.equal(config.maps.length, 2)
    // 无真实凭据：.env.example 只有占位/示例回环地址
    const env = readFileSync(join(outDir, '.env.example'), 'utf8')
    assert.ok(!/token\s*=\s*\S+/i.test(env.replace(/^#.*$/gm, '')))
    // Windows 路径进 JS 模板须为正斜杠（`\1` 等会被当八进制转义）；且语法可解析
    const seed = readFileSync(join(outDir, 'scripts', 'seed-release.mjs'), 'utf8')
    const srcLine = seed.split('\n').find((l) => l.includes('const SRC_PKG_DIR'))
    assert.ok(srcLine !== undefined && !srcLine.includes('\\'), `SRC_PKG_DIR 应为正斜杠路径: ${String(srcLine)}`)
    execFileSync(process.execPath, ['--check', join(outDir, 'scripts', 'seed-release.mjs')])
    // 生成插件 tsc 构建闸（type-check 生成源）+ e2e 真跑（connector 臂）：夹具→映射→场景→候选/规则/证据/人审断言
    runGeneratedTsc(outDir)
    runGeneratedE2E(outDir)
    // P1 批三：ui-kit 源同步进生成物（tokens 与 workbench 权威副本逐字同源；ui/index 与改写后 ui.ts 同源）
    const wbTokens = readFileSync(join(REPO_ROOT, 'workbench', 'src', 'ui-kit', 'tokens.ts'), 'utf8')
    assert.equal(readFileSync(join(outDir, 'src', 'client', 'ui', 'tokens.ts'), 'utf8'), wbTokens, '生成物 ui/tokens.ts 须与 workbench ui-kit/tokens.ts 同源')
    const wbUi = readFileSync(join(REPO_ROOT, 'workbench', 'src', 'client', 'ui.ts'), 'utf8')
    assert.equal(
      readFileSync(join(outDir, 'src', 'client', 'ui', 'index.ts'), 'utf8'),
      wbUi.split("from './react'").join("from '../react'").split("from './types'").join("from '../types'"),
      '生成物 ui/index.ts 须与 workbench ui.ts 同源（仅相对导入改写）',
    )
    // 包零改动
    assert.equal(readFileSync(join(dir, 'package.yaml'), 'utf8'), before)
  } finally {
    rmWorkspace(root)
  }
})

/** OMF ①⑥ 夹具：BHV-WST-MIX 带 actionContract（载荷字段四类控件 + 审批双按钮），BHV-WST-DUMP 保持无契约。 */
function behaviorsWithActionYaml() {
  return `kind: O2BehaviorTypes
behaviors:
  - id: BHV-WST-MIX
    name: 混投事件
    anchor: OBJ-WST-BIN
    relations: []
    states:
      - 待核实
      - 已记录
    trigger: 桶内混投记录（mixEvents 子记录）
    actionContract:
      fields:
        - name: amount
          type: float
          required: true
        - name: urgent
          type: bool
          required: false
        - name: dueDate
          type: date
          required: false
        - name: binRef
          type: ref
          required: false
          refTypes:
            - OBJ-WST-BIN
        - name: note
          type: string
          required: false
          widget: textarea
      requiredRoles:
        - analyst
      connector:
        capability: wst.write
        contractVersion: "1"
      scenarioBinding:
        scenarioId: ${SCN}
        decisionKind: both
  - id: BHV-WST-DUMP
    name: 清运事件
    anchor: OBJ-WST-BIN
    relations:
      - REL-WST-COVERS
    states:
      - 已清运
    trigger: 清运倾倒记录（dumps 行）
`
}

test('plugin generate：actionContract 派生控件表单与审批双按钮冻结（OMF ①⑥ 生成物级验收）', () => {
  const { dir, root } = setupIssuedWst((d) => {
    writeFileSync(join(d, 'o2-behavior-rules', 'behavior-types.yaml'), behaviorsWithActionYaml(), 'utf8')
  })
  const outDir = join(root, 'gen-app-action')
  try {
    const result = generatePlugin({
      versionDir: dir,
      scenarioId: SCN,
      sourceId: 'SRC-WST-CORE',
      outDir,
    })
    assert.equal(result.warnings.length, 0, JSON.stringify(result.warnings))
    const uimapTs = readFileSync(join(outDir, 'src', 'uimap.ts'), 'utf8')
    const uiMap = JSON.parse(uimapTs.slice(uimapTs.indexOf('{', uimapTs.indexOf('UI_MAP'))))
    const mix = uiMap.behaviors['BHV-WST-MIX']
    assert.deepEqual(
      mix.fields.map((f) => `${f.name}:${f.control}`),
      ['amount:NUMBER', 'urgent:CHECKBOX', 'dueDate:DATEPICKER', 'binRef:POPUP_SELECT', 'note:TEXTAREA'],
    )
    assert.deepEqual(mix.fields.map((f) => f.required), [true, false, false, false, false])
    // ⑥ 审批双按钮 + 路径覆盖随包冻结（decisionKind: both）
    assert.deepEqual(mix.approval.buttons.map((b) => b.id), ['DRAFT', 'SUBMIT'])
    assert.deepEqual(mix.approval.outcomes, ['APPROVE', 'REJECT', 'RETURN'])
    // 无 actionContract = 空表走自由 JSON、无审批面（不臆造按钮）
    assert.deepEqual(uiMap.behaviors['BHV-WST-DUMP'].fields, [])
    assert.equal(uiMap.behaviors['BHV-WST-DUMP'].approval, undefined)
    // 生成页接线在位：派生表单/双按钮/草稿键随模板落进生成物（渲染分支的编译与形态锚）
    // ② 控件渲染补全锚：POPUP_SELECT/TEXTAREA 分支 + 属性控件面（UiMapAttr/dicts 消费）
    const appTs = readFileSync(join(outDir, 'src', 'client', 'app.ts'), 'utf8')
    for (const anchor of [
      "'uimap-form'", "'save-draft'", 'action-draft', 'localStorage.removeItem',
      "case 'POPUP_SELECT'", "case 'TEXTAREA'", "'uimap-attrs'", 'attrValueControl',
    ]) {
      assert.ok(appTs.includes(anchor), `生成 app.ts 缺接线锚: ${anchor}`)
    }
    runGeneratedTsc(outDir)
    runGeneratedE2E(outDir)
  } finally {
    rmWorkspace(root)
  }
})

test('plugin generate：DRAFT 包拒绝（生成 ≠ 签发）', () => {
  const ws = mkWorkspace()
  try {
    const dir = ws.versionDir('wst-ops', '1.0.0')
    cpSync(join(REPO_ROOT, 'packages', 'wst', '1.0.0'), dir, { recursive: true })
    // 示例包可能是 ISSUED（验收产物）；本用例显式回置 DRAFT
    const metaPath = join(dir, 'package.yaml')
    writeFileSync(metaPath, readFileSync(metaPath, 'utf8').replace(/^status:.*$/m, 'status: DRAFT'), 'utf8')
    writeFileSync(join(dir, 'bindings', 'api-sources.yaml'), shapeYaml(), 'utf8')
    writeFileSync(join(dir, 'bindings', 'source-maps.yaml'), mapsYaml(), 'utf8')
    derivePackage(dir)
    assert.throws(
      () =>
        generatePlugin({
          versionDir: dir,
          scenarioId: SCN,
          sourceId: 'SRC-WST-CORE',
          outDir: join(ws.root, 'gen'),
        }),
      /签发/,
    )
    assert.ok(readPackageMeta(dir).status === 'DRAFT')
  } finally {
    rmWorkspace(ws.root)
  }
})

test('plugin generate：缺回放夹具 → 警告不阻断', () => {
  const { dir, root } = setupIssuedWst()
  try {
    rmSync(join(dir, 'fixtures'), { recursive: true, force: true })
    derivePackage(dir)
    const r2 = generatePlugin({
      versionDir: dir,
      scenarioId: SCN,
      sourceId: 'SRC-WST-CORE',
      outDir: join(root, 'gen-app2'),
    })
    assert.ok(r2.warnings.some((w) => w.includes('回放夹具')))
  } finally {
    rmWorkspace(root)
  }
})

test('plugin generate dataset 模式：纯内容包出业务页（无 bindings），--fixture 复制数据集夹具，包零改动', () => {
  const ws = mkWorkspace()
  const versionDir = join(REPO_ROOT, 'packages', 'ebike-charging', '1.0.0')
  const outDir = join(ws.root, 'ebike-app')
  try {
    const before = readFileSync(join(versionDir, 'package.yaml'), 'utf8')
    const result = generatePlugin({
      versionDir,
      scenarioId: 'SCN-EBC-CHARGE-RISK',
      outDir,
      fixturePath: join(REPO_ROOT, 'examples', 'ebc-run.json'),
    })
    assert.equal(result.warnings.length, 0, JSON.stringify(result.warnings))
    const config = JSON.parse(readFileSync(join(outDir, 'plugin.config.json'), 'utf8'))
    assert.equal(config.dataMode, 'dataset')
    assert.equal(config.sourceId, null)
    assert.equal(config.shape, null)
    const bindings = readFileSync(join(outDir, 'src', 'bindings.ts'), 'utf8')
    assert.ok(bindings.includes("mode: 'dataset'"), 'bindings 须标注 dataset 模式')
    // .env.example 数据范围白名单带值出厂（dataset 模式退到包 O1 对象类型）：
    // 空串=空白名单=拒一切，照抄部署即全量拒绝——开箱即拒陷阱不得复现
    const envScope = readFileSync(join(outDir, '.env.example'), 'utf8')
      .split('\n').find((l) => l.trim().startsWith('DSH_BIZ_SCOPE_TYPES='))
    assert.ok(envScope !== undefined && /^DSH_BIZ_SCOPE_TYPES=OBJ-/.test(envScope.trim()), `scope 白名单须带对象类型出厂: ${envScope}`)
    // 运行夹具 = 数据集本体（对象/关系/行为/候选）
    const fixture = JSON.parse(readFileSync(join(outDir, 'tests', 'fixtures', 'replay.json'), 'utf8'))
    assert.ok(Array.isArray(fixture.objects) && fixture.objects.length > 0, '夹具须含对象')
    assert.ok(Array.isArray(fixture.candidates) && fixture.candidates.length > 0, '夹具须含候选')
    // 页面通道分支在位（dataset 输入）；连接器登记分支在位
    const appTs = readFileSync(join(outDir, 'src', 'client', 'app.ts'), 'utf8')
    assert.ok(appTs.includes("DATA_MODE === 'dataset'"), 'app.ts 须含 dataset 通道')
    assert.ok(appTs.includes('datasetText'), 'app.ts 须含数据集输入')
    const indexTs = readFileSync(join(outDir, 'src', 'index.ts'), 'utf8')
    assert.ok(indexTs.includes("BINDINGS.mode === 'dataset'"), 'index.ts 须按模式跳过连接器登记')
    // 占位清零
    for (const rel of ['package.json', 'src/index.ts', 'src/client/app.ts', 'src/client/locale.ts', 'scripts/deploy.ps1']) {
      const text = readFileSync(join(outDir, rel), 'utf8')
      assert.ok(!/__[A-Z][A-Z0-9_]*__/.test(text), `${rel} 残留占位`)
    }
    // .ps1 落盘带 UTF-8 BOM（与 connector 臂同机制）
    assertPs1Bom(outDir, result.files)
    // e2e 模式分支在位
    const e2e = readFileSync(join(outDir, 'tests', 'run-e2e.test.mjs'), 'utf8')
    assert.ok(e2e.includes("config.dataMode === 'dataset'"), 'e2e 须按模式取夹具')
    // 生成插件 tsc 构建闸 + e2e 真跑（dataset 臂）：内联数据通道 → 场景 → 候选/规则/证据/人审断言
    runGeneratedTsc(outDir)
    runGeneratedE2E(outDir)
    // 包零改动（ISSUED 只读）
    assert.equal(readFileSync(join(versionDir, 'package.yaml'), 'utf8'), before)
  } finally {
    rmWorkspace(ws.root)
  }
})

test('plugin generate dataset 模式：--fixture 指向不存在的文件 → 拒绝', () => {
  const ws = mkWorkspace()
  try {
    assert.throws(
      () =>
        generatePlugin({
          versionDir: join(REPO_ROOT, 'packages', 'ebike-charging', '1.0.0'),
          scenarioId: 'SCN-EBC-CHARGE-RISK',
          outDir: join(ws.root, 'gen-x'),
          fixturePath: join(ws.root, 'no-such-fixture.json'),
        }),
      /fixture/i,
    )
  } finally {
    rmWorkspace(ws.root)
  }
})

test('plugin generate dataset 模式：--fixture 指向目录 → 拒绝（不 cpSync 整树）', () => {
  const ws = mkWorkspace()
  try {
    assert.throws(
      () =>
        generatePlugin({
          versionDir: join(REPO_ROOT, 'packages', 'ebike-charging', '1.0.0'),
          scenarioId: 'SCN-EBC-CHARGE-RISK',
          outDir: join(ws.root, 'gen-y'),
          fixturePath: join(REPO_ROOT, 'examples'),
        }),
      /须是文件/,
    )
  } finally {
    rmWorkspace(ws.root)
  }
})

/** ui-kit 的 react 具名导入集（`import { … } from '<spec>'`）。 */
function reactImportNames(file, spec) {
  const src = readFileSync(file, 'utf8')
  const esc = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = src.match(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'${esc}'`))
  assert.ok(m !== null, `${file} 缺 '${spec}' 具名导入`)
  return m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter((s) => s !== '')
}

/** TS 源文件的顶层导出名（export let/const/function/class … 及 export { a, b as c }）。 */
function tsExportNames(file) {
  const src = readFileSync(file, 'utf8')
  const names = new Set()
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:let|const|function|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1])
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name) names.add(name)
    }
  }
  return names
}

test('ui-kit react 导入 ⊆ 各 react.ts 导出（workbench/模板/apps 形状锁）', () => {
  const kitUi = join(REPO_ROOT, 'workbench', 'src', 'client', 'ui.ts')
  const kitImports = reactImportNames(kitUi, './react')
  assert.ok(kitImports.length > 0, 'ui.ts 应有 react 具名导入')
  const reactFiles = [
    join(REPO_ROOT, 'workbench', 'src', 'client', 'react.ts'),
    join(REPO_ROOT, 'core', 'templates', 'plugin', 'src', 'client', 'react.ts'),
    ...['ebc', 'ucr', 'wst'].map((app) => join(REPO_ROOT, 'apps', app, 'src', 'client', 'react.ts')),
  ]
  for (const reactFile of reactFiles) {
    const exports = tsExportNames(reactFile)
    for (const name of kitImports) {
      assert.ok(exports.has(name), `${reactFile} 缺导出 ${name}（kit ui.ts 已导入；kit 新增 react binding 时该 react.ts 须同步补齐）`)
    }
  }
  // apps 镜像 ui/index.ts 的 react 导入须与权威副本同集，且 ⊆ 对应 app react.ts 导出
  for (const app of ['ebc', 'ucr', 'wst']) {
    const mirror = join(REPO_ROOT, 'apps', app, 'src', 'client', 'ui', 'index.ts')
    const imports = reactImportNames(mirror, '../react')
    assert.deepEqual([...imports].sort(), [...kitImports].sort(), `apps/${app} ui/index.ts 的 react 导入应与 ui.ts 同集`)
    const exports = tsExportNames(join(REPO_ROOT, 'apps', app, 'src', 'client', 'react.ts'))
    for (const name of imports) {
      assert.ok(exports.has(name), `apps/${app}/src/client/react.ts 缺导出 ${name}`)
    }
  }
  // 镜像同源：apps/{ebc,ucr,wst}/src/client/ui/tokens.ts（零导入者，但随 sync 链拷贝须保留）与权威副本逐字一致
  const wbTokens = readFileSync(join(REPO_ROOT, 'workbench', 'src', 'ui-kit', 'tokens.ts'), 'utf8')
  for (const app of ['ebc', 'ucr', 'wst']) {
    const mirrorTokens = join(REPO_ROOT, 'apps', app, 'src', 'client', 'ui', 'tokens.ts')
    assert.equal(readFileSync(mirrorTokens, 'utf8'), wbTokens, `apps/${app} ui/tokens.ts 应与 workbench ui-kit/tokens.ts 同源`)
  }
})

/**
 * 源级对账（漂移防线）：client/app.ts 的 api.<method>( 调用集 ⊆ client.ts 的
 * desc('ontoRuntime', '<method>' 登记集——漏登记即运行期 api.X is not a function。
 * 覆盖模板 + 全部五个 app（aml/tax 为手写插件，同样遵守该不变量）。
 */
test('client API 调用 ⊆ allDescriptors 登记（模板 + 全部 apps）', () => {
  const sources = [
    ['模板', join(REPO_ROOT, 'core', 'templates', 'plugin')],
    ...['ebc', 'ucr', 'wst', 'aml', 'tax'].map((app) => [`apps/${app}`, join(REPO_ROOT, 'apps', app)]),
  ]
  // 抽取器样例（3 条）：可选链 `api?.x(` 能抽到；`api.x(`/`api().x(`/`api!.x(` 仍能；`myapi.x(` 不命中
  const extractCalls = (src) =>
    new Set([...src.matchAll(/\bapi(?:\s*\(\s*\))?\s*(?:\?\.|!?\.)([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))
  assert.deepEqual([...extractCalls('api?.a(1)')], ['a'], 'api?.x( 应能抽到')
  assert.deepEqual(
    [...extractCalls('api?.x(1); api()?.y(2); api().z(3); api!.w(4); api.k(5); myapi.nope(6)')].sort(),
    ['k', 'w', 'x', 'y', 'z'],
  )
  assert.equal(extractCalls('myapi.nope(1)').size, 0, 'myapi.x( 不应命中')
  for (const [name, dir] of sources) {
    const appTs = readFileSync(join(dir, 'src', 'client', 'app.ts'), 'utf8')
    const clientTs = readFileSync(join(dir, 'src', 'client.ts'), 'utf8')
    const calls = extractCalls(appTs)
    const descs = new Set([...clientTs.matchAll(/desc\('ontoRuntime',\s*'([^']+)'/g)].map((m) => m[1]))
    assert.ok(calls.size > 0, `${name} client/app.ts 应含 api.* 调用`)
    const missing = [...calls].filter((m) => !descs.has(m))
    assert.deepEqual(
      missing,
      [],
      `${name}：以下 api 调用缺 allDescriptors 登记（运行期 api.X is not a function）：${missing.join(', ')}`,
    )
  }
})
