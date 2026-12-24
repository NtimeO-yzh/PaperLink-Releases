# 标签类别下使用父子关系表示三级标签

本决策接续 ADR 0007。新版 `tag-options.csv` 使用 `id,parent_id,code,name`。类别（如 `A`）的父 ID 留空，一级至三级标签用父 ID 连接。编号供人阅读，文献仍用 `papers.csv` 的 `tag_ids` 保存标签 ID，因此调整编号或改名不会改变文献的选择。

应用兼容旧版 `id,category,group,value`，读取时将类别、分组和值按父子关系显示，旧选中值保留原 ID，原 CSV 可继续使用。需要为旧库增设第三级标签时，可将选项表转换为新版列，并保留已选值的原 ID。
