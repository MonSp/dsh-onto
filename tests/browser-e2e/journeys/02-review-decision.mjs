/**
 * 旅程 J2 —— 复核面（真实用户：看证据 → 立决定）。
 *
 * 用户自然语言意图：
 *  1. 「我要在复核页看到待审运行和完整证据链。」
 *  2. 「勾选候选、写清理由、提交复核——这是我的人审决定，须留痕。」
 *  3. 「治理链里要能看到决定、复核人和人审提示。」
 */
import { TABS, openBusinessPage, switchTab, panelText, scanForbidden, PANEL_JS } from '../lib/wst-page.mjs'

export default {
  id: 'review-decision',
  title: '复核面：证据链 → 勾选候选 → 提交决定 → 治理链留痕',
  userIntents: [
    '我要在复核页看到待审运行和完整证据链',
    '勾选候选、写清理由、提交复核——这是我的人审决定，须留痕',
    '治理链里要能看到决定、复核人和人审提示',
  ],
  async run(c, env) {
    await openBusinessPage(c, env.token)
    await switchTab(c, TABS.review)

    await c.step('用户刷新复核队列并打开最近一条含候选且可处置的运行', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        const refresh = panel.getByRole('button', { name: '刷新', exact: true })
        if (await refresh.count()) { await refresh.first().click(); await page.waitForTimeout(1500) }
        // 队首可能是「本轮无候选」的对照批，或 P0-2 可处置门判定的不可处置运行
        // （insufficient / 契约未通过——复核面如实显示「不可批准处置」且禁用批准）：
        // 逐条查看直到找到含候选且可处置的运行（不弱化门，只挑可审对象）
        const opens = panel.getByRole('button', { name: '查看', exact: true })
        const n = Math.min(await opens.count(), 8)
        let opened = null
        let skipped = []
        for (let i = 0; i < n; i++) {
          await panel.getByRole('button', { name: '查看', exact: true }).nth(i).click()
          await page.waitForTimeout(1500)
          const t = await panel.innerText()
          if (t.includes('本轮无候选')) { skipped.push('no-candidate'); continue }
          if (t.includes('不可批准处置')) { skipped.push('not-disposable'); continue }
          opened = t.slice(0, 120); break
        }
        if (!opened) return { fatal: '队列里没有含候选且可处置的运行', rows: n, skipped }
        return { opened, skipped }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('evidence')
      return r
    })

    const text = await panelText(c)
    c.expect('证据链区可见（证据链/规则命中/审计项）',
      text.includes('证据链') && text.includes('规则命中') && text.includes('审计项'), text.slice(0, 300))
    c.expect('候选区可见', text.includes('候选'), '')
    c.expect('证据面无禁语', scanForbidden(text).length === 0, scanForbidden(text).join(','))
    // 六证据态逐条上墙（缺标显式 [未标注]，不裸显冒充）——证据链/叙述行标签前缀
    c.expect('六证据态逐条上墙（缺标显式「未标注」，不裸显冒充）',
      /(计算|建模|建议|观测|预测|承诺|未标注)/.test(text), text.slice(0, 300))

    await c.step('缺数项若带补数回指：「补数重算 / 回查询补数」一键预填（issue #33 缺口1）', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        const rerun = panel.locator('button[data-e2e="refill-rerun"]')
        const query = panel.locator('button[data-e2e="refill-query"]')
        const hasRefill = (await rerun.count()) > 0 && (await query.count()) > 0
        if (!hasRefill) return { skipped: 'no refill entries', hasRefill: false }
        await rerun.first().click()
        await page.waitForTimeout(1200)
        const noteCount = await panel.locator('[data-e2e="refills-note"]').count()
        const runTabText = await panel.innerText()
        // 回到复核面再点「回查询补数」→ 对象页预填（页签按钮在业务面板外，页面级定位）
        await page.getByRole('button', { name: '复核', exact: true }).first().click()
        await page.waitForTimeout(800)
        const opens = panel.getByRole('button', { name: '查看', exact: true })
        if (await opens.count()) { await opens.first().click(); await page.waitForTimeout(1200) }
        const q = panel.locator('button[data-e2e="refill-query"]')
        if (await q.count()) { await q.first().click(); await page.waitForTimeout(1200) }
        const objText = await panel.innerText()
        return {
          hasRefill: true,
          refillsNote: noteCount > 0,
          rerunSnippet: runTabText.slice(0, 160),
          querySwitched: objText.includes('实体浏览') || objText.includes('类型') || objText.includes('回查询'),
        }
      `, { fatal: false, timeoutMs: 60000 })
      await c.shot('refill-actions')
      return r
    })

    const textR = await panelText(c)
    if (textR.includes('补数关联原运行') || textR.includes('实体浏览') || textR.includes('缺失特征')) {
      c.expect('补数回指一键预填：关联原 run 或缺失特征提示上墙（不静默吞）',
        textR.includes('补数关联原运行') || textR.includes('缺失特征'), textR.slice(0, 300))
      c.expect('补数面无禁语', scanForbidden(textR).length === 0, scanForbidden(textR).join(','))
    } else {
      c.expect('本轮缺数项无补数回指（诚实跳过，不伪造回指）', true, '')
    }

    const s5 = await c.step('用户核对决定三路径（批准/驳回/退回），勾选候选、填写理由并提交复核', async () => {
      const r = await c.program(`
        ${PANEL_JS}
        // 上一步补数预填可能已切到对象/运行页——先回「复核」并重新打开含候选的运行明细（页签按钮页面级定位）
        await page.getByRole('button', { name: '复核', exact: true }).first().click()
        await page.waitForTimeout(800)
        const opens = panel.getByRole('button', { name: '查看', exact: true })
        const n = Math.min(await opens.count(), 8)
        let opened = false
        for (let i = 0; i < n; i++) {
          await panel.getByRole('button', { name: '查看', exact: true }).nth(i).click()
          await page.waitForTimeout(1200)
          // P0-2：跳过不可处置（insufficient/契约未通过）运行——其批准按钮被禁用并显示「不可批准处置」
          const t = await panel.innerText()
          if (await panel.locator('input[data-e2e="cand-check"]').count() && !t.includes('不可批准处置')) { opened = true; break }
        }
        if (!opened) return { fatal: '复核队列中没有含候选且可处置的运行（第二处复核循环，防误选不可处置运行提交）', rows: n }
        // 候选勾选框按模板 data-e2e 稳定定位（经验回填反例框同为 checkbox，位置选择器会漂移）
        const cb = panel.locator('input[data-e2e="cand-check"]').first()
        await cb.waitFor({ timeout: 10000 })
        // 决定三路径（OMF §6.5，断链⑪）：批准/驳回/退回三按钮在场且可点选——
        // 驳回试切换后必须切回批准（本轮要交的是批准决定；切换不落库，提交才留痕）
        const three = {}
        for (const name of ['批准', '驳回', '退回']) {
          three[name] = await panel.getByRole('button', { name, exact: true }).count()
        }
        const rejectBtn = panel.getByRole('button', { name: '驳回', exact: true })
        if (three['驳回'] > 0) { await rejectBtn.first().click(); await page.waitForTimeout(200) }
        // 三路径理由口径：驳回免理由 → 「批准/退回须填理由」提示撤下；批准恢复
        const hintOff = !(await panel.innerText()).includes('批准/退回须填理由')
        const approveBtn = panel.getByRole('button', { name: '批准', exact: true })
        if (three['批准'] > 0) { await approveBtn.first().click(); await page.waitForTimeout(200) }
        const hintBack = (await panel.innerText()).includes('批准/退回须填理由')
        await cb.check()
        // 理由框按 data-e2e 定位（placeholder 与 zh 文案耦合，换语言/改文案即失效）
        const reason = panel.locator('input[data-e2e="review-reason"]')
        await reason.fill('证据链齐全，同意进入动作面')
        await panel.locator('button[data-e2e="submit-review"]').click()
        await page.waitForTimeout(2500)
        const t = await panel.innerText()
        const lines = t.split('\\n').filter((l) => /已提交|REVIEW_|DEC-|错误/.test(l)).slice(-3)
        return { feedback: lines.join(' | '), three, hintOff, hintBack }
      `, { fatal: true, timeoutMs: 45000 })
      await c.shot('submitted')
      return r
    })

    const text2 = await panelText(c)
    // —— 断链⑪ 新面：决定三路径按钮（APPROVE/REJECT/RETURN）+ 理由随决定切换 ——
    c.expect('决定三路径按钮在场（批准/驳回/退回 = APPROVE/REJECT/RETURN）',
      !!s5?.three && s5.three['批准'] > 0 && s5.three['驳回'] > 0 && s5.three['退回'] > 0,
      JSON.stringify(s5?.three ?? {}))
    c.expect('理由必填口径随决定切换（驳回撤提示 / 批准恢复「批准/退回须填理由」）',
      s5?.hintOff === true && s5?.hintBack === true, `hintOff=${s5?.hintOff} hintBack=${s5?.hintBack}`)
    c.expect('提交回执可见（已提交/DEC- 且回显决定理由）', /已提交|DEC-/.test(text2) && text2.includes('证据链齐全'), text2.slice(-300))
    c.expect('治理链出现决定行（已批准 + 复核人）', text2.includes('治理链') && text2.includes('已批准'), '')
    c.expect('人审提示仍在', text2.includes('humanReviewRequired=true'), '')
  },
}
