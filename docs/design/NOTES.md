# dsh-onto workbench · 方案 2 画布优先（对齐 OBM 实现模式，数据层仍 O1/O2/O3）

- Prototype: `workbench-canvas-prototype.html`
- Preview: http://127.0.0.1:8765/workbench-canvas-prototype.html
- **In product**: `workbench/src/client.ts` GraphWorkbench（已落地，非仅原型）
- Date: 2026-11-10
- Direction: canvas-first studio + OBM patterns, **without** adopting OBM six-model data structure

## Locked decisions

1. **主模型仍是 O1 / O2 / O3**（含关系作为 O1 关联 / 图谱边）。
2. **事件、报表不是主模型层**，是派生展现：来自运行留痕与派生物投影；手改 → `DERIVED_DRIFT`。
3. OBM 参考的是**实现模式**，不是数据 schema：
   - 门禁状态板（质量分 / 错误 / 派生 / 待审）贴在画布旁
   - 结构化检视器（禁裸 JSON）
   - 图谱为主表面，清单为次
   - 草案虚线 + 内嵌 ✓/✕

## Product implementation (GraphWorkbench)

- 顶栏 chip：`主模型 O1/O2/O3 · 事件/报表=派生`
- 画布旁 **状态板**：质量分 / 校验错误 / 派生门禁 / 待审草案 / 需人审运行 + 执行校验/派生
- **派生展现** 开关：运行留痕投影 + O1/O2/O3 计数，非可编辑主模型
- 图例增加「派生展现」

验证：`pnpm run build` + `node --check` + `dump-config 2/2` + Tabbit 冒烟（状态板与派生面板可见）。

## Non-goals

- 不把 OBM 的六 YAML / 骨架分片流程直接塞进 dsh-onto 包格式
- 不把事件/报表升格为可编辑主模型元素
