export function includeTagAncestors(ids, options) {
  const parents = new Map(options.map(tag => [tag.id, tag.parent_id]));
  const selected = new Set(ids);
  for (const id of selected) {
    const parent = parents.get(id);
    if (parent && parents.has(parent)) selected.add(parent);
  }
  return selected;
}
