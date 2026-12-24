# 用稳定 ID 关联三级标签

`tag-options.csv` 每行定义一个可选标签值，列为 `id,category,group,value`。文献的 `papers.csv` 中用 `tag_ids` 保存已选 ID，以 `|` 分隔。类别、分组或值的显示名可以在 Excel 中改动，选项 ID 保持稳定。旧版 `tags` 列保留自由标签。两份 CSV 均可用 Excel UTF-8 编辑并从应用手动重读。
