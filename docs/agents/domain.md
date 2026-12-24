# 领域文档协议

- **SSOT**：`GLOSSARY.md`（纯领域术语，零实现细节）+ `docs/adr/README.md`（ADR 触发域路由表）。
- **Trigger**：探索代码、命名/重命名符号、调整跨层边界、设计评审或 ADR 变更前。

## 执行步骤

1. 读取 `GLOSSARY.md`；代码与文档统一使用标准术语（Layer A），禁用 `_Avoid_` 别名；面向终端用户的界面文案（`apps/desktop/ui/**/i18n.ts` 与 `apps/desktop/ui/i18n/errors.ts`）遵循 `GLOSSARY.md` 的双层词汇约定采用 Layer B 通俗表达。
2. 经 `docs/adr/README.md` 按触发域定位并加载相关 ADR，强制遵守其不变量。
3. 出现 `GLOSSARY.md` 未收录的新领域概念时，先调用 `domain-modeling` 补入 `GLOSSARY.md`，再写入代码。
4. 方案与既有 ADR 冲突时，显式引用 ADR 编号与重评理由；先更新权威 ADR，再改代码。

## 完成标准

- 零新增 `_Avoid_` 别名。
- 零未记录的 ADR 偏离。
