import { typstString } from './typst-string.js';

export function typstExcerpt(title, body, color = '#527D78') {
  return '#block(width: 100%, breakable: true, inset: (left: 10pt, right: 10pt, top: 7pt, bottom: 7pt), ' +
    'above: 0.65em, below: 0.65em, fill: rgb("#F7F9F9"), stroke: (left: 2pt + rgb(' + typstString(color) + ')))[\n' +
    '#set text(font: ("Times New Roman", "FangSong"), size: 10.5pt, lang: "zh", region: "cn")\n' +
    '#set par(leading: 0.75em, spacing: 0.55em, first-line-indent: 0pt)\n' +
    '#block(sticky: true)[#text(font: ("Times New Roman", "SimHei"), size: 10.6pt, weight: "bold", fill: rgb("#244C48"), ' +
    'text(' + typstString(title) + '))]\n\n' + body.trimEnd() + '\n]\n';
}
