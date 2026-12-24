import EmbedPDF from '/embedpdf/embedpdf.js';

const picker = document.getElementById('files');
const error = document.getElementById('error');
try {
  const response = await fetch('/api/library');
  if (!response.ok) throw new Error('无法读取文献库');
  const { papers, resources } = await response.json();
  for (const resource of resources.filter(item => item.kind === 'pdf')) {
    const paper = papers.find(item => item.id === resource.paper_id);
    picker.add(new Option(paper?.title || resource.location, resource.id));
  }
  if (!picker.options.length) throw new Error('文献库里没有 PDF');
  const url = new URL(location.href);
  const requested = url.searchParams.get('pdf');
  if ([...picker.options].some(option => option.value === requested)) picker.value = requested;
  picker.addEventListener('change', () => {
    url.searchParams.set('pdf', picker.value);
    location.href = url.href;
  });
  EmbedPDF.init({
    type: 'container',
    target: document.getElementById('viewer'),
    src: '/api/files/' + encodeURIComponent(picker.value),
    wasmUrl: new URL('/embedpdf/pdfium.wasm', location.href).href,
    fonts: { ui: null, signature: null },
    fontFallback: null,
    stamp: { defaultLibrary: false },
  });
} catch (cause) {
  error.textContent = cause.message;
}
