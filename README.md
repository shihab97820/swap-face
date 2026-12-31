# SwapFace

Swap a face in any photo, right in your browser.

**Live site:** https://shihab97820.github.io/swap-face/ (once GitHub Pages is enabled for this repo)

## How it works

1. Add a **Source Face** photo (the face you want).
2. Add a **Target Photo** (the photo it should go into).
3. Tap **Swap Faces**, compare Before/After, then download PNG or JPG.

Everything runs on your device: face detection, landmarks and the swap itself
happen in the browser. Your photos are never uploaded anywhere. No watermark.

## Features

- Single photo, Batch swap (many target photos, ZIP download), and Templates
- Upload, paste (Ctrl+V), camera, image URL, sample photos, drag & drop
- Multiple faces: tap a numbered face to select it, map source → target pairs,
  or swap all faces at once
- Compact options in small buttons: Enhance, Skin Match, Lighting, HD 2x,
  plus an All Options panel (Face / Quality / Edit / More)
- Blend, Face Size, Edge Feather, Sharpness, Color, Fine Tune position
- Expression (Target/Source), Keep Hair, Keep Glasses
- Output size (Original / 1080px / 2K), Background Keep/Blur/Remove,
  Old Photo Restore, Blur Other Faces
- Crop sizes (Profile / Cover / Post / Story), filters, add text, blur face
- Saved Faces, Recent and Favorites kept on the device
- Dark mode, installable (Add to Home screen), works offline after first load
- Shortcuts: Ctrl+V paste, Enter swap, Ctrl+S download

## Tech

Static site, no build step and no server:

- [@vladmandic/face-api](https://github.com/vladmandic/face-api) for face
  detection and 68-point landmarks (models loaded from jsDelivr CDN)
- [d3-delaunay](https://github.com/d3/d3-delaunay) triangulation with affine
  triangle warping, convex-hull feathered mask, and mean/std color matching
- MediaPipe Selfie Segmentation for Background Blur/Remove (ellipse fallback)
- JSZip for batch downloads

## Honest limits

- This is a classic landmark-warp swap, not a heavy AI model. Clear, front-facing
  photos with similar angles give the best results. Side faces, sunglasses,
  heavy shadows and very different skin tones are harder.
- Keep Hair / Keep Glasses / HD 2x are approximations (strip preservation and
  upscaling), not generative reconstruction.
- Video face swap is planned later; this version is photos only.

## Run locally

Serve the folder with any static server, for example:

```bash
python3 -m http.server 8000
```

then open http://localhost:8000
