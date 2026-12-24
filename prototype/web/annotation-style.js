export const annotationColors = {
  amber: ['黄色', '#eab137'],
  mint: ['绿色', '#4fb08b'],
  blue: ['蓝色', '#639ee8'],
  rose: ['粉色', '#e8819d'],
  red: ['红色', '#e46b6b'],
  purple: ['紫色', '#ad83dd'],
  orange: ['橙色', '#dc883a'],
  rainbow: ['斜纹', '#d6a437'],
};

export const annotationTags = {
  highlight: { red: '核心idea', mint: '疑问', blue: '领域名词', purple: '英文词汇', rainbow: '我的评论' },
  underline: { red: '关键论述', orange: '2级论述', amber: '三级论述' },
};

export function annotationTag(kind, color) {
  return Object.hasOwn(annotationTags, kind) && Object.hasOwn(annotationTags[kind], color)
    ? annotationTags[kind][color] : '';
}

export function validAnnotationStyle(kind, color) {
  if (kind === 'note') return color === 'amber';
  return ['highlight', 'underline'].includes(kind) && Object.hasOwn(annotationColors, color) &&
    (color !== 'rainbow' || kind === 'highlight');
}
