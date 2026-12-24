// PaperLink 文献笔记模板。
#set page(paper: "a4", margin: (x: 2.4cm, top: 2.3cm, bottom: 2.2cm), numbering: "1")
#set text(font: ("Times New Roman", "FangSong"), size: 10.5pt, lang: "zh", region: "cn")
#set par(justify: true, leading: 0.95em, spacing: 1.55em, first-line-indent: (amount: 2em, all: false))
#set heading(numbering: "1.1")
#show heading: it => block(sticky: true, above: 1em, below: 0.9em)[
  #text(font: ("Times New Roman", "SimHei"), size: if it.level == 1 { 12pt } else { 10.6pt }, weight: "bold", fill: rgb("#1F3864"))[
    #if it.numbering != none [#context counter(heading).display(it.numbering)#h(0.55em)]#it.body
  ]
]
#let paperlink-note-title(body) = block(sticky: true, below: 1em)[
  #text(font: ("Times New Roman", "SimHei"), size: 14pt, weight: "bold")[#body]
  #v(0.35em)
  #line(length: 100%, stroke: 0.6pt + luma(150))
]
