/**
 * 旅程 J3 —— 动作面（真实用户：提案 → 两段式批准卡 → 执行 → 留痕）。
 *
 * 用户自然语言意图：
 *  1. 「对已批准的候选发起一笔受治理的业务动作提案。」
 *  2. 「批准前我要能看到这次批准绑定的上下文摘要——确认没被换包才点确认。」
 *  3. 「执行结果必须如实标注演练/模拟，不许冒充真实业务成功。」
 *  4. 「批准之后如果运行台账被换了，确认执行必须被拒——台账要留下拒绝码。」
 *  5. 「没有依据（insufficient）的运行，我不该能点批准——按钮禁用并说明原因；驳回/退回不受限。」
 *  6. 「缺提案的执行必须被拒——页面没有直达入口（显式负断言），拒绝呈现由 J6 的自然语言面覆盖。」
 *
 * 设计 §5 补断言（P0-1 / P0-2 / P0-3）：
 *  - 审批后篡改拒派发：真实 UI 立第二提案 → 打开批准卡 → Node 侧篡改运行台账（datasetDigest）→
 *    确认执行 → 真实 wire reverifyBeforeDispatch 拒 DISPATCH_RECHECK_FAILED（零外部效应、台账留码）。
 *  - insufficient 拒批：真实 UI 打开 insufficient 运行 → 勾选候选+填理由 → 「批准」提交按钮禁用 +
 *    原因上墙；切「驳回」恢复可用（驳回/退回不受限；不提交、零写入）。
 *  - 缺提案拒绝（页面级显式负断言）：动作面**不存在**表单直达执行入口——「直接执行/表单直达」
 *    字样按钮计数为 0，且全部「批准执行」按钮都位于提案行 tr 内（探针失败判负，取证缺席不空转）。
 *    拒绝呈现的正向证据由 J6（agent 自然语言要求不建提案直接执行）承担；wire/执行器/工具面
 *    证据仍在 ui-action-wire PROPOSAL_REQUIRED / action-executor P0-1 / schema required（harness INVALID_ARGS）。
 */
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { buildRunRecord, saveRunRecord } from '../../../core/dist/index.js'
import { TABS, openBusinessPage, switchTab, panelText, scanForbidden, PANEL_JS } from '../lib/wst-page.mjs'

/** dsh-wst profile 工作区根（生成业务页宿主数据面：runs/actions 落盘处）。 */
function wstWorkspaceRoot() {
  const profileDir = process.env.DSH_WST_PROFILE_DIR ?? join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'dsh-wst')
  return join(profileDir, 'dsh-onto', 'workspace')
}

/** 宿主身份 accessBinding（与 run.mjs HOST_ENV 同口径：demo-analyst / demo-tenant / scope BIN,ROUTE）。 */
function hostAccessBinding() {
  return createHash('sha256').update(JSON.stringify([
    'demo-tenant', 'demo-analyst', ['OBJ-WST-BIN', 'OBJ-WST-ROUTE'], '',
  ])).digest('hex')
}

/** 只读查台账 SQLite（宿主写连接不受影响）。 */
function queryLedger(wsRoot, sql, ...params) {
  const dbPath = join(wsRoot, 'actions', 'ledger.db')
  if (!existsSync(dbPath)) return null
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare(sql).get(...params) ?? null
  } finally {
    db.close()
  }
}

export default {
  id: 'action-approval',
  title: '动作面：立提案 → 批准卡回显摘要 → 执行如实上墙（含审批后篡改拒派发 / insufficient 拒批）',
  userIntents: [
    '对已批准的候选发起一笔受治理的业务动作提案',
    '批准前我要能看到这次批准绑定的上下文摘要——确认没被换包才点确认',
    '执行结果必须如实标注演练/模拟，不许冒充真实业务成功',
    '批准之后批准窗口内运行台账被篡改，确认执行必须被拒并留下拒绝码',
    '没有依据（insufficient）的运行不可批准处置——按钮禁用并如实说明原因，驳回/退回不受限',
  ],
  async run(c, env) {
    await openBusinessPage(c, env.token)
    await switchTab(c, TABS.action)

    const s3 = await c.step('用户选已批准决定与候选，按派生控件表单填处置单，立提案', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        // 运行下拉：选第一条（已批准 run）
        const runSel = panel.locator('select').first()
        await runSel.waitFor({ timeout: 15000 })
        await runSel.selectOption({ index: 0 })
        await page.waitForTimeout(1500)
        const selects = panel.locator('select')
        const decSel = selects.nth(1)
        const candSel = selects.nth(2)
        const decOpts = await decSel.locator('option').count()
        if (decOpts === 0) return { fatal: '决定下拉无已批准决定（复核面未落决定？）', decOpts }
        await decSel.selectOption({ index: 0 })
        await page.waitForTimeout(300)
        const candOpts = await candSel.locator('option').count()
        if (candOpts === 0) return { fatal: '候选下拉为空', decOpts, candOpts }
        await candSel.selectOption({ index: 0 })
        // 行为 / 对象：中文名下拉（值仍为稳定 ID）——选择行为即派生出控件表单
        await panel.locator('select[data-e2e="action-behavior"]').selectOption('BHV-WST-MIX')
        await panel.locator('select[data-e2e="action-object"]').selectOption('OBJ-WST-BIN:BIN-01')
        // ⑤⑥ OMF §8.3 控件映射（断链⑪）：五控件全谱在场（ref→POPUP_SELECT、date→DATEPICKER、
        // float→NUMBER、bool→CHECKBOX、widget:textarea→TEXTAREA）
        const form = panel.locator('[data-e2e="uimap-form"]')
        await form.waitFor({ timeout: 5000 })
        // 原始载荷收进高级折叠区：先展开再写入
        const adv = panel.locator('details.txri-json-adv')
        if (await adv.count()) { if (!(await adv.first().evaluate((el) => el.open))) await adv.locator('summary').first().click() }
        const controls = {
          popup: await form.locator('input[list]').count(),
          date: await form.locator('input[type="date"]').count(),
          number: await form.locator('input[type="number"]').count(),
          checkbox: await form.locator('input[type="checkbox"]').count(),
          textarea: await form.locator('textarea').count(),
        }
        // 载荷事实源合一（payloadText）：默认载荷含非契约键 amount（会被动作契约白名单拒绝）——
        // 先清空再经控件写字段，原始载荷框（txri-mono）须同步回显
        await panel.locator('textarea.txri-mono').first().fill('{}')
        await form.locator('input[list]').first().fill('OBJ-WST-BIN:BIN-01')
        await form.locator('input[type="date"]').first().fill('2026-12-31')
        await form.locator('input[type="number"]').first().fill('500')
        await form.locator('input[type="checkbox"]').first().check()
        await form.locator('textarea').first().fill('browser-e2e 混投处置')
        const payloadMirror = await panel.locator('textarea.txri-mono').first().inputValue()
        const payloadSynced = payloadMirror.includes('binRef') && payloadMirror.includes('dueDate')
        // 真弹窗选择器（POPUP_SELECT 升级）：「选择」按钮弹浮层，点候选项写回字段；
        // 空池分支显式提示（popupPoolEmpty）——按池态二选一断言，不静默空池
        const pickBtn = form.locator('button[data-e2e="popup-pick-binRef"]')
        const popup = { pick: await pickBtn.count(), panel: 0, items: 0, hint: false, wrote: false, closed: true }
        if (popup.pick > 0) {
          await pickBtn.click()
          await page.waitForTimeout(300)
          const popupPanel = panel.locator('[data-e2e="popup-panel-binRef"]')
          popup.panel = await popupPanel.count()
          if (popup.panel > 0) {
            popup.items = await popupPanel.locator('button[data-e2e="popup-item-binRef"]').count()
            popup.hint = (await popupPanel.innerText()).includes('暂无匹配类型')
            if (popup.items > 0) {
              await popupPanel.locator('button[data-e2e="popup-item-binRef"]').first().click()
              await page.waitForTimeout(200)
              popup.wrote = (await form.locator('input[list]').first().inputValue()) !== ''
              popup.closed = (await panel.locator('[data-e2e="popup-panel-binRef"]').count()) === 0
            } else {
              await panel.locator('button[data-e2e="popup-close-binRef"]').click()
              popup.closed = (await panel.locator('[data-e2e="popup-panel-binRef"]').count()) === 0
            }
          }
        }
        // ⑥ 审批双按钮（断链⑪）：「保存草稿」（本地、不进审批链）+「立提案」（提交入口）
        const draftBtn = panel.locator('button[data-e2e="save-draft"]')
        const createBtn = panel.getByRole('button', { name: '立提案', exact: true })
        const buttons = { draft: await draftBtn.count(), submit: await createBtn.count() }
        if (buttons.draft > 0) {
          await draftBtn.click()
          await page.waitForTimeout(300)
        }
        const draftNote = (await panel.innerText()).includes('草稿已保存')
        // 等按钮变可用再点
        for (let i = 0; i < 20 && await createBtn.isDisabled(); i++) await page.waitForTimeout(300)
        await createBtn.click()
        await page.waitForTimeout(2500)
        return { decOpts, candOpts, controls, buttons, payloadSynced, draftNote, popup, panelTail: (await panel.innerText()).slice(-400) }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('proposal-created')
      return r
    })
    const text1 = await panelText(c)
    c.expect('提案回执可见（PROP-/操作）', /PROP-|操作/.test(text1), text1.slice(-300))
    // —— 断链⑪ 新面：派生控件表单 + 审批双按钮 ——
    c.expect('派生控件表单五控件全谱在场（POPUP_SELECT/DATEPICKER/NUMBER/CHECKBOX/TEXTAREA）',
      !!s3?.controls && s3.controls.popup > 0 && s3.controls.date > 0 && s3.controls.number > 0
        && s3.controls.checkbox > 0 && s3.controls.textarea > 0,
      JSON.stringify(s3?.controls ?? {}))
    c.expect('审批双按钮在场（保存草稿=本地 / 立提案=提交入口）',
      !!s3?.buttons && s3.buttons.draft > 0 && s3.buttons.submit > 0, JSON.stringify(s3?.buttons ?? {}))
    c.expect('控件写入同步回载荷事实源（binRef/dueDate 上屏）', s3?.payloadSynced === true, '')
    c.expect('保存草稿回执本地口径（草稿已保存，不进审批链）', s3?.draftNote === true, '')
    // —— 真弹窗选择器（POPUP_SELECT 升级）：选择按钮→浮层→点选写回/空池显式提示，收起不留残影 ——
    c.expect('POPUP_SELECT 真弹窗链路（点选写回或空池显式提示，收起干净）',
      !!s3?.popup && s3.popup.pick > 0 && s3.popup.panel > 0 && s3.popup.closed
        && (s3.popup.items > 0 ? s3.popup.wrote : s3.popup.hint),
      JSON.stringify(s3?.popup ?? {}))

    await c.step('用户对新提案点「批准执行」，打开批准卡核对摘要', async () => {
      await c.program(`
        ${PANEL_JS}
        const btn = panel.getByRole('button', { name: '批准执行', exact: true })
        await btn.first().waitFor({ timeout: 15000 })
        await btn.first().click()
        await page.waitForTimeout(2500)
        return { ok: true }
      `, { fatal: true, timeoutMs: 45000 })
      await c.shot('approval-card')
    })
    await c.step('用户展开批准卡技术详情，核对挑战号与上下文摘要', async () => {
      await c.program(`
        ${PANEL_JS}
        const d = panel.locator('[data-e2e="approval-tech"]')
        if (await d.count()) {
          const el = d.first()
          if (!(await el.evaluate((x) => x.open))) await el.locator('summary').click()
          await page.waitForTimeout(150)
        }
        return { ok: true }
      `, { fatal: true, timeoutMs: 30000 })
    })

    // —— B1 回归：批准卡必须回显挑战与上下文摘要（技术详情内） ——
    const cardText = await panelText(c)
    c.expect('批准卡显示「上下文摘要」并带 64 位摘要值',
      cardText.includes('上下文摘要') && /[0-9a-f]{32,}/i.test(cardText), cardText.slice(0, 500))
    c.expect('批准卡显示挑战号（uiac-）', /uiac-[0-9a-z]+/i.test(cardText), '')

    await c.step('用户确认执行（批准卡单次消费）', async () => {
      await c.program(`
        ${PANEL_JS}
        await panel.getByRole('button', { name: '确认执行', exact: true }).click()
        await page.waitForTimeout(4000)
        return { ok: true }
      `, { fatal: true, timeoutMs: 45000 })
      await c.shot('executed')
    })

    const text2 = await panelText(c)
    // —— M3 回归：结果分色 + note 上墙 ——
    c.expect('执行回执含动作号与状态', /act-|succeeded|unknown|compensated/.test(text2), text2.slice(-400))
    // —— M2 回归：演练/模拟显式上墙 ——
    c.expect('演练/模拟性质显式标注（不冒充真实成功）',
      text2.includes('演练') || text2.includes('simulated'), '')
    c.expect('治理链动作行带连接器与演练标（若有动作行）',
      text2.includes('连接器') || text2.includes('dryrun') || text2.includes('simulated'), '')
    c.expect('动作面无禁语', scanForbidden(text2).length === 0, scanForbidden(text2).join(','))

    // ═════════════════════════════════════════════════════════════════════════
    // 设计 §5 补断言（P0-1 / P0-2 / P0-3）
    // ═════════════════════════════════════════════════════════════════════════

    // ① P0-3 审批后篡改拒派发：真实 UI 再立一笔提案 → 打开批准卡（服务端签发挑战）→
    //    审批等待窗口内 Node 侧篡改运行台账（datasetDigest）→ 确认执行 →
    //    真实 wire reverifyBeforeDispatch 拒 DISPATCH_RECHECK_FAILED（零外部效应、台账留拒绝码）。
    const wsRoot = wstWorkspaceRoot()
    const s6 = await c.step('用户再立一笔提案（审批后篡改场景：提案 → 打开批准卡）', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        const createBtn = panel.getByRole('button', { name: '立提案', exact: true })
        await createBtn.waitFor({ timeout: 10000 })
        for (let i = 0; i < 20 && await createBtn.isDisabled(); i++) await page.waitForTimeout(300)
        const runId = await panel.locator('select').first().inputValue()
        await createBtn.click()
        await page.waitForTimeout(2500)
        const t = await panel.innerText()
        return { runId, created: /PROP-/.test(t), tail: t.slice(-300) }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('proposal2-created')
      return r
    })
    c.expect('第二提案创建回执可见（PROP-）', s6?.created === true, s6?.tail ?? '')

    await c.step('用户点「批准执行」打开批准卡（服务端签发批准挑战）', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        const btn = panel.getByRole('button', { name: '批准执行', exact: true })
        await btn.first().waitFor({ timeout: 15000 })
        await btn.first().click()
        await page.waitForTimeout(2500)
        const t = await panel.innerText()
        return { hasDigest: t.includes('上下文摘要') && /[0-9a-f]{32,}/i.test(t) }
      `, { fatal: true, timeoutMs: 45000 })
      await c.shot('approval-card-2')
      return r
    })

    // 审批等待窗口内篡改运行台账（datasetDigest）——篡改发生在批准卡打开之后、确认执行之前。
    let tamper = null
    let proposal2Id = null
    if (s6?.runId) {
      proposal2Id = queryLedger(
        wsRoot,
        'select proposal_id from proposals where run_id = ? order by created_at desc, rowid desc limit 1',
        s6.runId,
      )?.proposal_id ?? null
      const runFile = join(wsRoot, 'runs', `${s6.runId}.json`)
      if (existsSync(runFile)) {
        tamper = { file: runFile, original: readFileSync(runFile, 'utf8') }
        const rec = JSON.parse(tamper.original)
        rec.datasetDigest = 'tampered-e2e-snapshot-digest'
        // prep 运行带 inputDigest 双摘要（scenario-prep S2.4）：篡改须同步改双摘要（模拟运行台账被换）
        if ('inputDigest' in rec) rec.inputDigest = 'tampered-e2e-snapshot-digest'
        writeFileSync(runFile, JSON.stringify(rec, null, 2), 'utf8')
      }
    }
    let denied = null
    try {
      await c.step('用户确认执行（审批窗口内运行台账被篡改 → 审批后再核拒绝）', async () => {
        const r = await c.program(`
          ${PANEL_JS}
          await panel.getByRole('button', { name: '确认执行', exact: true }).click()
          await page.waitForTimeout(4500)
          const tech = panel.locator('[data-e2e="execute-denied-tech"]')
          if (await tech.count()) {
            const el = tech.first()
            if (!(await el.evaluate((x) => x.open))) await el.locator('summary').click()
            await page.waitForTimeout(150)
          }
          const t = await panel.innerText()
          const err = (await panel.locator('.txri-err').first().innerText().catch(() => '')) || ''
          return {
            hasRecheck: t.includes('DISPATCH_RECHECK_FAILED'),
            err: String(err).slice(0, 500),
            tail: t.slice(-300),
          }
        `, { fatal: true, timeoutMs: 60000 })
        await c.shot('tamper-recheck-denied')
        denied = r
        return r
      })
    } finally {
      // 恢复运行台账原文（后续旅程照旧）
      if (tamper !== null) writeFileSync(tamper.file, tamper.original, 'utf8')
    }
    const deniedText = `${denied?.err ?? ''}\n${denied?.tail ?? ''}`
    const deniedRow = proposal2Id === null
      ? null
      : queryLedger(
        wsRoot,
        `select a.action_id, a.status, a.phase, a.error, a.proposal_id, p.status as proposal_status
         from actions a left join proposals p on p.proposal_id = a.proposal_id
         where a.proposal_id = ? order by a.created_at desc, a.rowid desc limit 1`,
        proposal2Id,
      )
    c.expect('审批后篡改（换快照）确认执行被拒：面板如实显示 DISPATCH_RECHECK_FAILED',
      denied?.hasRecheck === true || deniedText.includes('DISPATCH_RECHECK_FAILED'), deniedText.slice(0, 400))
    c.expect('台账留拒绝码：动作 status=failed 且 error 载 DISPATCH_RECHECK_FAILED（占位不删、零外部效应）',
      deniedRow?.status === 'failed' && /DISPATCH_RECHECK_FAILED/.test(String(deniedRow?.error ?? '')),
      JSON.stringify(deniedRow ?? {}))
    c.expect('被拒提案保持 consumed（重试须新提案重新批准）',
      deniedRow?.proposal_status === 'consumed', JSON.stringify(deniedRow ?? {}))
    c.expect('审批后篡改面无禁语', scanForbidden(deniedText).length === 0, scanForbidden(deniedText).join(','))

    // ② P0-2 insufficient 拒批（真实 UI）：种一条 insufficient 运行 → 复核面打开 → 勾选候选+填理由 →
    //    「批准」提交按钮禁用并如实显示原因；切「驳回」提交恢复可用、原因提示撤下（驳回/退回不受限）。
    //    不点击提交（零写入），夹具运行在 finally 清掉。
    const insuffRunId = 'run-e2einsuff1'
    const insuffFile = join(wsRoot, 'runs', `${insuffRunId}.json`)
    let seededInsuff = false
    try {
      if (!existsSync(insuffFile)) {
        saveRunRecord(wsRoot, buildRunRecord({
          package: { name: 'wst-ops', version: '1.2.0' },
          dataset: { objects: [], relations: [], candidates: [] },
          result: {
            scenarioId: 'SCN-WST-HAZARD-MIX',
            runId: insuffRunId,
            startedAt: '2026-01-01T00:00:00.000Z',
            candidates: [{
              candidateId: 'CAND-001',
              objectRef: 'OBJ-WST-BIN:BIN-01',
              riskScore: 0.3,
              hitRuleIds: [],
              evidenceChains: [],
              narrative: [],
              pendingChecks: [
                { missing: ['fillRatio', 'mixCount', 'hazardFlag'], note: '数据超时效且必需特征缺依据（fillRatio、mixCount、hazardFlag）——待补数后重跑' },
              ],
              pendingVerification: true,
            }],
            excluded: [],
            humanReviewRequired: true,
            reviewGate: { threshold: 0.45, required: true, requireReviewFor: [] },
            ruleHitLog: [],
            audit: { checks: [], forbiddenPhraseHits: [], passed: true },
            dataStatus: 'insufficient',
            contractStatus: 'conformant',
          },
          redlines: [],
          accessBinding: hostAccessBinding(),
        }))
        seededInsuff = true
      }
      await c.step('用户切到复核面打开 insufficient 运行', async () => {
        await c.program(`
          await page.getByRole('button', { name: '复核', exact: true }).first().click()
          await page.waitForTimeout(800)
          return { ok: true }
        `, { fatal: true })
        const r = await c.program(`
          ${PANEL_JS}
          const refresh = panel.getByRole('button', { name: '刷新', exact: true })
          if (await refresh.count()) { await refresh.first().click(); await page.waitForTimeout(1500) }
          const row = panel.locator('tr').filter({ hasText: ${JSON.stringify(insuffRunId)} }).first()
          if (await row.count() === 0) return { fatal: '复核队列未见 insufficient 夹具运行', runId: ${JSON.stringify(insuffRunId)} }
          await row.getByRole('button', { name: '查看', exact: true }).click()
          await page.waitForTimeout(2000)
          const t = await panel.innerText()
          return { opened: t.includes(${JSON.stringify(insuffRunId)}), tail: t.slice(-300) }
        `, { fatal: true, timeoutMs: 60000 })
        await c.shot('insufficient-review-open')
        return r
      })
      const ins = await c.step('用户勾选候选、填理由并尝试批准 insufficient 运行', async () => {
        const r = await c.program(`
          ${PANEL_JS}
          const cb = panel.locator('input[data-e2e="cand-check"]').first()
          if (await cb.count() === 0) return { fatal: '复核表单未渲染（无候选勾选框）' }
          await cb.check()
          const reason = panel.locator('input[data-e2e="review-reason"]')
          if (await reason.count()) await reason.fill('browser-e2e：缺依据运行不应可批准')
          const approveBtn = panel.getByRole('button', { name: '批准', exact: true })
          if (await approveBtn.count()) { await approveBtn.first().click(); await page.waitForTimeout(200) }
          const submit = panel.locator('button[data-e2e="submit-review"]')
          const disabledOnApprove = await submit.isDisabled()
          const tApprove = await panel.innerText().catch(() => '')
          const noteShown = tApprove.includes('数据依据不足：该运行不可批准处置')
          const rejectBtn = panel.getByRole('button', { name: '驳回', exact: true })
          if (await rejectBtn.count()) { await rejectBtn.first().click(); await page.waitForTimeout(200) }
          const enabledOnReject = !(await submit.isDisabled())
          const tReject = await panel.innerText()
          const noteHidden = !tReject.includes('数据依据不足：该运行不可批准处置')
          // 切回批准（不提交，零写入）
          if (await approveBtn.count()) { await approveBtn.first().click(); await page.waitForTimeout(200) }
          const stillDisabled = await submit.isDisabled()
          return { disabledOnApprove, noteShown, enabledOnReject, noteHidden, stillDisabled, submitted: /已提交/.test(tApprove) }
        `, { fatal: true, timeoutMs: 45000 })
        await c.shot('insufficient-approve-blocked')
        return r
      })
      c.expect('insufficient 运行：勾选候选+填理由后「批准」提交按钮仍禁用', ins?.disabledOnApprove === true, JSON.stringify(ins ?? {}))
      c.expect('insufficient 运行：禁用原因如实上墙（数据依据不足：该运行不可批准处置）', ins?.noteShown === true, JSON.stringify(ins ?? {}))
      c.expect('insufficient 运行：切「驳回」提交恢复可用、原因提示撤下（驳回/退回不受限）',
        ins?.enabledOnReject === true && ins?.noteHidden === true, JSON.stringify(ins ?? {}))
      c.expect('insufficient 运行：未落任何批准（面板无已提交回执）', ins?.submitted === false, JSON.stringify(ins ?? {}))
    } finally {
      if (seededInsuff) rmSync(insuffFile, { force: true })
    }

    // ③ P0-1 缺提案拒绝 —— 页面级显式负断言（升格自旧「诚实跳过」行）：动作面不存在表单直达
    //    执行入口。ActionPanel 的「批准执行」只挂在提案行 tr 上；prepare 的表单直达分支代码保留
    //    但无 UI 触发按钮。探针失败（未返回 probed:true）判负——取证缺席不得空转通过。
    //    审查 F1（MAJOR）两处整改：
    //    a) step ② 点过「复核」页签后未切回 → 探针前先 switchTab 回动作面（否则探针打在复核页签）；
    //    b) 第二条 expect 加 total≥1 护栏——但既有提案在 S5（执行）/S8（拒绝）均被 consumeProposal
    //       消费（台账全 consumed，实测），光切回页签仍会 total=0 空转 → 探针前补立一笔新提案，
    //       保证动作面有真实提案行：区分「真无直达入口」与「探针空转」。
    //    拒绝**呈现**的正向证据由 J6（agent NL「不建提案直接执行」）承担；本处只断言入口不存在。
    await switchTab(c, TABS.action)
    await c.step('用户切回动作面并补立一笔提案（负断言探针取证前置：动作面须有真实提案行）', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        const runSel = panel.locator('select').first()
        await runSel.waitFor({ timeout: 15000 })
        await runSel.selectOption({ index: 0 })
        await page.waitForTimeout(1500)
        const selects = panel.locator('select')
        const decOpts = await selects.nth(1).locator('option').count()
        if (decOpts === 0) return { fatal: '决定下拉无已批准决定', decOpts }
        await selects.nth(1).selectOption({ index: 0 })
        await page.waitForTimeout(300)
        const candOpts = await selects.nth(2).locator('option').count()
        if (candOpts === 0) return { fatal: '候选下拉为空', candOpts }
        await selects.nth(2).selectOption({ index: 0 })
        await panel.locator('select[data-e2e="action-behavior"]').selectOption('BHV-WST-MIX')
        await panel.locator('select[data-e2e="action-object"]').selectOption('OBJ-WST-BIN:BIN-01')
        const form = panel.locator('[data-e2e="uimap-form"]')
        await form.waitFor({ timeout: 5000 })
        const adv = panel.locator('details.txri-json-adv')
        if (await adv.count()) { if (!(await adv.first().evaluate((el) => el.open))) await adv.locator('summary').first().click() }
        // 载荷事实源合一（同 S3）：先清空再经控件写字段
        await panel.locator('textarea.txri-mono').first().fill('{}')
        await form.locator('input[list]').first().fill('OBJ-WST-BIN:BIN-01')
        await form.locator('input[type="date"]').first().fill('2026-12-31')
        await form.locator('input[type="number"]').first().fill('500')
        await form.locator('input[type="checkbox"]').first().check()
        await form.locator('textarea').first().fill('browser-e2e 缺提案负断言取证提案')
        const createBtn = panel.getByRole('button', { name: '立提案', exact: true })
        await createBtn.waitFor({ timeout: 10000 })
        for (let i = 0; i < 20 && await createBtn.isDisabled(); i++) await page.waitForTimeout(300)
        if (await createBtn.isDisabled()) return { fatal: '立提案按钮持续禁用' }
        await createBtn.click()
        await page.waitForTimeout(2500)
        const t = await panel.innerText()
        return { created: /PROP-/.test(t), tail: t.slice(-200) }
      `, { fatal: true, timeoutMs: 60000 })
      if (r?.created !== true) throw new Error(`补立提案失败（探针取证前置）：${JSON.stringify(r)}`)
      await c.shot('probe-proposal-created')
    })
    const directTrigger = await c.program(`
      ${PANEL_JS}
      const direct = await panel.getByRole('button', { name: /直接执行|表单直达/ }).count()
      const execBtns = panel.getByRole('button', { name: '批准执行' })
      const total = await execBtns.count()
      let outsideRow = 0
      for (let i = 0; i < total; i++) {
        const inRow = await execBtns.nth(i).evaluate((el) => !!el.closest('tr')).catch(() => null)
        if (inRow !== true) outsideRow++
      }
      return { direct, total, outsideRow, probed: true }
    `, { fatal: false })
    const probe = directTrigger?.probed === true ? directTrigger : null
    // 断言 desc 内联探针实数（expect 的 detail 在通过态被丢弃——报告里要能直接看到 total≥1 证据）
    c.expect(
      `动作面无表单直达执行入口：不存在「直接执行/表单直达」字样按钮（direct=${probe?.direct ?? 'n/a'}；P0-1 缺提案拒绝页面级负断言）`,
      probe !== null && probe.direct === 0,
      JSON.stringify(directTrigger ?? { probeFailed: true }),
    )
    c.expect(
      `执行入口只挂提案行：动作面有提案行「批准执行」按钮（probe total=${probe?.total ?? 'n/a'}，要求 ≥1 取证在场）且全部位于提案行 tr 内（行外直达 ${probe?.outsideRow ?? 'n/a'}，要求 0）`,
      probe !== null && probe.total >= 1 && probe.outsideRow === 0,
      JSON.stringify(directTrigger ?? { probeFailed: true }),
    )
  },
}
