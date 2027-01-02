# scripts/attic —— 一次性 smoke 脚本归档

- **归档日期**：2026-12-30（B5 批次，分支 `chore/harness-04-typert`）
- **口径**：历史一次性演示/验收脚本，非 verify/CI/E2E 链路。
- **恢复方式**：需要时直接把文件移回 `scripts/`（`mv scripts/attic/<file>.js scripts/`）即可，无代码依赖需同步改。

## 归档范围与依据

本目录 **92 个 `.js`**，全部为当年浏览器冒烟/演示脚本（f1/f2 系列、t1–t4 批次、tabbit-*、smoke-*）。
归档前逐个查引用，确认在以下位置 **零命中**：

- `scripts/verify-serial.mjs` 步骤表、`.github/workflows/ci.yml`；
- `tests/browser-e2e/`（`run.mjs` 及 journeys/lib）、`core/backend/runtime/apps/*/tests`；
- AGENTS.md / README / docs 跑法指引、各包 `package.json` scripts；
- `scripts/` 内其他文件的互相引用（脚本自身也无 `require`/`import`/`scripts/…` 路径引用）。

即：任何一条被上述链路引用的脚本都**不**进本目录（宁多留不误移）。

## 入库状态（重要）

这批文件**从未入库**：`.gitignore` 的 `scripts/*.js`（2026-12-22 拍板「一次性/评测演示脚本不入库」）
自始覆盖它们，`git log --all -- 'scripts/*.js'` 为空。因此：

1. 无法 `git mv`（无历史可保），本次为文件系统 `mv` 归档；
2. 移入子目录后锚定规则 `scripts/*.js` 不再覆盖，故补 `scripts/attic/*.js` 保持不入库；
   这也使 `format-check.mjs`（扫 tracked + untracked-not-ignored）不扫本目录，无需排除表；
3. 脚本内含历史 `http://127.0.0.1:3080/?token=<宿主会话 token>` 字面值，不宜入库。

## 清单（92）

- `f1-*`（12）：f1-allow / f1-answer / f1-card / f1-chain-ui / f1-export / f1-final-check /
  f1-final / f1-obs / f1-poll / f1-send / f1-send2 / f1-switch
- `f2-*`（5）：f2-canary / f2-canary2 / f2-canary3 / f2-canary-diag / f2-obs
- `smoke-*`（8）：smoke-fields / smoke-new-session / smoke-open / smoke-panel / smoke-poll /
  smoke-run / smoke-scenario / smoke-send
- `t1-*`（9）：t1-smoke-compare / exec / exec2 / open / reacq / rerun / run / runs / tabs
- `t2-*`（23）：t2-smoke-ask / btns / deny / menu / menu2 / menu3 / new / new2 / obs / obs2 /
  obs3 / obs4 / obs5 / p2 / p3 / reload / retry / retry2 / send / send2 / tree / ws / ws2
- `t3-*`（5）：t3-smoke-open / probe1 / probe1b / probe2 / probe3
- `t4-*`（7）：t4-smoke-act / act2 / act3 / allow / obs / replay / sandbox
- `tabbit-*`（23）：tabbit-approve / approve2 / audit / confirm / confirm2 / flush /
  new-session / nl-data / nl-open / nl-poll / nl-send / obs / open / open2 / open3 /
  poll / poll2 / poll3 / resume / send-verify / send / send2 / type

同批未移入（有引用或非 `.js` 系列，保守保留于 `scripts/`）：`eval-orchestrate.ps1`
（`runtime/src/eval-collect.ts` 声明为消费端）、`setup-*.ps1` / `ensure-expert-presets.ps1` /
`expert-presets.json` / `preset-plugins.standard.yaml`（README/docs/各包 deploy 引用）、
`m-tax-seed-release.mjs` / `m4-seed-aml-release.mjs`（README 与 `m5-fix-replay.mjs` 引用）、
`noise-mutate.mjs`（negative-transfer 测试与 README 引用）、`smoke-prep.mjs` /
`create-campus-waste.mjs` / `adapt-campus-waste-api.mjs`（docs/compose 引用）等。
