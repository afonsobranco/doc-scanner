# Doc Scanner

**Live:** https://afonsobranco.github.io/doc-scanner/

Photograph a document and get a cropped, straightened, cleaned-up page, then save all the pages as one PDF. Everything happens on your device: nothing is uploaded, there are no accounts and no servers.

- **Capture:** the rear camera with a live preview (`getUserMedia`), with the page outline drawn live while you aim. Take several pages in a row, then tap Done. A torch button appears where the camera has one. You can also use the phone's own camera app (`capture="environment"`, usually the sharpest photos) or pick existing photos, several at once.
- **Edges:** the page is found automatically. Drag the four corners (or the middle of a side) to correct it; a magnifier shows the corner under your finger, and arrow keys move a focused corner. "Find edges" puts the detected outline back, "Whole photo" uses the full frame. Pages where no edges were found get a "Check" badge.
- **Straightening:** the page is flattened with a perspective transform. Its width-to-height ratio is worked out from the camera geometry (Zhang and He's method), so a page photographed at an angle comes out with its real proportions, not a squashed one.
- **Filters:** Original colour, Clean (evens out shadows and lighting and turns the paper white, keeping colour), Greyscale, and B&W for text (adaptive threshold, with a thin/bold slider). Rotate left or right.
- **Pages:** add more at any time, reorder (drag the dots, or the arrow buttons and arrow keys), delete with undo, retake a page, or tap one to change its corners and filter. Pages are kept in this browser until you start a new scan, so a reload or the phone closing the tab doesn't lose them.
- **Export:** one PDF with a page per scan. A4 (default) or Letter, turned to match each page and filled edge to edge when the shapes match, otherwise centred. Three quality levels (Small, Standard, High) with the file size shown before you save. Colour and greyscale pages are JPEG; B&W pages are 1-bit images (Flate-compressed), which keeps text sharp and files small. Share through the Web Share API on phones, or download; Preview opens it in a new tab. A single page can also be saved as JPG from the editor.
- Installable PWA that works offline after the first visit, light and dark mode (follows the system, with a toggle), Android back gesture closes each view, and a "Scan with camera" app shortcut (`?scan`). Built phone first; the interface is in English.

## How it works

No libraries. [`core.js`](core.js) has no DOM code and holds all of it:

- **Edge detection:** on a copy of the photo about 480 px across, candidate outlines come from bright, unsaturated regions (paper on a desk) at several thresholds (Otsu, two-level Otsu) and from regions closed off by edges (paper on a light desk). Each outline is reduced to a quadrilateral (largest one on its convex hull, and the four longest sides extended, which recovers folded or out-of-frame corners), snapped onto the strongest nearby edges with a line fit, and scored by how much edge runs along its four sides. A low score means "no page found" and a default frame.
- **Warp:** a 3×3 homography maps the output rectangle onto the quad, with bilinear sampling from a copy of the photo scaled close to the output size.
- **Clean:** the paper colour is estimated per channel on a coarse grid (90th percentile per cell, spread and smoothed), divided out, then a tone curve deepens the ink. **B&W:** Bradley's adaptive threshold on top of that, using a summed-area table.
- **PDF:** a small PDF 1.4 writer that embeds the JPEG bytes as they are (`DCTDecode`) and the 1-bit pages with `FlateDecode` (the browser's `CompressionStream`).

Photos are kept up to 4000 px on the long side. Output sizes: Small 1600 px (B&W 2200), Standard 2200 px (B&W 2900), High 3300 px (B&W 3508) on the long side, never larger than the photo allows.

## Google Drive sync

Optional, off until you connect it from the sync chip in the header. It uses the shared [Tuna Sync](https://github.com/afonsobranco/afonsobranco.github.io/tree/main/sync) module from the hub, which keeps a copy in your own Google Drive (the hidden app folder) and nowhere else. Every photo is stored there as its own file, named by its SHA-256, so a photo is uploaded once and an edit uploads only the small JSON. If both devices changed, the app asks which version to keep. The app works the same without it, offline, or if the sync script can't load. The manual backup is unchanged.

Synced: the pages of the current scan: each source photo, with its corners, filter, rotation and order. Thumbnails are redrawn on each device. Not synced: the PDF settings and file name, theme. "New scan" also empties the Drive copy while sync is on (the dialog says so). Phone photos are a few MB each, so each new page is a one-off upload of that size.

## Privacy and storage

Same origin as the other tools, so everything is prefixed:

- IndexedDB: database `doc-scanner`, store `pages` (the photo, corners, filter and a small thumbnail per page). "New scan" deletes them.
- `localStorage`: `doc-scanner-theme`, `doc-scanner-ui` (last filter, paper size, quality, file name)
- Cache Storage: `doc-scanner-v1`; the service worker is scoped to `/doc-scanner/`

The app makes no network requests apart from loading its own files.

## Files

| File | What it does |
|------|--------------|
| `index.html` | Markup and styles |
| `core.js` | Edge detection, page shape, perspective warp, filters, PDF writer, names (no DOM) |
| `db.js` | IndexedDB storage for the pages |
| `app.js` | UI: camera, page grid, corner editor, export, sharing |
| `sw.js`, `manifest.webmanifest`, `icons/` | PWA |
| `test/core.test.mjs` | Tests for `core.js` on synthetic photos: run `node test/core.test.mjs` |

There is no build step. To run it locally, serve the folder with any static server and open it (the camera needs `localhost` or HTTPS).
