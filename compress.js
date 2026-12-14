/*
 * Compress & Convert: bring PDFs and images under a size limit and convert between formats.
 * Everything runs in the browser.
 *
 * Quality is given up only as far as the limit forces it:
 *   images: untouched → high quality → lower quality → fewer pixels
 *   PDFs:   untouched → lossless re-save → recompress the images inside → turn pages into pictures
 */
(function () {
  'use strict';

  const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  const PDFLIB_HASH = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';
  const PDFJS_BASE ='https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/';

  const Q_HIGH = 0.92;            // no visible difference from the source
  const Q_FLOOR = 0.72;           // below this, shrinking the pixels looks better than lowering quality
  const Q_RESIZED = 0.8;
  const Q_NO_LIMIT = 0.85;
  const MAX_PIXELS = 40e6;        // larger canvases fail in many browsers
  const PDF_IMAGE_DPI = 200;      // PDF page → picture

  // Ordered from best looking to smallest.
  const EMBEDDED_LEVELS = [
    { q: 0.88, side: 3500 }, { q: 0.82, side: 2500 }, { q: 0.75, side: 2000 },
    { q: 0.68, side: 1600 }, { q: 0.6, side: 1300 }, { q: 0.5, side: 1000 },
  ];
  const RASTER_LEVELS = [
    { dpi: 200, q: 0.85 }, { dpi: 170, q: 0.78 }, { dpi: 150, q: 0.72 }, { dpi: 130, q: 0.65 },
    { dpi: 110, q: 0.6 }, { dpi: 96, q: 0.5 }, { dpi: 72, q: 0.45 }, { dpi: 60, q: 0.35 },
  ];

  const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf' };

  class Cancelled extends Error {}

  // ---------- small helpers ----------

  const toBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
  const stem = (name) => name.replace(/\.[^.]+$/, '') || 'file';

  function fmtSize(n) {
    if (n < 1000) return `${n} B`;
    if (n < 999500) return `${Math.round(n / 1000)} KB`;
    return `${(n / 1e6).toFixed(n < 9.995e6 ? 2 : 1)} MB`;
  }

  function kindOf(file) {
    const name = file.name.toLowerCase();
    if (file.type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (file.type === 'image/jpeg' || /\.jpe?g$/.test(name)) return 'jpg';
    if (file.type === 'image/png' || name.endsWith('.png')) return 'png';
    if (file.type === 'image/webp' || name.endsWith('.webp')) return 'webp';
    if (file.type.startsWith('image/') || /\.(gif|bmp|avif|svg|heic|heif|tiff?)$/.test(name)) return 'image';
    return null;
  }

  // ---------- canvas ----------

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /** Draw `source` at w × h. Large reductions go in halving steps so fine text stays readable. */
  function draw(source, sw, sh, w, h, background) {
    let cur = source, cw = sw, ch = sh;
    while (cw > w * 2 && ch > h * 2) {
      const step = makeCanvas(cw / 2, ch / 2);
      const sctx = step.getContext('2d');
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(cur, 0, 0, step.width, step.height);
      cur = step; cw = step.width; ch = step.height;
    }
    const out = makeCanvas(w, h);
    const ctx = out.getContext('2d');
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, out.width, out.height); }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, 0, 0, out.width, out.height);
    return out;
  }

  function encode(canvas, format, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error('The image is too large for this browser.'));
        else if (blob.type !== MIME[format]) reject(new Error(`This browser cannot save ${format.toUpperCase()}. Choose another format.`));
        else resolve(blob);
      }, MIME[format], quality);
    });
  }

  // ---------- image → image of a given format, under a limit ----------

  const NO_MIN = { w: 0, h: 0 };
  const meets = (pic, min) => pic.width >= min.w && pic.height >= min.h;

  /**
   * pic: { source, width, height } (anything drawImage accepts).
   * min: smallest width and height allowed in pixels; a smaller picture is enlarged.
   * Returns { blob, width, height, quality, scale, fits }.
   */
  async function fitImage(pic, format, limit, check, min = NO_MIN) {
    const minScale = Math.max(min.w / pic.width, min.h / pic.height);
    if (minScale * minScale * pic.width * pic.height > MAX_PIXELS) {
      throw new Error('That minimum size is too large for this picture.');
    }
    const base = Math.max(minScale, Math.min(1, Math.sqrt(MAX_PIXELS / (pic.width * pic.height))));
    const background = format === 'jpg' ? '#fff' : null;

    let cache = null;
    const canvasAt = (scale) => {
      if (cache?.scale !== scale) {
        // The max() stops rounding from leaving a side one pixel short of the minimum.
        const w = Math.max(min.w, Math.round(pic.width * scale)), h = Math.max(min.h, Math.round(pic.height * scale));
        cache = { scale, canvas: draw(pic.source, pic.width, pic.height, w, h, background) };
      }
      return cache.canvas;
    };
    const attempt = async (scale, quality) => {
      check();
      const canvas = canvasAt(scale);
      const blob = await encode(canvas, format, quality);
      return { blob, width: canvas.width, height: canvas.height, quality, scale, fits: !limit || blob.size <= limit };
    };

    const lossy = format !== 'png';
    const first = await attempt(base, lossy ? (limit ? Q_HIGH : Q_NO_LIMIT) : undefined);
    if (first.fits) return first;

    // 1. Same pixels, lower quality.
    if (lossy) {
      let best = await attempt(base, Q_FLOOR);
      if (best.fits) {
        let lo = Q_FLOOR, hi = Q_HIGH;
        for (let i = 0; i < 5; i++) {
          const mid = (lo + hi) / 2;
          const r = await attempt(base, mid);
          if (r.fits) { best = r; lo = mid; } else hi = mid;
        }
        return best;
      }
    }

    // 2. Fewer pixels: find the largest scale that fits.
    const quality = lossy ? Q_RESIZED : undefined;
    const floor = Math.max(minScale, Math.min(base, 200 / Math.max(pic.width, pic.height)));
    let lo = floor, hi = base, best = null;
    for (let i = 0; i < 8; i++) {
      const mid = (lo + hi) / 2;
      const r = await attempt(mid, quality);
      if (r.fits) { best = r; lo = mid; } else hi = mid;
      if (hi - lo < 0.01) break;
    }
    if (!best) {
      best = await attempt(floor, quality);
      if (best.fits || !lossy) return best;
      // Can't shrink any further, so the quality has to give.
      let smallest = await attempt(floor, 0.3);
      if (!smallest.fits) return smallest;
      let qlo = 0.3, qhi = Q_RESIZED;
      for (let i = 0; i < 5; i++) {
        const mid = (qlo + qhi) / 2;
        const r = await attempt(floor, mid);
        if (r.fits) { smallest = r; qlo = mid; } else qhi = mid;
      }
      return smallest;
    }

    // 3. Spend any spare room on quality.
    if (lossy) {
      let qlo = Q_RESIZED, qhi = Q_HIGH;
      for (let i = 0; i < 4; i++) {
        const mid = (qlo + qhi) / 2;
        const r = await attempt(best.scale, mid);
        if (r.fits) { best = r; qlo = mid; } else qhi = mid;
      }
    }
    return best;
  }

  function imageNotes(r, pic) {
    if (r.width > pic.width || r.height > pic.height) {
      return [`Enlarged ${pic.width} × ${pic.height} → ${r.width} × ${r.height} px. This adds no detail, so check the text is readable`];
    }
    if (r.width >= pic.width && r.height >= pic.height) {
      return r.quality === undefined ? ['Full resolution, lossless'] : ['Full resolution kept'];
    }
    return [`Resized ${pic.width} × ${pic.height} → ${r.width} × ${r.height} px to fit`];
  }

  async function loadImage(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      URL.revokeObjectURL(url);
      throw new Error('This browser cannot open this image type. Save it as JPG or PNG first.');
    }
    const pic = { source: img, width: img.naturalWidth || 1600, height: img.naturalHeight || 1600, url };
    return pic;
  }

  function hasTransparency(pic) {
    const s = Math.min(1, 512 / Math.max(pic.width, pic.height));
    const c = draw(pic.source, pic.width, pic.height, pic.width * s, pic.height * s);
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
    return false;
  }

  // ---------- JPEG → PDF without re-encoding ----------

  /** Size, colour channels and EXIF rotation of a JPEG, or null if it can't be read. */
  function jpegInfo(b) {
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    let orientation = 1;
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78) { // "Ex"if
        const t = i + 10;
        const le = b[t] === 0x49;
        const u16 = (p) => (le ? b[p] | (b[p + 1] << 8) : (b[p] << 8) | b[p + 1]);
        const u32 = (p) => (le ? u16(p) + u16(p + 2) * 65536 : u16(p) * 65536 + u16(p + 2));
        const ifd = t + u32(t + 4);
        for (let n = 0; n < u16(ifd); n++) {
          const entry = ifd + 2 + n * 12;
          if (u16(entry) === 0x0112) orientation = u16(entry + 8);
        }
      }
      if (marker >= 0xc0 && marker <= 0xc2) {
        return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8], channels: b[i + 9], orientation };
      }
      i += 2 + len;
    }
    return null;
  }

  /** pages: [{ jpeg, width, height, ptWidth, ptHeight }] → PDF Blob */
  function picturesToPdf(pages, title) {
    const N = MiniPdf.num;
    return MiniPdf.build({
      title,
      images: pages.map((p, i) => ({ name: `Im${i}`, width: p.width, height: p.height, jpeg: p.jpeg })),
      pages: pages.map((p, i) => ({
        width: p.ptWidth, height: p.ptHeight,
        content: `q ${N(p.ptWidth)} 0 0 ${N(p.ptHeight)} 0 0 cm /Im${i} Do Q\n`,
      })),
    });
  }

  /** One image on one page, the long side as long as an A4 sheet. */
  const imagePage = (jpeg, width, height) => {
    const k = 842 / Math.max(width, height);
    return { jpeg, width, height, ptWidth: width * k, ptHeight: height * k };
  };

  async function imageToPdf(file, kind, pic, limit, check, min) {
    if (kind === 'jpg' && meets(pic, min)) {
      const bytes = await toBytes(file);
      const info = jpegInfo(bytes);
      if (info && info.channels === 3 && info.orientation === 1) {
        const blob = picturesToPdf([imagePage(bytes, info.width, info.height)], stem(file.name));
        if (!limit || blob.size <= limit) return { blob, notes: ['Original picture placed in the PDF unchanged'], fits: true };
      }
    }
    const r = await fitImage(pic, 'jpg', limit && limit - 1500, check, min); // leave room for the PDF wrapper
    const blob = picturesToPdf([imagePage(await toBytes(r.blob), r.width, r.height)], stem(file.name));
    return { blob, notes: imageNotes(r, pic), fits: !limit || blob.size <= limit };
  }

  // ---------- PDF libraries (loaded on first use) ----------

  let pdfLibPromise = null, pdfJsPromise = null;

  function loadPdfLib() {
    pdfLibPromise ||= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PDFLIB_URL;
      s.integrity = PDFLIB_HASH;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(window.PDFLib);
      s.onerror = () => { pdfLibPromise = null; s.remove(); reject(new Error('Could not load the PDF tools. Check your internet connection.')); };
      document.head.append(s);
    });
    return pdfLibPromise;
  }

  function loadPdfJs() {
    pdfJsPromise ||= import(PDFJS_BASE + 'legacy/build/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_BASE + 'legacy/build/pdf.worker.min.mjs';
      return lib;
    }, () => { pdfJsPromise = null; throw new Error('Could not load the PDF tools. Check your internet connection.'); });
    return pdfJsPromise;
  }

  async function openPdf(bytes) {
    const lib = await loadPdfJs();
    const task = lib.getDocument({
      data: bytes.slice(), // PDF.js takes ownership of the buffer
      cMapUrl: PDFJS_BASE + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: PDFJS_BASE + 'standard_fonts/',
      isEvalSupported: false,
    });
    try {
      return await task.promise;
    } catch (e) {
      if (e?.name === 'PasswordException') throw new Error('This PDF is password-protected. Remove the password first.');
      throw new Error('This PDF could not be opened. It may be damaged.');
    }
  }

  /** Render one page; returns the canvas and the page size in points. */
  async function renderPage(doc, number, dpi) {
    const page = await doc.getPage(number);
    const at1 = page.getViewport({ scale: 1 });
    const scale = Math.min(dpi / 72, Math.sqrt(16e6 / (at1.width * at1.height)));
    const viewport = page.getViewport({ scale });
    const canvas = makeCanvas(viewport.width, viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, background: '#fff' }).promise;
    page.cleanup();
    return { canvas, ptWidth: at1.width, ptHeight: at1.height };
  }

  // ---------- recompress the images inside a PDF (text stays text) ----------

  /** Undo the PNG row filters that PDF calls "Predictor" 10–15. */
  function unfilter(data, width, height, channels) {
    const stride = width * channels;
    if (data.length < (stride + 1) * height) return null;
    const out = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      const type = data[y * (stride + 1)];
      const src = y * (stride + 1) + 1, dst = y * stride;
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? out[dst + x - channels] : 0;
        const b = y ? out[dst + x - stride] : 0;
        const c = y && x >= channels ? out[dst + x - stride - channels] : 0;
        let add = 0;
        if (type === 1) add = a;
        else if (type === 2) add = b;
        else if (type === 3) add = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        out[dst + x] = data[src + x] + add;
      }
    }
    return out;
  }

  /** Turn an image XObject into something drawable, or null if it isn't safe to re-encode. */
  async function decodeXObject(PDFLib, stream) {
    const { PDFName, PDFArray } = PDFLib;
    const d = stream.dict;
    const get = (key) => d.lookup(PDFName.of(key));
    const width = get('Width')?.asNumber(), height = get('Height')?.asNumber();
    if (!width || !height || width * height > MAX_PIXELS) return null;
    if (String(get('ImageMask')) === 'true' || get('Decode') || get('Mask')) return null;
    if (get('SMask')?.dict?.lookup(PDFName.of('Matte'))) return null;

    let channels = 0;
    const cs = get('ColorSpace');
    if (cs === PDFName.of('DeviceRGB')) channels = 3;
    else if (cs === PDFName.of('DeviceGray')) channels = 1;
    else if (cs instanceof PDFArray) {
      const family = cs.lookup(0);
      if (family === PDFName.of('ICCBased')) channels = cs.lookup(1).dict.lookup(PDFName.of('N')).asNumber();
      else if (family === PDFName.of('CalRGB')) channels = 3;
      else if (family === PDFName.of('CalGray')) channels = 1;
    }
    if (channels !== 1 && channels !== 3) return null;

    let filter = get('Filter');
    if (filter instanceof PDFArray && filter.size() === 1) filter = filter.lookup(0);

    if (filter === PDFName.of('DCTDecode')) {
      const blob = new Blob([stream.contents], { type: 'image/jpeg' });
      return { source: await createImageBitmap(blob, { imageOrientation: 'none' }), width, height };
    }

    if (filter !== PDFName.of('FlateDecode') || get('BitsPerComponent')?.asNumber() !== 8) return null;
    let data = PDFLib.decodePDFRawStream(stream).decode();
    let parms = get('DecodeParms');
    if (parms instanceof PDFArray) parms = parms.lookup(0);
    const predictor = parms?.lookup?.(PDFName.of('Predictor'))?.asNumber() ?? 1;
    if (predictor >= 10) data = unfilter(data, width, height, channels);
    else if (predictor !== 1) return null;
    if (!data || data.length < width * height * channels) return null;

    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < width * height; i++, j += channels) {
      rgba[i * 4] = data[j];
      rgba[i * 4 + 1] = data[channels === 3 ? j + 1 : j];
      rgba[i * 4 + 2] = data[channels === 3 ? j + 2 : j];
      rgba[i * 4 + 3] = 255;
    }
    const canvas = makeCanvas(width, height);
    canvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
    return { source: canvas, width, height };
  }

  /** Re-save the PDF; with a level, also re-encode its images at that quality and size. */
  async function resavePdf(bytes, level, check) {
    const PDFLib = await loadPdfLib();
    const { PDFDocument, PDFName, PDFRawStream, PDFRef } = PDFLib;
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });

    if (level) {
      const images = doc.context.enumerateIndirectObjects().filter(([, obj]) =>
        obj instanceof PDFRawStream && obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image'));
      // Transparency masks must stay exactly as they are.
      const masks = new Set(images.map(([, obj]) => obj.dict.get(PDFName.of('SMask'))).filter((r) => r instanceof PDFRef));

      for (const [ref, stream] of images) {
        check();
        if (masks.has(ref) || stream.contents.length < 8000) continue;
        try {
          const pic = await decodeXObject(PDFLib, stream);
          if (!pic) continue;
          const s = Math.min(1, level.side / Math.max(pic.width, pic.height));
          const canvas = draw(pic.source, pic.width, pic.height, pic.width * s, pic.height * s, '#fff');
          const jpeg = await toBytes(await encode(canvas, 'jpg', level.q));
          pic.source.close?.();
          if (jpeg.length >= stream.contents.length) continue;
          const next = doc.context.stream(jpeg, {
            Type: 'XObject', Subtype: 'Image', Width: canvas.width, Height: canvas.height,
            ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode',
          });
          const smask = stream.dict.get(PDFName.of('SMask'));
          if (smask) next.dict.set(PDFName.of('SMask'), smask);
          doc.context.assign(ref, next);
        } catch (e) {
          if (e instanceof Cancelled) throw e;
          // An image we can't read is simply left alone.
        }
      }
    }
    return new Blob([await doc.save({ useObjectStreams: true })], { type: MIME.pdf });
  }

  /** Every page becomes a JPEG. Smallest option, but text can no longer be selected. */
  async function rasterPdf(doc, level, title, check) {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      check();
      const { canvas, ptWidth, ptHeight } = await renderPage(doc, n, level.dpi);
      const jpeg = await toBytes(await encode(canvas, 'jpg', level.q));
      pages.push({ jpeg, width: canvas.width, height: canvas.height, ptWidth, ptHeight });
    }
    return picturesToPdf(pages, title);
  }

  /** Binary search for the best-looking level that fits. Returns the smallest tried if none does. */
  async function bestLevel(levels, run, limit) {
    let lo = 0, hi = levels.length - 1, best = null, smallest = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const blob = await run(levels[mid]);
      const result = { blob, level: levels[mid], fits: blob.size <= limit };
      if (!smallest || blob.size < smallest.blob.size) smallest = result;
      if (result.fits) { best = result; hi = mid - 1; } else lo = mid + 1;
    }
    return best || smallest;
  }

  async function compressPdf(file, limit, check) {
    if (limit && file.size <= limit) return { blob: file, notes: ['Already under the limit, left untouched'], fits: true, untouched: true };
    const bytes = await toBytes(file);
    let smallest = { blob: file, notes: ['Already as small as it can get without losing quality'], untouched: true };
    const keep = (blob, notes) => { if (blob.size < smallest.blob.size) smallest = { blob, notes }; };
    const done = () => ({ ...smallest, fits: !limit || smallest.blob.size <= limit });

    // pdf-lib can't rewrite encrypted or slightly broken files; page pictures still work for those.
    let editable = true;
    try {
      keep(await resavePdf(bytes, null, check), ['Lossless: nothing was changed visually']);
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      editable = false;
    }
    if (limit && smallest.blob.size <= limit) return done();

    if (editable) {
      const run = (level) => resavePdf(bytes, level, check);
      const note = ['Pictures inside were recompressed; text is still sharp and selectable'];
      if (limit) keep((await bestLevel(EMBEDDED_LEVELS, run, limit)).blob, note);
      else keep(await run(EMBEDDED_LEVELS[0]), note);
    }
    if (!limit || smallest.blob.size <= limit) return done();

    const doc = await openPdf(bytes);
    try {
      const r = await bestLevel(RASTER_LEVELS, (level) => rasterPdf(doc, level, stem(file.name), check), limit);
      keep(r.blob, [`Pages saved as pictures at ${r.level.dpi} dpi to fit, so text can no longer be selected`]);
    } finally {
      await doc.destroy();
    }
    return done();
  }

  // ---------- one input file → one or more output files ----------

  /** Returns { outputs: [{ name, blob }], notes: string[], fits: boolean } */
  async function processFile(file, { limit, format, min = NO_MIN }, check = () => {}) {
    const kind = kindOf(file);
    if (!kind) throw new Error('This file type is not supported. Use a PDF or an image.');
    const name = stem(file.name);
    const single = (ext, r, changed) => ({
      outputs: [{ name: changed ? `${name}_compressed.${ext}` : file.name, blob: r.blob }],
      notes: r.notes, fits: r.fits,
    });

    if (kind === 'pdf') {
      if (format === 'auto' || format === 'pdf') {
        const r = await compressPdf(file, limit, check);
        return single('pdf', r, !r.untouched);
      }
      const doc = await openPdf(await toBytes(file));
      try {
        const outputs = [];
        let fits = true, resized = 0;
        for (let n = 1; n <= doc.numPages; n++) {
          check();
          // Render sharper where the minimum asks for it: better than enlarging afterwards.
          const at1 = (await doc.getPage(n)).getViewport({ scale: 1 });
          const dpi = Math.max(PDF_IMAGE_DPI, Math.ceil(72 * Math.max(min.w / at1.width, min.h / at1.height)));
          const { canvas } = await renderPage(doc, n, dpi);
          const r = await fitImage({ source: canvas, width: canvas.width, height: canvas.height }, format, limit, check, min);
          fits &&= r.fits;
          if (r.width < canvas.width) resized++;
          const suffix = doc.numPages > 1 ? `_page${String(n).padStart(String(doc.numPages).length, '0')}` : '';
          outputs.push({ name: `${name}${suffix}.${format}`, blob: r.blob });
        }
        const notes = [`${doc.numPages} page${doc.numPages === 1 ? '' : 's'} → ${format.toUpperCase()}`];
        if (resized) notes.push(`${resized} resized to fit the limit`);
        return { outputs, notes, fits };
      } finally {
        await doc.destroy();
      }
    }

    // Images. If nothing needs to change, hand back the very same file.
    const sameFormat = format === kind || (format === 'auto' && kind !== 'image');
    const hasMin = min.w > 0 || min.h > 0;
    const asIs = () => single(kind, { blob: file, notes: ['Already meets your settings, left untouched'], fits: true }, false);
    if (!hasMin && limit && file.size <= limit && sameFormat) return asIs();

    const pic = await loadImage(file);
    try {
      if (hasMin && sameFormat && meets(pic, min) && (!limit || file.size <= limit)) return asIs();
      if (format === 'pdf') return single('pdf', await imageToPdf(file, kind, pic, limit, check, min), true);

      let out = format;
      if (format === 'auto') {
        if (!limit && kind !== 'image') out = kind;
        else out = kind !== 'jpg' && hasTransparency(pic) ? 'webp' : 'jpg';
      }
      let r = await fitImage(pic, out, limit, check, min);
      const notes = imageNotes(r, pic);

      // Without a limit, never hand back something bigger than what came in.
      if (!limit && out === kind && meets(pic, min) && r.blob.size >= file.size) {
        return single(kind, { blob: file, notes: ['Already as small as it can get without losing quality'], fits: true }, false);
      }
      if (out !== kind) notes.push(`Converted to ${out.toUpperCase()}`);
      if (out === 'png' && r.width < pic.width) notes.push('Choose JPG or WEBP to keep more pixels');
      if (out === 'jpg' && kind !== 'jpg' && hasTransparency(pic)) notes.push('Transparent areas became white');
      return single(out, { blob: r.blob, notes, fits: r.fits }, true);
    } finally {
      URL.revokeObjectURL(pic.url);
    }
  }

  // ---------- ZIP (no compression: the files are already compressed) ----------

  const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function zip(files) {
    const enc = new TextEncoder();
    const used = new Set();
    const parts = [], central = [];
    let offset = 0;
    const record = (fields) => {
      const out = new DataView(new ArrayBuffer(fields.reduce((n, [size]) => n + size, 0)));
      let p = 0;
      for (const [size, value] of fields) {
        if (size === 2) out.setUint16(p, value, true); else out.setUint32(p, value, true);
        p += size;
      }
      return new Uint8Array(out.buffer);
    };

    for (const f of files) {
      let name = f.name;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = f.name.replace(/(\.[^.]*)?$/, ` (${i})$1`);
      used.add(name.toLowerCase());
      const bytes = await toBytes(f.blob);
      const label = enc.encode(name);
      // version, flags (UTF-8 names), method, time, date (1 Jan 1980), crc, sizes, name length
      const common = [[2, 20], [2, 0x800], [2, 0], [2, 0], [2, 33], [4, crc32(bytes)], [4, bytes.length], [4, bytes.length], [2, label.length], [2, 0]];
      const local = record([[4, 0x04034b50], ...common]);
      central.push(record([[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), label);
      parts.push(local, label, bytes);
      offset += local.length + label.length + bytes.length;
    }
    const size = central.reduce((n, p) => n + p.length, 0);
    const end = record([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  }

  // ---------- UI ----------

  const $ = (id) => document.getElementById(id);
  const el = {
    target: $('target'), custom: $('custom'), customField: $('customField'), format: $('format'),
    file: $('file'), drop: $('drop'), results: $('results'),
    minw: $('minw'), minh: $('minh'), idPreset: $('idPreset'),
    actions: $('actions'), summary: $('summary'), all: $('all'), clear: $('clear'),
  };

  const state = { items: [], generation: 0, running: false };

  function readSettings() {
    const v = el.target.value;
    let limit = null;
    if (v === 'custom') limit = Math.max(10, parseFloat(el.custom.value) || 300) * 1000;
    else if (v !== 'none') limit = Number(v);
    const px = (input) => Math.max(0, Math.floor(Number(input.value)) || 0);
    return { limit, format: el.format.value, min: { w: px(el.minw), h: px(el.minh) } };
  }

  function save(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }

  function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function renderItem(item) {
    const meta = node('div', 'meta');
    const name = node('div', 'name', item.file.name);
    name.title = item.file.name;
    meta.append(name);

    const actions = node('div', 'item-actions');
    const r = item.result;
    if (item.status === 'done') {
      const total = r.outputs.reduce((n, o) => n + o.blob.size, 0);
      const line = node('div', 'sizes');
      line.append(node('span', '', `${fmtSize(item.file.size)} → `), node('b', '', fmtSize(total)));
      const saved = Math.round((1 - total / item.file.size) * 100);
      if (saved >= 1) line.append(node('span', 'saved', ` ${saved}% smaller`));
      if (r.outputs.length > 1) line.append(node('span', '', ` in ${r.outputs.length} files`));
      meta.append(line, node('div', 'dim', r.notes.join(' · ')));
      if (!r.fits) meta.append(node('div', 'warn', 'Could not get under the limit. This is the smallest version.'));

      const get = node('button', 'get', r.outputs.length > 1 ? 'Download ZIP' : 'Download');
      get.type = 'button';
      get.addEventListener('click', async () => {
        if (r.outputs.length === 1) save(r.outputs[0].blob, r.outputs[0].name);
        else save(await zip(r.outputs), `${stem(item.file.name)}.zip`);
      });
      actions.append(get);
    } else {
      const text = { waiting: 'Waiting…', working: 'Working…', error: item.error }[item.status];
      meta.append(node('div', item.status === 'error' ? 'warn' : 'dim', `${fmtSize(item.file.size)} · ${text}`));
    }

    const rm = node('button', 'remove', '×');
    rm.type = 'button';
    rm.title = 'Remove';
    rm.setAttribute('aria-label', `Remove ${item.file.name}`);
    rm.addEventListener('click', () => {
      item.removed = true;
      state.items.splice(state.items.indexOf(item), 1);
      item.li.remove();
      renderActions();
    });
    actions.append(rm);
    item.li.replaceChildren(meta, actions);
  }

  function renderActions() {
    const items = state.items;
    el.actions.hidden = items.length === 0;
    const done = items.filter((i) => i.status === 'done');
    const busy = items.some((i) => i.status === 'waiting' || i.status === 'working');
    const before = done.reduce((n, i) => n + i.file.size, 0);
    const after = done.reduce((n, i) => n + i.result.outputs.reduce((m, o) => m + o.blob.size, 0), 0);
    el.summary.textContent = busy ? `Working… ${done.length} of ${items.length} ready`
      : done.length ? `${done.length} ready · ${fmtSize(before)} → ${fmtSize(after)}` : '';
    el.all.disabled = busy || done.length === 0;
  }

  async function work() {
    if (state.running) return;
    state.running = true;
    let item;
    while ((item = state.items.find((i) => i.status === 'waiting'))) {
      const generation = state.generation;
      const stale = () => item.removed || generation !== state.generation;
      const check = () => { if (stale()) throw new Cancelled(); };
      item.status = 'working';
      renderItem(item);
      renderActions();
      try {
        const result = await processFile(item.file, readSettings(), check);
        if (stale()) continue;
        item.result = result;
        item.status = 'done';
      } catch (e) {
        if (stale()) continue;
        console.error(e);
        item.error = e.message || 'Something went wrong.';
        item.status = 'error';
      }
      renderItem(item);
      renderActions();
    }
    state.running = false;
    renderActions();
  }

  function addFiles(files) {
    for (const file of Array.from(files)) {
      const item = { file, status: 'waiting', li: document.createElement('li') };
      state.items.push(item);
      el.results.append(item.li);
      renderItem(item);
    }
    renderActions();
    work();
  }

  function redo() {
    state.generation++;
    for (const item of state.items) {
      item.status = 'waiting';
      item.result = item.error = undefined;
      renderItem(item);
    }
    renderActions();
    work();
  }

  const STORE_KEY = 'compress-settings';
  function settingsChanged() {
    el.customField.hidden = el.target.value !== 'custom';
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ target: el.target.value, custom: el.custom.value, format: el.format.value }));
    } catch { /* storage may be blocked */ }
  }
  try {
    const data = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (data) for (const k of ['target', 'custom', 'format']) if (data[k]) el[k].value = data[k];
  } catch { /* ignore */ }
  el.customField.hidden = el.target.value !== 'custom';

  for (const control of [el.target, el.custom, el.format]) {
    control.addEventListener('change', () => { settingsChanged(); redo(); });
  }
  // The minimum size is not remembered: it belongs to one site's rule and would enlarge later files.
  for (const control of [el.minw, el.minh]) control.addEventListener('change', redo);
  el.idPreset.addEventListener('click', () => { el.minw.value = 1500; el.minh.value = 1000; redo(); });
  el.file.addEventListener('change', () => { addFiles(el.file.files); el.file.value = ''; });
  el.clear.addEventListener('click', () => {
    state.generation++;
    state.items = [];
    el.results.replaceChildren();
    renderActions();
  });
  el.all.addEventListener('click', async () => {
    const outputs = state.items.filter((i) => i.status === 'done').flatMap((i) => i.result.outputs);
    if (outputs.length === 1) save(outputs[0].blob, outputs[0].name);
    else if (outputs.length) save(await zip(outputs), 'compressed-files.zip');
  });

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

  // Exposed for testing in the browser console.
  window.Compressor = { addFiles, processFile, loadPdfLib, openPdf, zip, state };
})();
