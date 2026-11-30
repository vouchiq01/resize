/*
 * Stretch Print: resize images to an exact print size by stretching (never cropping),
 * lay out as many copies as fit on a sheet, and download a print-ready PDF.
 * Everything runs in the browser.
 */
(function () {
  'use strict';

  const DPI = 300;           // resolution the images are rendered at inside the PDF
  const JPEG_QUALITY = 0.95;
  const PT_PER_MM = 72 / 25.4;
  const MARK_OFFSET = 1.5;   // mm between a cut mark and the card edge
  const MARK_LEN = 10;       // max cut-mark length, mm

  const PAPERS = {
    A3: { label: 'A3 (297 × 420 mm)', size: [297, 420] },
    A4: { label: 'A4 (210 × 297 mm)', size: [210, 297] },
    A5: { label: 'A5 (148 × 210 mm)', size: [148, 210] },
    Letter: { label: 'Letter (8.5 × 11 in)', size: [215.9, 279.4] },
    Legal: { label: 'Legal (8.5 × 14 in)', size: [215.9, 355.6] },
  };

  const PRESETS = [
    { label: '10 × 18 cm', w: 10, h: 18, unit: 'cm' },
    { label: 'A6 · 10.5 × 14.8 cm', w: 10.5, h: 14.8, unit: 'cm' },
    { label: '4 × 6 in', w: 4, h: 6, unit: 'in' },
    { label: '5 × 7 in', w: 5, h: 7, unit: 'in' },
    { label: 'Business card · 9 × 5.5 cm', w: 9, h: 5.5, unit: 'cm' },
    { label: 'Square · 5 × 5 cm', w: 5, h: 5, unit: 'cm' },
  ];

  const UNIT_MM = { mm: 1, cm: 10, in: 25.4 };

  const $ = (id) => document.getElementById(id);
  const el = {
    file: $('file'), drop: $('drop'), thumbs: $('thumbs'),
    w: $('w'), h: $('h'), unit: $('unit'), swap: $('swap'), presets: $('presets'),
    paper: $('paper'), orient: $('orient'), copies: $('copies'), gap: $('gap'), margin: $('margin'), marks: $('marks'),
    info: $('info'), make: $('make'),
    canvas: $('canvas'), stage: $('stage'), pager: $('pager'), prev: $('prev'), next: $('next'), pageLabel: $('pageLabel'),
  };

  const state = {
    images: [],   // { id, name, img: HTMLImageElement, url, width, height }
    page: 0,
  };
  let nextId = 1;

  // ---------- settings ----------

  function readSettings() {
    const unit = el.unit.value;
    const n = (input) => parseFloat(String(input.value).replace(',', '.'));
    const copiesRaw = el.copies.value.trim();
    return {
      widthMm: n(el.w) * UNIT_MM[unit],
      heightMm: n(el.h) * UNIT_MM[unit],
      unit,
      paper: el.paper.value,
      orient: el.orient.value,
      copies: copiesRaw === '' ? null : Math.max(1, Math.floor(n(el.copies))),
      gapMm: Math.max(0, n(el.gap) || 0),
      marginMm: Math.max(0, n(el.margin) || 0),
      marks: el.marks.checked,
    };
  }

  function planLayout(s) {
    if (!(s.widthMm > 0) || !(s.heightMm > 0)) throw new Error('Enter a width and height above 0.');
    const [pw, ph] = PAPERS[s.paper].size;
    const options = [];
    if (s.orient !== 'landscape') options.push(['portrait', pw, ph]);
    if (s.orient !== 'portrait') options.push(['landscape', ph, pw]);

    const fit = (len, card) =>
      Math.max(0, Math.floor((len - 2 * s.marginMm + s.gapMm) / (card + s.gapMm) + 1e-9));

    let best = null;
    for (const [orientation, w, h] of options) {
      const cols = fit(w, s.widthMm);
      const rows = fit(h, s.heightMm);
      if (!best || cols * rows > best.cols * best.rows) best = { orientation, pageW: w, pageH: h, cols, rows };
    }
    if (best.cols * best.rows === 0) {
      throw new Error(`${fmt(s.widthMm / 10)} × ${fmt(s.heightMm / 10)} cm does not fit on ${s.paper}` +
        `${s.orient === 'auto' ? '' : ' ' + s.orient}. Try a bigger paper or a smaller size.`);
    }
    const gridW = best.cols * s.widthMm + (best.cols - 1) * s.gapMm;
    const gridH = best.rows * s.heightMm + (best.rows - 1) * s.gapMm;
    best.left = (best.pageW - gridW) / 2;
    best.top = (best.pageH - gridH) / 2;
    best.perPage = best.cols * best.rows;
    best.positions = [];
    for (let r = 0; r < best.rows; r++) {
      for (let c = 0; c < best.cols; c++) {
        best.positions.push([best.left + c * (s.widthMm + s.gapMm), best.top + r * (s.heightMm + s.gapMm)]);
      }
    }
    return best;
  }

  /** Which image goes in each slot, split into pages. */
  function planPages(s, lay, imageCount) {
    if (imageCount === 0) return [[]];
    const copies = s.copies ?? (imageCount === 1 ? lay.perPage : 1);
    const slots = [];
    for (let i = 0; i < imageCount; i++) for (let k = 0; k < copies; k++) slots.push(i);
    const pages = [];
    for (let i = 0; i < slots.length; i += lay.perPage) pages.push(slots.slice(i, i + lay.perPage));
    return pages;
  }

  /** Cut-mark line segments [x1, y1, x2, y2] in mm (top-left origin) for a page using `used` slots. */
  function cutMarks(s, lay, used) {
    if (!s.marks || used === 0) return [];
    const colsUsed = Math.min(used, lay.cols);
    const rowsUsed = Math.ceil(used / lay.cols);
    const gl = lay.left, gt = lay.top;
    const gr = gl + colsUsed * s.widthMm + (colsUsed - 1) * s.gapMm;
    const gb = gt + rowsUsed * s.heightMm + (rowsUsed - 1) * s.gapMm;
    const xs = new Set(), ys = new Set();
    for (let c = 0; c < colsUsed; c++) { const x = gl + c * (s.widthMm + s.gapMm); xs.add(x); xs.add(x + s.widthMm); }
    for (let r = 0; r < rowsUsed; r++) { const y = gt + r * (s.heightMm + s.gapMm); ys.add(y); ys.add(y + s.heightMm); }

    const topLen = Math.min(MARK_LEN, gt - MARK_OFFSET);
    const botLen = Math.min(MARK_LEN, lay.pageH - gb - MARK_OFFSET);
    const leftLen = Math.min(MARK_LEN, gl - MARK_OFFSET);
    const rightLen = Math.min(MARK_LEN, lay.pageW - gr - MARK_OFFSET);
    const segs = [];
    for (const x of xs) {
      if (topLen > 0.5) segs.push([x, gt - MARK_OFFSET - topLen, x, gt - MARK_OFFSET]);
      if (botLen > 0.5) segs.push([x, gb + MARK_OFFSET, x, gb + MARK_OFFSET + botLen]);
    }
    for (const y of ys) {
      if (leftLen > 0.5) segs.push([gl - MARK_OFFSET - leftLen, y, gl - MARK_OFFSET, y]);
      if (rightLen > 0.5) segs.push([gr + MARK_OFFSET, y, gr + MARK_OFFSET + rightLen, y]);
    }
    return segs;
  }

  // ---------- images ----------

  async function addFiles(files) {
    const list = Array.from(files).filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|tiff?)$/i.test(f.name));
    for (const file of list) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
      } catch {
        URL.revokeObjectURL(url);
        alert(`Could not open "${file.name}". Try saving it as PNG or JPG.`);
        continue;
      }
      state.images.push({ id: nextId++, name: file.name, img, url, width: img.naturalWidth, height: img.naturalHeight });
    }
    renderThumbs();
    update();
  }

  function removeImage(id) {
    const i = state.images.findIndex((x) => x.id === id);
    if (i >= 0) { URL.revokeObjectURL(state.images[i].url); state.images.splice(i, 1); }
    renderThumbs();
    update();
  }

  function renderThumbs() {
    let s = null;
    try { s = readSettings(); } catch { /* ignore */ }
    el.thumbs.innerHTML = '';
    for (const im of state.images) {
      const li = document.createElement('li');
      const thumb = document.createElement('img');
      thumb.src = im.url; thumb.alt = '';
      const meta = document.createElement('div');
      meta.className = 'meta';
      const name = document.createElement('div');
      name.className = 'name'; name.textContent = im.name; name.title = im.name;
      const dim = document.createElement('div');
      dim.className = 'dim'; dim.textContent = describeImage(im, s);
      meta.append(name, dim);
      const rm = document.createElement('button');
      rm.type = 'button'; rm.textContent = '×'; rm.title = 'Remove'; rm.setAttribute('aria-label', `Remove ${im.name}`);
      rm.addEventListener('click', () => removeImage(im.id));
      li.append(thumb, meta, rm);
      el.thumbs.append(li);
    }
  }

  function describeImage(im, s) {
    let text = `${im.width} × ${im.height} px`;
    if (!s || !(s.widthMm > 0) || !(s.heightMm > 0)) return text;
    const imgAspect = im.width / im.height;
    const target = s.widthMm / s.heightMm;
    const diff = target / imgAspect;
    if (diff > 1.01) text += ` · stretched ${Math.round((diff - 1) * 100)}% wider`;
    else if (diff < 0.99) text += ` · stretched ${Math.round((1 / diff - 1) * 100)}% taller`;
    const dpi = Math.min(im.width / (s.widthMm / 25.4), im.height / (s.heightMm / 25.4));
    if (dpi < 150) text += ` · low resolution (~${Math.round(dpi)} dpi), may print soft`;
    return text;
  }

  // ---------- preview ----------

  function update() {
    saveSettings();
    let s, lay;
    try {
      s = readSettings();
      lay = planLayout(s);
    } catch (e) {
      el.info.textContent = e.message;
      el.info.classList.add('error');
      el.make.disabled = true;
      el.pager.hidden = true;
      drawEmpty();
      return;
    }
    const pages = planPages(s, lay, state.images.length);
    state.page = Math.min(state.page, pages.length - 1);
    const cards = pages.reduce((n, p) => n + p.length, 0);

    el.info.classList.remove('error');
    el.info.textContent =
      `${lay.perPage} per ${s.paper} sheet (${lay.cols} across × ${lay.rows} down, ${lay.orientation})` +
      (state.images.length ? ` · ${cards} card${cards === 1 ? '' : 's'} on ${pages.length} page${pages.length === 1 ? '' : 's'}` : '');
    el.make.disabled = state.images.length === 0;
    el.make.textContent = state.images.length ? 'Download PDF' : 'Add an image to start';

    el.pager.hidden = pages.length <= 1;
    el.pageLabel.textContent = `Page ${state.page + 1} of ${pages.length}`;
    el.prev.disabled = state.page === 0;
    el.next.disabled = state.page >= pages.length - 1;

    drawPage(s, lay, pages[state.page]);
  }

  function setupCanvas(pageW, pageH) {
    const box = el.stage.getBoundingClientRect();
    const availW = Math.max(100, box.width - 36), availH = Math.max(100, box.height - 36);
    const scale = Math.min(availW / pageW, availH / pageH);
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.round(pageW * scale), cssH = Math.round(pageH * scale);
    el.canvas.style.width = cssW + 'px';
    el.canvas.style.height = cssH + 'px';
    el.canvas.width = Math.round(cssW * dpr);
    el.canvas.height = Math.round(cssH * dpr);
    const ctx = el.canvas.getContext('2d');
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0); // draw in mm
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, pageW, pageH);
    return { ctx, scale: scale * dpr };
  }

  function drawPage(s, lay, slots) {
    const { ctx, scale } = setupCanvas(lay.pageW, lay.pageH);
    ctx.imageSmoothingQuality = 'high';
    lay.positions.forEach(([x, y], i) => {
      const imgIndex = slots[i];
      if (imgIndex === undefined) {
        if (state.images.length === 0) { // show empty layout before an image is added
          ctx.fillStyle = '#f2f4f7';
          ctx.fillRect(x, y, s.widthMm, s.heightMm);
          ctx.setLineDash([2, 1.5]);
          ctx.strokeStyle = '#98a2b3';
          ctx.lineWidth = 1 / scale * 1.5;
          ctx.strokeRect(x, y, s.widthMm, s.heightMm);
          ctx.setLineDash([]);
        }
        return;
      }
      ctx.drawImage(state.images[imgIndex].img, x, y, s.widthMm, s.heightMm); // stretched, never cropped
    });
    const used = state.images.length ? slots.length : lay.perPage;
    ctx.strokeStyle = '#999';
    ctx.lineWidth = Math.max(0.2, 1 / scale);
    for (const [x1, y1, x2, y2] of cutMarks(s, lay, used)) {
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    }
  }

  function drawEmpty() {
    const [pw, ph] = PAPERS[el.paper.value].size;
    setupCanvas(pw, ph);
  }

  // ---------- PDF ----------

  async function renderJpeg(img, wPx, hPx) {
    const c = document.createElement('canvas');
    c.width = wPx; c.height = hPx;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';               // transparent areas print white
    ctx.fillRect(0, 0, wPx, hPx);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, wPx, hPx);   // stretch to exact size, no crop
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', JPEG_QUALITY));
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function buildPdf() {
    const s = readSettings();
    const lay = planLayout(s);
    const pages = planPages(s, lay, state.images.length);
    const wPx = Math.round(s.widthMm / 25.4 * DPI);
    const hPx = Math.round(s.heightMm / 25.4 * DPI);

    const images = [];
    for (let i = 0; i < state.images.length; i++) {
      images.push({ name: `Im${i}`, width: wPx, height: hPx, jpeg: await renderJpeg(state.images[i].img, wPx, hPx) });
    }

    const N = MiniPdf.num;
    const pageHPt = lay.pageH * PT_PER_MM;
    const pdfPages = pages.map((slots) => {
      let content = '';
      slots.forEach((imgIndex, i) => {
        const [x, y] = lay.positions[i];
        const w = s.widthMm * PT_PER_MM, h = s.heightMm * PT_PER_MM;
        const px = x * PT_PER_MM, py = pageHPt - (y + s.heightMm) * PT_PER_MM;
        content += `q ${N(w)} 0 0 ${N(h)} ${N(px)} ${N(py)} cm /Im${imgIndex} Do Q\n`;
      });
      const marks = cutMarks(s, lay, slots.length);
      if (marks.length) {
        content += 'q 0.6 G 0.5 w\n';
        for (const [x1, y1, x2, y2] of marks) {
          content += `${N(x1 * PT_PER_MM)} ${N(pageHPt - y1 * PT_PER_MM)} m ${N(x2 * PT_PER_MM)} ${N(pageHPt - y2 * PT_PER_MM)} l S\n`;
        }
        content += 'Q\n';
      }
      return { width: lay.pageW * PT_PER_MM, height: pageHPt, content };
    });

    const base = (state.images[0]?.name || 'print').replace(/\.[^.]+$/, '');
    const filename = `${base}_${fmt(parseFloat(el.w.value))}x${fmt(parseFloat(el.h.value))}${s.unit}_${s.paper}.pdf`;
    const blob = MiniPdf.build({ images, pages: pdfPages, title: filename.replace(/\.pdf$/, '') });
    return { blob, filename, pages: pdfPages.length, layout: lay, settings: s };
  }

  async function download() {
    if (!state.images.length) return;
    const label = el.make.textContent;
    el.make.disabled = true;
    el.make.textContent = 'Making PDF…';
    try {
      const { blob, filename } = await buildPdf();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    } catch (e) {
      alert('Could not make the PDF: ' + e.message);
    } finally {
      el.make.disabled = false;
      el.make.textContent = label;
    }
  }

  // ---------- helpers ----------

  function fmt(v) { return String(Math.round(v * 100) / 100); }

  const STORE_KEY = 'stretch-print-settings';
  const SAVED_FIELDS = ['w', 'h', 'unit', 'paper', 'orient', 'copies', 'gap', 'margin'];
  function saveSettings() {
    try {
      const data = Object.fromEntries(SAVED_FIELDS.map((k) => [k, el[k].value]));
      data.marks = el.marks.checked;
      localStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch { /* storage may be blocked */ }
  }
  function loadSettings() {
    try {
      const data = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (!data) return;
      for (const k of SAVED_FIELDS) if (data[k] !== undefined) el[k].value = data[k];
      if (typeof data.marks === 'boolean') el.marks.checked = data.marks;
    } catch { /* ignore */ }
  }

  // ---------- wiring ----------

  for (const [key, p] of Object.entries(PAPERS)) el.paper.add(new Option(p.label, key, key === 'A4', key === 'A4'));
  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = p.label;
    b.addEventListener('click', () => { el.w.value = p.w; el.h.value = p.h; el.unit.value = p.unit; renderThumbs(); update(); });
    el.presets.append(b);
  }
  loadSettings();

  ['w', 'h', 'unit', 'paper', 'orient', 'copies', 'gap', 'margin', 'marks'].forEach((k) => {
    el[k].addEventListener('input', () => { if (k === 'w' || k === 'h' || k === 'unit') renderThumbs(); update(); });
  });
  el.swap.addEventListener('click', () => { [el.w.value, el.h.value] = [el.h.value, el.w.value]; renderThumbs(); update(); });
  el.file.addEventListener('change', () => { addFiles(el.file.files); el.file.value = ''; });
  el.make.addEventListener('click', download);
  el.prev.addEventListener('click', () => { state.page--; update(); });
  el.next.addEventListener('click', () => { state.page++; update(); });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; el.drop.classList.add('over'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; el.drop.classList.remove('over'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; el.drop.classList.remove('over');
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });
  window.addEventListener('paste', (e) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) addFiles(files);
  });
  new ResizeObserver(() => update()).observe(el.stage);

  update();

  // Exposed for testing in the browser console.
  window.StretchPrint = { addFiles, buildPdf, planLayout, readSettings, state };
})();
