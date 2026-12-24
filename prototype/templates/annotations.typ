// PaperLink 批注文档模板。
#set page(paper: "a4", margin: (x: 2.15cm, top: 1.9cm, bottom: 1.85cm), numbering: "1")
#set text(font: ("Times New Roman", "FangSong"), size: 10.5pt, lang: "zh", region: "cn", fill: rgb("#172524"))
#set par(leading: 0.8em, spacing: 0.8em)
#let report-title(title, count) = block(sticky: true, below: 1.2em)[
  #text(font: ("Times New Roman", "SimHei"), size: 10pt, weight: "bold", fill: rgb("#35635E"))[批注文档]
  #v(0.35em)
  #text(font: ("Times New Roman", "SimHei"), size: 19pt, weight: "bold")[#title]
  #v(0.4em)
  #text(size: 10pt, fill: rgb("#526560"))[#count 条批注]
  #v(0.45em)
  #line(length: 100%, stroke: 0.8pt + rgb("#A7BDB7"))
]
#show heading: it => block(sticky: true, above: 0.9em, below: 0.55em)[
  #text(font: ("Times New Roman", "SimHei"), size: if it.level == 1 { 13pt } else { 11pt }, fill: rgb("#244C48"), weight: "bold")[#it.body]
]
