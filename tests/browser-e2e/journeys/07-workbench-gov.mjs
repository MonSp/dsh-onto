/**
 * 旅程 J7 —— 工作台治理面（断链⑪ 新面：金标判定入口 + 元素盖章入口 + 审核计量 + 接入探查）。
 *
 * 用户自然语言意图：
 *  1. 「金标判定是机械判定入口：没选 run / 没填金标就不许点；判定不作认定，人审照走。」
 *  2. 「元素盖章要我亲笔署名——空署名不许盖章；我点取消就不该留下任何章。」
 *  3. 「审核计量要能一眼看到签发/认证/草案/质量合计与口径缺口，点刷新能重载，且和 CLI 同源对得上。」
 *  4. 「接入页的数据探查：选好包粘贴样本点一下，就能看到探查建议/属性覆盖，不会动到包。」
 *
 * 口径：盖章只验入口与署名必填闸（确认前取消，零写库——盖章是治理动作，留给人工；
 * ISSUED 包只读，盖章按钮须诚实禁用）。金标判定走一次真实判定（评测台账 append-only，
 * 同金标同版本幂等——重跑如实显示 already-judged，不灌水）。
 * 本旅程打 workbench 宿主（dsh-onto profile，env.hostUrl），不是 WST 业务页宿主。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GOTO_WARM_JS, bodyText, scanForbidden } from '../lib/wst-page.mjs'
import { REPO_ROOT, NODE_EXE, workbenchWorkspaceRoot } from '../lib/env.mjs'

export default {
  id: 'workbench-gov',
  host: 'workbench',
  title: '工作台治理面：金标判定入口 + 元素盖章署名必填 + 审核计量 + 接入探查（只读）',
  userIntents: [
    '金标判定是机械判定入口：没选 run / 没填金标就不许点；判定不作认定，人审照走',
    '元素盖章要我亲笔署名——空署名不许盖章；我点取消就不该留下任何章',
    '审核计量要能一眼看到签发/认证/草案/质量合计与口径缺口，点刷新能重载，且和 CLI 同源对得上',
    '接入页的数据探查：选好包粘贴样本点一下，就能看到探查建议/属性覆盖，不会动到包',
  ],
  async run(c, env) {
    // #9 同源对照：CLI review-metrics 读同一数据目录（dataDir=dirname(workspace)）——与 wire 同源
    let cliMetrics = null
    let cliMetricsError = ''
    try {
      const cli = spawnSync(
        NODE_EXE,
        [join(REPO_ROOT, 'core', 'dist', 'cli.js'), 'review-metrics', '--root', workbenchWorkspaceRoot()],
        { encoding: 'utf8' },
      )
      if (cli.error && cli.status === null) {
        cliMetricsError = `spawn 失败：${cli.error.message}`
      } else if (cli.status !== 0) {
        const errOut = String(cli.stderr ?? '').trim() || String(cli.stdout ?? '').trim()
        cliMetricsError = `退出码 ${String(cli.status)}：${errOut.slice(0, 400) || '(stderr/stdout 空)'}`
      } else {
        try {
          const parsed = JSON.parse(cli.stdout)
          if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.summary)
            || parsed.totals === null || typeof parsed.totals !== 'object') {
            cliMetricsError = `输出形状非法（缺 summary/totals）：${String(cli.stdout ?? '').slice(0, 300)}`
          } else {
            cliMetrics = parsed
          }
        } catch (e) {
          cliMetricsError = `JSON.parse 失败：${e?.message ?? e}；stdout=${String(cli.stdout ?? '').slice(0, 300)}`
        }
      }
    } catch (e) {
      cliMetricsError = `CLI 调用异常：${e?.message ?? e}`
    }
    const cliSummaryLines = Array.isArray(cliMetrics?.summary) ? cliMetrics.summary.length : 0
    const cliTotals = cliMetrics?.totals ?? null
    // T1 接入探查夹具：快照样本（粘贴进面板 JSON 文本域）
    let snapSample = null
    try {
      snapSample = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'campus-waste-api-snapshot.json'), 'utf8'))
    } catch { /* 夹具缺失时探查步骤诚实跳过 */ }

    await c.step('用户打开工作台（侧栏「dsh-onto」）', async () => {
      await c.program(`
        ${GOTO_WARM_JS}
        await gotoWarm(page, ${JSON.stringify(env.hostUrl)})
        // 宿主重启后 hero 可能停在「选择一个工作区」——重开一次页面即恢复（项目记忆口径）
        const hit = page.getByRole('button', { name: 'dsh-onto', exact: true })
        if (await hit.count().catch(() => 0) === 0) {
          await gotoWarm(page, ${JSON.stringify(env.hostUrl)})
        }
        await page.getByRole('button', { name: 'dsh-onto', exact: true }).first().click()
        await page.waitForTimeout(1500)
        return { title: await page.title() }
      `, { fatal: true, timeoutMs: 120000 })
      await c.shot('open')
    })

    const text0 = await bodyText(c)
    // P2 C1 任务流 IA：默认 5 段导航（概览/建模/验证与签发/运行与复核/知识与经验）
    c.expect('工作台五段导航在场（概览/建模/验证与签发/运行与复核/知识与经验）',
      ['概览', '建模', '验证与签发', '运行与复核', '知识与经验'].every((t) => text0.includes(t)), text0.slice(0, 300))

    // K 治理面（PR#55 收口③）：非专家模式「知识与经验」→「知识本体」子页签——
    // 版本时间线（状态如实三态 + 操作列随状态）+ K 草案队列（全 merged → 无物化按钮）。
    // 断言状态无关：k-1 已人工签发（ISSUED）或夹具仍 DRAFT 两态均须成立（种子按仓库状态刷新）。
    const sK = await c.step('用户切「知识与经验」→「知识本体」子页签：K 版本时间线 + 草案队列入场', async () => {
      const r = await c.program(`
        await page.getByRole('button', { name: /知识与经验/ }).first().click()
        await page.waitForTimeout(700)
        const sub = page.locator('.ow-tab', { hasText: '知识本体' })
        if ((await sub.count()) === 0) {
          return { error: '知识本体子页签不在场', body: (await page.locator('body').innerText()).slice(0, 600) }
        }
        await sub.first().click()
        const panel = page.locator('[data-e2e="k-ontology"]')
        let present = 0
        for (let i = 0; i < 30; i++) {
          await page.waitForTimeout(500)
          present = await panel.count()
          if (present > 0) break
        }
        const body = present > 0 ? await panel.first().innerText() : (await page.locator('body').innerText())
        // 版本时间线 = 面板第一张表；草案队列 = data-e2e=k-queue 内的表
        const vTable = panel.locator('table').first()
        const vRows = present > 0 ? await vTable.locator('tbody tr').count() : 0
        const vText = vRows > 0 ? await vTable.innerText() : ''
        const rows = await page.locator('[data-e2e="k-queue"] table tbody tr').count()
        return { present, rows, vRows, vText: vText.slice(0, 1200), body: body.slice(0, 4000) }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('k-ontology')
      return r
    })
    if (sK?.error) {
      c.expect(`K 治理面失败（错误/子页签缺失不跳过）：${sK.error}`, false, String(sK.body ?? '').slice(0, 300))
    } else {
      const kb = String(sK?.body ?? '')
      const vt = String(sK?.vText ?? '')
      c.expect('知识本体面板在场（data-e2e=k-ontology）',
        (sK?.present ?? 0) > 0, JSON.stringify({ present: sK?.present, rows: sK?.rows }))
      c.expect('K 版本时间线渲染 k-1（状态如实三态之一；操作列随状态：草稿→送审 / 评审中→签发 / 已签发→—）',
        Number(sK?.vRows ?? 0) > 0 && vt.includes('k-1')
        && ['草稿', '评审中', '已签发'].some((s) => vt.includes(s))
        && (vt.includes('草稿') ? vt.includes('送审') : vt.includes('评审中') ? vt.includes('签发') : vt.includes('—')),
        vt.slice(0, 400))
      c.expect('K 草案队列入场（标题在场 + 行 > 0；全 merged → 无「物化新版本」按钮）',
        kb.includes('K 草案队列（人审）') && Number(sK?.rows ?? 0) > 0 && !kb.includes('物化新版本'),
        JSON.stringify({ rows: sK?.rows }))
      c.expect('K 面零禁语', scanForbidden(kb).length === 0, scanForbidden(kb).join(','))
    }

    // P2 C1：点左轨底部「专家视图」开关 → 切回原 9 项导航（后续步骤沿用原 9 项按钮可及名，零改动）
    const expert = await c.step('用户点左轨底部「专家视图」开关 → 切回原 9 项专家导航', async () => {
      const r = await c.program(`
        const toggle = page.locator('[data-e2e="expert-toggle"]')
        const present = await toggle.count()
        const pressedBefore = present > 0 ? await toggle.first().getAttribute('aria-pressed') : null
        if (present > 0) {
          await toggle.first().click()
          await page.waitForTimeout(800)
        }
        const navText = present > 0 ? await page.locator('.ow-nav').first().innerText() : ''
        return { present, pressedBefore, navText }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('expert-nav')
      return r
    })
    c.expect('专家视图开关在场（左轨底部，aria-pressed 切换）',
      (expert?.present ?? 0) > 0 && expert?.pressedBefore === 'false', JSON.stringify(expert ?? {}))
    c.expect('专家视图 9 项导航在场（包管理/建模/知识库/校验派生/审核计量/场景运行/审计复核/接入/经验）',
      ['包管理', '建模', '知识库', '校验派生', '审核计量', '场景运行', '审计复核', '接入', '经验']
        .every((t) => String(expert?.navText ?? '').includes(t)),
      String(expert?.navText ?? '').slice(0, 300))

    // 选包：建模/场景运行面板都要 selected 包——优先选 DRAFT 行（盖章按钮才可用；ISSUED 只读）
    const sel = await c.step('用户在「包管理」选一个业务包（优先 DRAFT——ISSUED 只读）', async () => {
      const r = await c.program(`
        await page.getByRole('button', { name: /包管理/ }).first().click()
        // P1 批二（PM 已批准）：固定 waitForTimeout(1500) → 三态条件轮询（上限 10s）。
        // 三态终止：① 可选行>0（数据就绪，立即停）②「包列表：」错误横幅（加载失败，立即停）
        // ③ 空态占位（持续至 10s 上限才停——占位行在 listVersions 在途时即同步渲染，
        //    过早停止会把「慢加载」误判为「真无包」，反而制造跳过误报；到上限后交由
        //    下方空态守卫按原判据裁决）。新 bundle 首跳 >1.5s 的偶发误报由 ① 的
        //    10s 窗口消除；空态守卫判据（rows/selectable/emptyRow/listErr）与红线断言零改动。
        const _t0 = Date.now()
        for (;;) {
          const _rs = page.locator('table tr')
          const _rn = await _rs.count()
          let _sel = 0
          for (let _i = 0; _i < _rn; _i++) {
            if (await _rs.nth(_i).getByRole('button', { name: '选择', exact: true }).count()) { _sel++; break }
          }
          const _err = await page.locator('[role="alert"]:has-text("包列表：")').count()
          if (_sel > 0 || _err > 0 || Date.now() - _t0 >= 10000) break
          await page.waitForTimeout(250)
        }
        const rows = page.locator('table tr')
        const n = await rows.count()
        let pickedDraft = false
        let picked = false
        // 先找 DRAFT 行（盖章按钮才可用；ISSUED 只读走禁用分支）
        for (let i = 0; i < n && !picked; i++) {
          const txt = await rows.nth(i).innerText().catch(() => '')
          if (!txt.includes('草稿') && !txt.includes('DRAFT')) continue
          const btn = rows.nth(i).getByRole('button', { name: '选择', exact: true })
          if (await btn.count()) {
            await btn.first().click()
            await page.waitForTimeout(800)
            picked = true
            pickedDraft = true
          }
        }
        // 无 DRAFT 则选首行可选（ISSUED——盖章面走只读诚实禁用分支）
        for (let i = 0; i < n && !picked; i++) {
          const btn = rows.nth(i).getByRole('button', { name: '选择', exact: true })
          if (await btn.count()) {
            await btn.first().click()
            await page.waitForTimeout(800)
            picked = true
          }
        }
        // 守卫探测：可选行数（有「选择」按钮）、空表占位行（colspan=暂无数据）与
        // 包列表加载错误横幅（app listError → ErrorBanner role=alert，文案前缀「包列表：」
        // ——精确匹配防误伤其他 toast）。三者供下方期望分支区分三种形态：
        // 「真无包（err=0）诚实跳过」「加载失败（err>0）判红不吞」「有包却选不上（真回归）判红」
        let selectable = 0
        for (let i = 0; i < n; i++) {
          const btn = rows.nth(i).getByRole('button', { name: '选择', exact: true })
          if (await btn.count()) selectable++
        }
        const emptyRow = await page.locator('table td[colspan]').count()
        const listErr = await page.locator('[role="alert"]:has-text("包列表：")').count()
        const alerts = await page.locator('[role="alert"]').count()
        return { rows: n, picked, pickedDraft, selectable, emptyRow, listErr, alerts }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('select-package')
      return r
    })
    // 空态守卫（收严：err===0 才算「真无包」）：种子缺失/全新工作区无包 → 诚实跳过
    // （不把「无包」误判成可选包断言失败）；包列表加载失败（listErr>0）与
    // 有包却选不上 = 真问题，均走原严格断言判红（不删除、只归位，不吞成假绿）
    if ((sel?.picked ?? false) === false && (sel?.selectable ?? 0) === 0
      && (sel?.emptyRow ?? 0) > 0 && (sel?.listErr ?? 0) === 0) {
      c.expect('（工作区暂无包——选包诚实跳过，不伪造可选包）', true, JSON.stringify(sel ?? {}))
    } else {
      c.expect('包管理版本表可见且可选包', (sel?.rows ?? 0) > 0 && sel?.picked === true, JSON.stringify(sel ?? {}))
    }

    const s3form = await c.step('用户切「场景运行」，核对未选 A 列 run 时详情入口的诚实禁用口径', async () => {
      // 空态守卫：未选中包 → 场景运行面不渲染详情入口（run 面板 selected 缺席即回占位卡），
      // 不再裸 waitFor 超时误红；选了包仍必须出入口（缺席=真回归，fatal 不变）
      if (sel?.picked !== true) return { skipped: '未选中包——场景运行面不渲染详情入口（诚实跳过）' }
      const r = await c.program(`
        await page.getByRole('button', { name: /场景运行/ }).first().click()
        await page.waitForTimeout(1500)
        const opener = page.locator('[data-e2e="run-detail-open"]')
        await opener.waitFor({ timeout: 15000 })
        // 未选 A 列 run → 详情入口诚实禁用（假入口不留）；判定表单在抽屉内尚未打开
        const disabledEmpty = await opener.isDisabled()
        return { disabledEmpty }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('run-detail-locked')
      return r
    })
    const s3 = await c.step('用户选 A 列 run、打开详情抽屉、填金标 ID 发起一次金标判定（署名=宿主身份自动绑定）', async () => {
      // 空态守卫：未选中包 → 面板未渲染无 run 列（诚实跳过，不冒充「暂无运行记录」）
      if (sel?.picked !== true) return { skipped: '未选中包——场景运行面未渲染，无 run 列（诚实跳过）', rn: 0 }
      const r = await c.program(`
        const radios = page.locator('input[name="onto-run-a"]')
        const rn = await radios.count()
        if (rn === 0) return { skipped: '工作区当前页暂无运行记录', rn }
        await radios.first().click()
        await page.waitForTimeout(300)
        const opener = page.locator('[data-e2e="run-detail-open"]')
        await opener.waitFor({ timeout: 5000 })
        const openerEnabled = !(await opener.isDisabled())
        await opener.click()
        const form = page.locator('[data-e2e="golden-judge-form"]')
        await form.waitFor({ timeout: 10000 })
        const formVisible = await form.isVisible().catch(() => false)
        const inputs = form.locator('input')
        await inputs.nth(0).fill(${JSON.stringify(env.goldenId ?? '')})
        const byNote = await page.locator('[data-e2e="golden-judge-by"]').count()
        const btn = page.locator('[data-e2e="golden-judge-btn"]')
        const enabled = !(await btn.isDisabled())
        await btn.click()
        await page.waitForTimeout(3000)
        const out = page.locator('[data-e2e="golden-judge-out"]')
        const outCount = await out.count()
        const outText = outCount > 0
          ? await out.first().innerText()
          : (await page.locator('body').innerText()).slice(-600)
        const bodyOpen = await page.locator('body').innerText()
        const hasGoldenLabel = String(bodyOpen).includes('金标判定')
        // 金标面（详情抽屉）全量文本：关闭前捕获，用于禁语红线扫描（含 golden-judge-out 回执）
        const drawerEl = page.locator('.ow-drawer')
        const drawerText = (await drawerEl.count()) > 0 ? await drawerEl.first().innerText() : bodyOpen
        // 关闭详情抽屉（回到主区，后续步骤可继续点导航）
        const closeBtn = page.locator('.ow-drawer-head button').first()
        if (await closeBtn.count()) { await closeBtn.click(); await page.waitForTimeout(400) }
        const drawerClosed = (await page.locator('.ow-drawer-mask').count()) === 0
        return { rn, openerEnabled, formVisible, enabled, byNote, outCount, outText: String(outText).slice(0, 500), hasGoldenLabel, drawerText: String(drawerText).slice(0, 4000), drawerClosed }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('golden-judged')
      return r
    })

    const text1 = await bodyText(c)
    // 空态守卫：表单面未渲染（未选包）→ 入口断言诚实跳过；渲染了就必须在场（原严格断言）
    if (s3form?.skipped) {
      c.expect('（未选中包——场景运行面未渲染详情入口，入口断言诚实跳过）', true, '')
    } else {
      // NIT-1 补断言：disabledEmpty 此前只探测未消费——未选 A 列 run 的诚实禁用必须真锁定
      c.expect('未选 A 列 run → 详情入口诚实禁用（假入口不留）',
        s3form?.disabledEmpty === true, JSON.stringify(s3form ?? {}))
    }
    if (s3?.skipped) {
      c.expect(`（金标判定诚实跳过：${s3.skipped}——入口验证到禁用闸为止，不伪造判定）`, true, '')
    } else {
      c.expect('金标判定入口在场（详情抽屉内 golden-judge-form + 判定按钮）', s3?.hasGoldenLabel === true, JSON.stringify(s3 ?? {}).slice(0, 300))
      c.expect('选 A 列 run 后详情入口启用 → 抽屉打开（golden-judge-form 可见）且可关闭',
        s3?.openerEnabled === true && s3?.formVisible === true && s3?.drawerClosed === true,
        JSON.stringify({ openerEnabled: s3?.openerEnabled, formVisible: s3?.formVisible, drawerClosed: s3?.drawerClosed }))
      c.expect('填金标后判定按钮启用（必填闸成对：空禁用/满可用；署名=宿主身份无输入框）',
        s3?.enabled === true && (s3?.byNote ?? 0) > 0, JSON.stringify(s3 ?? {}))
      c.expect('判定回执上墙（golden-judge-out：判定词 + sha256 金标指纹）',
        (s3?.outCount ?? 0) > 0 && String(s3?.outText ?? '').includes('sha256='), String(s3?.outText ?? '').slice(0, 300))
      c.expect('判定回执明示人审口径（判定不作认定）', String(s3?.outText ?? '').includes('须人工复核'), '')
      c.expect('判定词在判定词表内（answered/cannot_answer 或幂等 already-judged）',
        /answered|cannot_answer|already-judged/.test(String(s3?.outText ?? '')), '')
      // 金标读取审计署名 = 宿主身份（host:* fail-closed，不收自称/冒名）：golden-access.jsonl 核验
      let accessBy = null
      try {
        const rows = readFileSync(join(workbenchWorkspaceRoot(), 'evals', 'golden-access.jsonl'), 'utf8')
          .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
        const hit = [...rows].reverse().find((r) => r.goldenId === (env.goldenId ?? ''))
        accessBy = hit?.by ?? null
      } catch { /* 读取失败如实 null */ }
      c.expect('金标读取审计署名 = 宿主身份（host:*，不收自称/冒名）',
        typeof accessBy === 'string' && accessBy.startsWith('host:'), String(accessBy))
      // 禁语红线覆盖金标面（详情抽屉打开态全文，含 golden-judge-out 判定回执）
      c.expect('金标面（详情抽屉）无禁语', scanForbidden(String(s3?.drawerText ?? '')).length === 0, scanForbidden(String(s3?.drawerText ?? '')).join(','))
    }
    // 红线无条件（NIT-2 更名如实：s3form 跳过时未入金标面，text1 是当前面全文——
    // 断言扫的始终是 bodyText 全文，名字不再冒充「金标面」专属）
    c.expect('金标面/当前面无禁语（未入金标面时为当前面全文）', scanForbidden(text1).length === 0, scanForbidden(text1).join(','))

    const s4 = await c.step('用户切「建模」→ 清单视图，核对元素认证徽章并打开盖章小表单', async () => {
      // 空态守卫：未选中包 → 建模面不渲染元素清单（诚实跳过，不冒充「无可盖章元素」）
      if (sel?.picked !== true) return { skipped: '未选中包——建模面未渲染元素清单（诚实跳过）', cn: 0, badgeCount: 0 }
      const r = await c.program(`
        await page.getByRole('button', { name: /建模/ }).first().click()
        await page.waitForTimeout(1500)
        const listView = page.getByRole('button', { name: /清单视图/ })
        if (await listView.count()) { await listView.first().click(); await page.waitForTimeout(2000) }
        // ⑧ 元素认证徽章（三态）：已认证·认证人 / 认证失效 / 未认证——wire 单点口径逐元素上墙
        const badgeCount = await page.getByText(/已认证|未认证|认证失效/).count()
        const cert = page.locator('[data-e2e="certify"]')
        const cn = await cert.count()
        if (cn === 0) return { skipped: '当前包无可盖章元素（对象/评分类元素缺席）', cn, badgeCount }
        const firstDisabled = await cert.first().isDisabled()
        if (firstDisabled) return { cn, badgeCount, firstDisabled, readOnly: true }
        // DRAFT 包：盖章按钮可用——开表单验「署名必填」闸；确认前取消（零写库）
        await cert.first().click()
        await page.waitForTimeout(500)
        const form = page.locator('[data-e2e="certify-form"]')
        await form.waitFor({ timeout: 5000 })
        const confirm = page.locator('[data-e2e="certify-confirm"]')
        const disabledEmpty = await confirm.isDisabled()
        const inputs = form.locator('input')
        await inputs.nth(0).fill('e2e 验收主持人')
        const enabledAfterSign = !(await confirm.isDisabled())
        await form.getByRole('button', { name: '取消', exact: true }).click()
        await page.waitForTimeout(400)
        const gone = (await form.count()) === 0
        return { cn, badgeCount, firstDisabled, readOnly: false, disabledEmpty, enabledAfterSign, gone }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('certify-form')
      return r
    })

    const s4b = await c.step('用户在清单视图点「删除」→ 确认框含元素标识与影响提示 → 取消零写入', async () => {
      if (s4?.skipped || s4?.readOnly === true || sel?.picked !== true) {
        return { skipped: '建模清单不可写/未选包——删除确认面诚实跳过' }
      }
      const r = await c.program(`
        const del = page.getByRole('button', { name: '删除', exact: true })
        const dn = await del.count()
        if (dn === 0) return { skipped: '清单未见删除按钮' }
        await del.first().click()
        await page.waitForTimeout(400)
        const dlg = page.locator('.ow-confirm[role="alertdialog"]')
        const msg = (await dlg.first().innerText().catch(() => '')) || ''
        const cancel = dlg.getByRole('button', { name: '取消', exact: true })
        if (await cancel.count()) await cancel.first().click()
        await page.waitForTimeout(300)
        return { dn, msg: msg.slice(0, 400), gone: (await dlg.count()) === 0 }
      `, { fatal: true, timeoutMs: 30000 })
      await c.shot('delete-confirm')
      return r
    })
    if (s4b?.skipped) {
      c.expect(`（删除确认面诚实跳过：${s4b.skipped}）`, true, '')
    } else {
      c.expect('删除确认框含元素标识与影响提示（标题「确认删除 ID？」+ 影响 + 「名」）',
        typeof s4b?.msg === 'string' && /确认删除「.+」（\S+）？/.test(s4b.msg) && s4b.msg.includes('影响：'),
        String(s4b?.msg ?? '').slice(0, 300))
      c.expect('取消删除不落库（确认框收起）', s4b?.gone === true, JSON.stringify(s4b ?? {}))
    }

    const s5 = await c.step('用户切「场景运行」选 A/B 两轮对比，核对评测槽与证据态列', async () => {
      const r = await c.program(`
        await page.getByRole('button', { name: /场景运行/ }).first().click()
        await page.waitForTimeout(1200)
        const radiosA = page.locator('input[name="onto-run-a"]')
        const radiosB = page.locator('input[name="onto-run-b"]')
        const n = await radiosA.count()
        if (n < 2) return { skipped: '运行记录不足两轮，无法对比', n }
        await radiosA.first().click()
        await radiosB.nth(1).click()
        await page.waitForTimeout(300)
        const btn = page.getByRole('button', { name: '对比两轮', exact: true })
        await btn.first().click()
        await page.waitForTimeout(2500)
        const diffEval = page.locator('[data-e2e="diff-eval"]')
        const diffEvalCount = await diffEval.count()
        const diffText = diffEvalCount > 0 ? await diffEval.first().innerText() : ''
        return { n, diffEvalCount, diffText: String(diffText).slice(0, 300) }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('run-diff')
      return r
    })

    const text2 = await bodyText(c)
    // 空态守卫：徽章严格断言只在建模清单真实渲染（非跳过）的分支执行——
    // 「无可盖章元素/未选包」时随元素一并诚实跳过（不删除断言，只归位到有状态分支）
    if (s4?.skipped) {
      c.expect(`（元素盖章面诚实跳过：${s4.skipped}——不伪造盖章面；徽章断言随元素缺席一并跳过）`, true, '')
    } else if (s4?.readOnly === true) {
      c.expect('元素认证徽章上墙（三态：已认证·人 / 认证失效 / 未认证）',
        (s4?.badgeCount ?? 0) > 0, JSON.stringify({ badgeCount: s4?.badgeCount ?? 0 }))
      c.expect('ISSUED 只读口径在盖章面兑现（盖章按钮诚实禁用，不给越权入口）',
        s4.firstDisabled === true, JSON.stringify(s4 ?? {}))
    } else {
      c.expect('元素认证徽章上墙（三态：已认证·人 / 认证失效 / 未认证）',
        (s4?.badgeCount ?? 0) > 0, JSON.stringify({ badgeCount: s4?.badgeCount ?? 0 }))
      c.expect('元素盖章入口在场（对象/评分类元素行带盖章按钮）', (s4?.cn ?? 0) > 0, JSON.stringify(s4 ?? {}))
      c.expect('盖章小表单打开且空署名「确认盖章」禁用（署名须人工，空署名不许盖）',
        s4?.disabledEmpty === true, JSON.stringify(s4 ?? {}))
      c.expect('填署名后确认按钮启用（必填闸成对）', s4?.enabledAfterSign === true, '')
      c.expect('取消不落库（表单收起，零写库——盖章留给人工）', s4?.gone === true, '')
    }
    if (s5?.skipped) {
      c.expect('（工作区运行记录不足两轮——对比面诚实跳过，不伪造对比）', true, '')
    } else {
      c.expect('两轮对比评测槽上墙（diff-eval：步数/Token/判定准确率或暂无数据，缺如 — 不补 0）',
        (s5?.diffEvalCount ?? 0) > 0 && /(步数|评测指标)/.test(String(s5?.diffText ?? '')), JSON.stringify(s5 ?? {}))
      c.expect('对比面六证据态对照上墙（证据态 A→B，缺席侧 —）', text2.includes('证据态'), text2.slice(-300))
    }
    // ── #9 审核计量 tab（真实交互：渲染 + 刷新重载 + 与 CLI 同源对照 + 零 JS 报错）──
    const s6 = await c.step('用户切「审核计量」tab：查看审核/认证/草案/质量计量，点「刷新」重载', async () => {
      const r = await c.program(`
        const errs = []
        page.on('pageerror', (e) => errs.push('pageerror: ' + (e && e.message ? e.message : String(e))))
        page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()) })
        await page.getByRole('button', { name: /审核计量/ }).first().click()
        await page.getByText('版本计量', { exact: true }).first().waitFor({ timeout: 15000 })
        const openSummary = async () => {
          const d = page.locator('[data-e2e="metrics-summary"]')
          if (await d.count()) {
            const el = d.first()
            if (!(await el.evaluate((x) => x.open))) await el.locator('summary').click()
            await page.waitForTimeout(200)
          }
        }
        await openSummary()
        const genOf = async () => page.evaluate(() => {
          const el = document.querySelector('[data-e2e="metrics-generated"]')
          return el ? String(el.getAttribute('title') || '') : ''
        })
        let t1 = ''
        let gen1 = null
        // 首屏生成时间轮询（≤10s）：展示为本地时间，title 保留 ISO 原值
        for (let i = 0; i < 34 && gen1 === null; i++) {
          await page.waitForTimeout(300)
          t1 = await page.locator('body').innerText()
          const g = await genOf()
          gen1 = g !== '' ? g : null
        }
        await page.getByRole('button', { name: '刷新', exact: true }).first().click()
        await page.waitForTimeout(500)
        await openSummary()
        let t2 = ''
        let gen2 = null
        // 刷新后轮询生成时间相对 gen1 变化（≤10s，替代固定等待）
        for (let i = 0; i < 34; i++) {
          await page.waitForTimeout(300)
          t2 = await page.locator('body').innerText()
          const g = await genOf()
          gen2 = g !== '' ? g : null
          if (gen2 !== null && (gen1 === null || gen2 !== gen1)) break
        }
        return { gen1, gen2, errs, text: t2 || t1 }
      `, { fatal: true, timeoutMs: 90000 })
      await c.shot('metrics-tab')
      return r
    })
    if (s6?.skipped) {
      c.expect(`（审核计量面诚实跳过：${s6.skipped}）`, true, '')
    } else {
      const mt = String(s6?.text ?? '')
      c.expect('审核计量 tab 渲染关键区块（统计口径 v1 + 摘要 + 版本计量 + 草案人审 + 口径缺口）',
        ['审核计量', '统计口径 v1', '摘要', '版本计量', '草案人审', '口径缺口'].every((x) => mt.includes(x)),
        mt.slice(0, 300))
      c.expect(
        `审核计量 CLI 同源对照可用（core/dist/cli.js review-metrics）且 summary 行逐行一致（${cliSummaryLines} 行，同数据目录）`,
        cliMetrics !== null && Array.isArray(cliMetrics.summary) && cliMetrics.summary.every((line) => mt.includes(line)),
        cliMetrics === null
          ? (cliMetricsError || 'cliMetrics=null')
          : cliMetrics.summary.filter((line) => !mt.includes(line)).join(' | ').slice(0, 300),
      )
      c.expect(
        `审核计量 totals 与 CLI 口径一致（包数 ${cliTotals?.packages ?? '—'}/版本数 ${cliTotals?.versions ?? '—'}/签发条目 ${cliTotals?.issueEntries ?? '—'}/草案 total ${cliTotals?.drafts?.total ?? '—'}）`,
        cliTotals !== null
          && mt.includes('包数: ' + cliTotals.packages)
          && mt.includes('版本数: ' + cliTotals.versions)
          && mt.includes('签发条目: ' + cliTotals.issueEntries)
          && mt.includes('草案合计 ' + cliTotals.drafts?.total),
        cliTotals === null
          ? (cliMetricsError || 'cliMetrics=null')
          : `pkgs=${cliTotals.packages} vers=${cliTotals.versions} issueEntries=${cliTotals.issueEntries} drafts=${cliTotals.drafts?.total}`,
      )
      c.expect(
        `点「刷新」可重载（生成时间 ${s6?.gen1 ?? '—'}→${s6?.gen2 ?? '—'}，面板仍渲染）`,
        typeof s6?.gen1 === 'string' && typeof s6?.gen2 === 'string' && s6.gen1 !== s6.gen2,
        JSON.stringify({ gen1: s6?.gen1, gen2: s6?.gen2 }),
      )
      c.expect('审核计量面零 JS 报错（pageerror + console.error）', (s6?.errs ?? []).length === 0, JSON.stringify((s6?.errs ?? []).slice(0, 3)))
      c.expect('审核计量面无禁语', scanForbidden(mt).length === 0, scanForbidden(mt).join(','))
    }

    // ── T1 接入 tab 探查区块（真实交互：选 wst-ops → 粘贴快照样本 → 映射建议；只读）──
    // 合法空工作区判据（S2 已取得的包列表结果）：picked=false && selectable=0 && emptyRow>0 && listErr=0。
    // 仅此形态允许「options 为空」诚实跳过；已知有包（selectable>0）而 options 6s 超时仍空 → 判红（挂起/未加载）。
    const knownPackageCount = Number(sel?.selectable ?? 0)
    const knownEmptyWorkspace = sel !== undefined && sel.picked === false && knownPackageCount === 0
      && (sel.listErr ?? 0) === 0 && (sel.emptyRow ?? 0) > 0
    const s7 = await c.step('用户切「接入」→ 选 wst-ops 包 → 粘贴快照 JSON → 点「映射建议」查看探查建议/属性覆盖', async () => {
      if (snapSample === null) return { skipped: '缺 examples/campus-waste-api-snapshot.json 夹具' }
      const r = await c.program(`
        const known = ${JSON.stringify({ packageCount: knownPackageCount, emptyWorkspace: knownEmptyWorkspace })}
        const errs = []
        page.on('pageerror', (e) => errs.push('pageerror: ' + (e && e.message ? e.message : String(e))))
        page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()) })
        const alertTexts = async () => page.evaluate(() => Array.from(document.querySelectorAll('[role="alert"]'))
          .map((el) => String(el.innerText || el.textContent || '').trim())
          .filter((t) => t !== ''))
        const alertsBaseline = new Set(await alertTexts())
        const newAlerts = async () => (await alertTexts()).filter((t) => !alertsBaseline.has(t))
        await page.getByRole('button', { name: /接入/ }).first().click()
        const sels = page.locator('select.ow-sel')
        let selCount = 0
        let opts = []
        for (let i = 0; i < 20; i++) {
          selCount = await sels.count()
          if (selCount >= 1) {
            opts = await sels.nth(0).locator('option').evaluateAll((os) => os.map((o) => o.value))
            if (opts.length > 0) break
          }
          if ((await newAlerts()).length > 0) break
          await page.waitForTimeout(300)
        }
        selCount = await sels.count()
        if (selCount < 1) {
          return { error: '接入面板未渲染选包下拉（select.ow-sel 数量 ' + selCount + '）', alerts: await newAlerts(), errs }
        }
        const alertsBeforePick = await newAlerts()
        if (alertsBeforePick.length > 0) {
          return { error: '接入面板选包前出现错误横幅：' + alertsBeforePick.join(' | '), opts, errs }
        }
        if (opts.length === 0) {
          if (known.emptyWorkspace) {
            return { skipped: 'profile 工作区无 wst-ops 版本（合法空工作区：S2 确认 0 个可选包，options 为空）' }
          }
          return { error: '接入面板选包 options 6s 超时仍为空（S2 已知可选包 ' + known.packageCount + ' 个，疑似 ontoWorkspace.listVersions 挂起/未加载）', alerts: alertsBeforePick, errs }
        }
        const wstOpts = opts.filter((v) => /^wst-ops@/.test(v))
        if (wstOpts.length === 0) {
          return { skipped: 'profile 工作区无 wst-ops 版本（' + opts.slice(0, 3).join(',') + '…）' }
        }
        const seedPick = 'wst-ops@1.2.0'
        const pick = wstOpts.includes(seedPick)
          ? seedPick
          : wstOpts.slice().sort((a, b) => {
              const pa = a.split('@')[1].split('.').map((n) => Number(n) || 0)
              const pb = b.split('@')[1].split('.').map((n) => Number(n) || 0)
              for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
                const d = (pb[i] || 0) - (pa[i] || 0)
                if (d !== 0) return d
              }
              return 0
            })[0]
        const srcBefore = await page.evaluate(() => {
          const s = document.querySelectorAll('select.ow-sel')
          if (s.length < 2) return { opts: [], val: '' }
          return { opts: Array.from(s[1].options).map((o) => o.value), val: s[1].value }
        })
        await sels.nth(0).selectOption(pick)
        let srcReady = false
        for (let i = 0; i < 30 && !srcReady; i++) {
          await page.waitForTimeout(300)
          if ((await newAlerts()).length > 0) break
          srcReady = await page.evaluate(() => { const s = document.querySelectorAll('select.ow-sel'); return s.length >= 2 && Array.from(s[1].options).some((o) => o.value === 'SRC-WST-CORE') })
        }
        const alertsAfterPick = await newAlerts()
        if (alertsAfterPick.length > 0) {
          return { error: '接入面板选包后出现错误横幅（apiSources 加载失败）：' + alertsAfterPick.join(' | '), pick, errs }
        }
        if (!srcReady) {
          const srcState = await page.evaluate(() => {
            const s = document.querySelectorAll('select.ow-sel')
            if (s.length < 2) return { opts: [], val: '' }
            return { opts: Array.from(s[1].options).map((o) => o.value), val: s[1].value }
          })
          // 判据（9s 超时后无错误横幅）：
          // 1) options 为空 → 判红（ontoModel.load 挂起/未加载；该包本就零 apiSources 时 UI 同样为空且无 loaded 标记，
          //    无法证明已加载，按超时判红——不伪装「确实无源」诚实跳过）；
          // 2) 与选包前 options/当前值完全相同 → 判红（尚未加载新包，仍为旧包/空态，疑似挂起）；
          // 3) 当前值缺失/不在 options/非 SRC-WST-* 源 → 判红（当前值非 wst 源）；
          // 4) 仅 options 非空、已刷新变化且当前值为 wst 源、确无 SRC-WST-CORE → 诚实跳过。
          if (srcState.opts.length === 0) {
            return { error: '已选中 ' + pick + ' 后 9s 超时：apiSources 下拉 options 为空（疑似 ontoModel.load 挂起/未加载）', pick, errs }
          }
          const sameAsBefore = srcState.opts.length === srcBefore.opts.length
            && srcState.opts.every((v, i) => v === srcBefore.opts[i])
            && srcState.val === srcBefore.val
          if (sameAsBefore) {
            return { error: '已选中 ' + pick + ' 后 9s 超时：apiSources 下拉与选包前相同（疑似 ontoModel.load 挂起/未刷新，当前值 ' + (srcState.val || '(空)') + '）', pick, errs }
          }
          if (!srcState.val || !srcState.opts.includes(srcState.val) || !srcState.val.startsWith('SRC-WST-')) {
            return { error: '已选中 ' + pick + ' 后 9s 超时：apiSources 当前值非 wst 源（value=' + (srcState.val || '(空)') + '，options=' + srcState.opts.slice(0, 3).join(',') + '）', pick, errs }
          }
          return { skipped: '已选中 ' + pick + '、无错误横幅，apiSources 已加载且非空但无 SRC-WST-CORE（当前值 ' + srcState.val + '，选项：' + srcState.opts.slice(0, 3).join(',') + '）', pick }
        }
        await page.waitForTimeout(300)
        const snap = ${JSON.stringify(snapSample)}
        await page.locator('textarea.ow-textarea').first().fill(JSON.stringify(snap))
        await page.waitForTimeout(300)
        await page.getByRole('button', { name: '映射建议', exact: true }).first().click()
        await page.getByText('探查建议 / 属性覆盖', { exact: true }).first().waitFor({ timeout: 15000 })
        await page.waitForTimeout(600)
        const text = await page.locator('body').innerText()
        return { pick, errs, text }
      `, { fatal: true, timeoutMs: 90000 })
      await c.shot('source-explore')
      return r
    })
    if (s7?.error) {
      c.expect(`接入探查面失败（错误横幅/面板未渲染不跳过）：${s7.error}`, false, JSON.stringify(s7))
    } else if (s7?.skipped) {
      c.expect(`（接入探查面诚实跳过：${s7.skipped}）`, true, '')
    } else {
      const st = String(s7?.text ?? '')
      const picked = s7?.pick ?? '—'
      c.expect(`探查建议 / 属性覆盖区块渲染（选中 ${picked}：取数来源 data:inline + 覆盖表 OBJ-WST-BIN 8/8/0、OBJ-WST-ROUTE 4/4/0）`,
        st.includes('探查建议 / 属性覆盖') && st.includes('取数来源: 内联样本数据') && st.includes('OBJ-WST-BIN') && st.includes('OBJ-WST-ROUTE')
        && st.includes('8 / 8 / 0') && st.includes('4 / 4 / 0'),
        st.slice(0, 300))
      c.expect(`探查口径提示上墙（选中 ${picked}：既有映射不重复建议 bins/routes + 未匹配 dumps + 空样本 alerts）`,
        st.includes('已由既有对象源映射覆盖的集合（未重复建议）：bins, routes') && st.includes('未匹配到对象类型的集合：dumps')
        && st.includes('空样本集合（无样本行或行内无字段，未出建议）：alerts'),
        st.slice(-400))
      c.expect('接入探查面零 JS 报错（pageerror + console.error）', (s7?.errs ?? []).length === 0, JSON.stringify((s7?.errs ?? []).slice(0, 3)))
      c.expect('接入探查面无禁语', scanForbidden(st).length === 0, scanForbidden(st).join(','))
    }

    const s8 = await c.step('用户切到 ISSUED 包（wst-ops@1.2.0）→ 建模只读提示 + 画布白话图例（只读）', async () => {
      const r = await c.program(`
        const sel = page.locator('select[data-e2e="pkg-ctx-select"]')
        const opts = await sel.locator('option').evaluateAll((os) => os.map((o) => o.value))
        if (!opts.includes('wst-ops@1.2.0')) return { skipped: '工作区无 wst-ops@1.2.0（合法空工作区）' }
        await sel.selectOption('wst-ops@1.2.0')
        await page.waitForTimeout(600)
        await page.getByRole('button', { name: /建模/ }).first().click()
        let nodes = 0
        for (let i = 0; i < 20; i++) {
          await page.waitForTimeout(500)
          nodes = await page.locator('.ogc-node').count()
          if (nodes > 0) break
        }
        const adv = page.locator('details[data-e2e="edge-legend-adv"]')
        if (await adv.count()) {
          const el = adv.first()
          if (!(await el.evaluate((x) => x.open))) await el.locator('summary').click()
          await page.waitForTimeout(200)
        }
        const body = await page.locator('body').innerText()
        return { nodes, body: body.slice(0, 4000) }
      `, { fatal: true, timeoutMs: 60000 })
      await c.shot('issued-readonly-canvas')
      return r
    })
    if (s8?.skipped) {
      c.expect(`（ISSUED 只读面诚实跳过：${s8.skipped}）`, true, '')
    } else {
      c.expect('已签发只读提示上墙（已签发只读 · 修改需复制新版本 + 禁用入口说明）',
        String(s8?.body ?? '').includes('已签发只读') && String(s8?.body ?? '').includes('已禁用'),
        String(s8?.body ?? '').slice(0, 300))
      c.expect('画布与白话图例渲染（图谱节点 > 0 + 简洁图例 + 折叠边类型白话可展开）',
        Number(s8?.nodes ?? 0) > 0 && String(s8?.body ?? '').includes('图例：O1=对象/关系') && String(s8?.body ?? '').includes('anchor=行为锚定对象'),
        JSON.stringify({ nodes: s8?.nodes }))
      c.expect('ISSUED 只读面无禁语', scanForbidden(String(s8?.body ?? '')).length === 0, scanForbidden(String(s8?.body ?? '')).join(','))
    }

    c.expect('治理面无禁语', scanForbidden(text2).length === 0, scanForbidden(text2).join(','))
  },
}
