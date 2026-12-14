/**
 * 旅程 J3 —— 动作面（真实用户：提案 → 两段式批准卡 → 执行 → 留痕）。
 *
 * 用户自然语言意图：
 *  1. 「对已批准的候选发起一笔受治理的业务动作提案。」
 *  2. 「批准前我要能看到这次批准绑定的上下文摘要——确认没被换包才点确认。」
 *  3. 「执行结果必须如实标注演练/模拟，不许冒充真实业务成功。」
 */
import { TABS, openBusinessPage, switchTab, panelText, scanForbidden, PANEL_JS } from '../lib/wst-page.mjs'

export default {
  id: 'action-approval',
  title: '动作面：立提案 → 批准卡回显摘要 → 执行如实上墙',
  userIntents: [
    '对已批准的候选发起一笔受治理的业务动作提案',
    '批准前我要能看到这次批准绑定的上下文摘要——确认没被换包才点确认',
    '执行结果必须如实标注演练/模拟，不许冒充真实业务成功',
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
        // 行为 / 对象（面板内文本框，勿打到外壳搜索框）——行为填上即派生出控件表单
        const inputs = panel.locator('input[type="text"]')
        await inputs.nth(0).fill('BHV-WST-MIX')
        await inputs.nth(1).fill('OBJ-WST-BIN:BIN-01')
        // ⑤⑥ OMF §8.3 控件映射（断链⑪）：五控件全谱在场（ref→POPUP_SELECT、date→DATEPICKER、
        // float→NUMBER、bool→CHECKBOX、widget:textarea→TEXTAREA）
        const form = panel.locator('[data-e2e="uimap-form"]')
        await form.waitFor({ timeout: 5000 })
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

    // —— B1 回归：批准卡必须回显挑战与上下文摘要 ——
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
  },
}
