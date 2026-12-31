# SwapFace

Swap a whole head — or just a face — in any photo, right in your browser.

**Live site:** https://shihab97820.github.io/swap-face/

## Swap modes

- **Full Head** (default): the whole head from the neck up changes — hair,
  ears, face, jaw and neck. The source head is cut out with person
  segmentation, the target's original head (long hair included) is erased
  and filled in, then the source head is aligned to the target head size
  and pasted with a feathered edge and a soft neck fade into the body.
  Best when the source photo clearly shows the full head and neck.
- **Face Only**: only the inner face is warped onto the target face.
  Target hair, ears and neck stay as they are.

## How it works

1. Add a **Source Face** photo (the head/face you want).
2. Add a **Target Photo** (the photo it should go into).
3. Pick **Full Head** or **Face Only**, tap **Swap Faces**, compare
   Before/After, then download PNG or JPG.

Everything runs on your device: face detection, landmarks, segmentation
and the swap itself happen in the browser. Your photos are never uploaded
anywhere. No watermark.

## Features

- Single photo, Batch swap (many target photos, ZIP download), and Templates
- Upload, paste (Ctrl+V), camera, image URL, sample photos, drag & drop
- Multiple faces: tap a numbered face to select it, map source → target pairs,
  or swap all faces at once (both modes)
- Compact options in small buttons: Enhance, Skin Match, Lighting, HD 2x,
  plus an All Options panel (Face / Quality / Edit / More)
- Manual placement, professional-editor style: drag the head on the result,
  or use Position X/Y, Head Size, Rotation, Width, Height, Neck Fade,
  Mask Expand, Edge Feather and Blend/Opacity sliders with numeric values;
  live recomposite, Auto Fit and Reset Adjust buttons
- Full HD output by default (1920px long edge); Original and 2K selectable
- Expression (Target/Source), Keep Hair, Keep Glasses — in Full Head mode
  Keep Hair keeps the target's hair and swaps face + neck only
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
- MediaPipe Selfie Segmentation for the Full Head cutout and Background
  Blur/Remove (expanded-ellipse fallback if segmentation cannot load)
- Full Head: segmentation ∩ tapered head region, diffusion + background-stretch inpainting to
  erase the target head, similarity alignment by eye line and head size,
  feathered mask, neck fade, mean/std colour matching
- Face Only: [d3-delaunay](https://github.com/d3/d3-delaunay) triangulation
  with affine triangle warping, convex-hull feathered mask, colour matching
- JSZip for batch downloads

## Honest limits

- This is a classic cutout/warp swap, not a heavy AI model. Clear,
  front-facing photos with similar head angles and lighting give the best
  results. For Full Head, a source photo showing the whole head and neck
  (not cropped at the chin) works best.
- Very long target hair, busy backgrounds right behind the head, hats,
  sunglasses and big pose differences can leave rough edges or a visible
  neck join. The erased area is filled by simple diffusion inpainting,
  not generative reconstruction.
- Keep Hair / Keep Glasses / HD 2x are approximations (region limits,
  strip preservation and upscaling).
- Video face swap is planned later; this version is photos only.

## Run locally

Serve the folder with any static server, for example:

```bash
python3 -m http.server 8000
```

then open http://localhost:8000
