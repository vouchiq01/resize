# Stretch Print

A web page that turns any image into a print-ready PDF at an **exact size**. The image is stretched to the width and height you set. It is never cropped and never padded. The page fits as many copies as possible on the sheet and adds cut marks.

Everything happens in the browser. Images are never uploaded anywhere.

## Features

- Drag and drop, click to choose, or paste images (PNG, JPG, WEBP, GIF, BMP…)
- Size in cm, mm or inches, with presets (10 × 18 cm, A6, 4 × 6 in, business card…)
- Paper sizes A3, A4, A5, Letter and Legal. Orientation can be auto (whichever fits more), portrait or landscape
- Copies per image: leave blank to fill the sheet. Extra pages are added if needed
- Adjustable gap between cards and edge margin, with optional cut marks
- Live preview of every page
- Tells you how much each image will be stretched, and warns if the resolution is too low for a sharp print
- Images are placed in the PDF at the exact size (300 DPI JPEG, quality 0.95)

## Compress & Convert

A second page (`compress.html`) that gets files under an upload limit: 100 KB, 200 KB, 500 KB, 1 MB, 2 MB, 5 MB or a custom size.

- Takes PDF, JPG, PNG, WEBP, GIF, BMP and other images the browser can open (only the first frame of an animation). Word, Excel and HEIC files are not supported
- Saves as PDF, JPG, PNG or WEBP. A PDF saved as pictures gives one file per page, downloadable as a ZIP
- A file that already meets the settings and needs no conversion is returned unchanged
- Optional minimum width and height in pixels, for sites that require one (such as 1500 × 1000 for an ID photo). Smaller pictures are enlarged evenly, which adds no detail. It applies to pictures, not to PDFs saved as PDF
- Images: quality is lowered only slightly first; resolution is reduced only if that is not enough
- PDFs: lossless re-save, then recompressing the pictures inside (text stays selectable), and only as a last resort saving pages as pictures
- Files are processed on your device. PDFs need [pdf-lib](https://pdf-lib.js.org/) and [PDF.js](https://mozilla.github.io/pdf.js/), loaded from the jsDelivr CDN the first time a PDF is added

A very low limit cannot always be met without visible loss, or at all. The page says so when that happens.

## Run locally

It's a static site with no build step. Open `index.html` in a browser, or serve the folder:

```
npx serve .
```

## Deploy on Vercel

Import this repo in Vercel and set **Framework Preset: Other**. Leave the build command empty and the output directory as the repo root. No configuration is needed.

## Printing

Print the PDF at **Actual size / 100%**. "Fit to page" shrinks everything slightly.

## Files

| File | What it does |
|---|---|
| `index.html` | Page layout |
| `style.css` | Styling |
| `app.js` | Layout maths, preview, image stretching, PDF assembly |
| `pdf.js` | Minimal PDF writer with no dependencies (JPEG images and cut-mark lines) |
| `compress.html`, `compress.js` | Compress & Convert page |
