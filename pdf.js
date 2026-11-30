/*
 * Tiny PDF writer for Stretch Print.
 * Places JPEG images at exact sizes (in PDF points) and draws thin cut-mark lines.
 * No dependencies; output is a standard PDF 1.4 Blob.
 *
 * MiniPdf.build({
 *   images: [{ name: 'Im0', width: px, height: px, jpeg: Uint8Array }],
 *   pages:  [{ width: pt, height: pt, content: 'PDF content stream text' }],
 * }) -> Blob
 */
(function (global) {
  'use strict';
  const enc = new TextEncoder();

  function build({ images, pages, title }) {
    const chunks = [];
    const offsets = [];
    let offset = 0;

    const push = (data) => {
      const bytes = typeof data === 'string' ? enc.encode(data) : data;
      chunks.push(bytes);
      offset += bytes.length;
    };
    const startObj = (num) => { offsets[num] = offset; push(`${num} 0 obj\n`); };
    const endObj = () => push('\nendobj\n');

    // Object numbers: 1 catalog, 2 pages tree, 3 info, then images, then (page, content) pairs
    const imgStart = 4;
    const pageStart = imgStart + images.length;
    const pageNums = pages.map((_, i) => pageStart + i * 2);
    const total = pageStart + pages.length * 2 - 1;

    push('%PDF-1.4\n%âãÏÓ\n');

    startObj(1); push('<< /Type /Catalog /Pages 2 0 R >>'); endObj();
    startObj(2);
    push(`<< /Type /Pages /Count ${pages.length} /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] >>`);
    endObj();
    startObj(3);
    push(`<< /Producer (Stretch Print) /Title (${pdfText(title || 'Stretch Print')}) >>`);
    endObj();

    images.forEach((img, i) => {
      startObj(imgStart + i);
      push(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
           `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.jpeg.length} >>\nstream\n`);
      push(img.jpeg);
      push('\nendstream');
      endObj();
    });

    const xobjects = images.map((img, i) => `/${img.name} ${imgStart + i} 0 R`).join(' ');
    pages.forEach((page, i) => {
      const pageNum = pageNums[i];
      const contentNum = pageNum + 1;
      startObj(pageNum);
      push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] ` +
           `/Resources << /XObject << ${xobjects} >> >> /Contents ${contentNum} 0 R >>`);
      endObj();
      const content = enc.encode(page.content);
      startObj(contentNum);
      push(`<< /Length ${content.length} >>\nstream\n`);
      push(content);
      push('\nendstream');
      endObj();
    });

    const xrefAt = offset;
    let xref = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
    for (let n = 1; n <= total; n++) xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
    push(xref);
    push(`trailer\n<< /Size ${total + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);

    return new Blob(chunks, { type: 'application/pdf' });
  }

  function num(v) {
    return (Math.round(v * 1000) / 1000).toString();
  }

  function pdfText(s) {
    return String(s).replace(/[^\x20-\x7e]/g, '').replace(/([\\()])/g, '\\$1');
  }

  global.MiniPdf = { build, num };
})(window);
