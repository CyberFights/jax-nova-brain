/**
 * Own in-browser emotion reading. Camera frame is analysed locally;
 * only facial metrics (numbers) leave the device, never the image.
 * Uses the browser FaceDetector when available to locate the face,
 * otherwise assumes the face is centred in the guide oval.
 */
function regionStats(data, w, x0, y0, x1, y1) {
  let dark = 0, total = 0, darkY = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      total++;
      if (lum < 80) { dark++; darkY += y; }
    }
  }
  return { darkRatio: total ? dark / total : 0,
    darkCentroidY: dark ? darkY / dark : (y0 + y1) / 2 };
}

export async function readEmotionFromCamera(videoEl, seconds = 2.5) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera unavailable');
  const stream = await navigator.mediaDevices.getUserMedia(
    { video: { facingMode: 'user' }, audio: false });
  try {
    videoEl.srcObject = stream;
    videoEl.hidden = false;
    await videoEl.play();
    await new Promise((r) => setTimeout(r, seconds * 1000));
    const w = 320, h = Math.round(320 * (videoEl.videoHeight / videoEl.videoWidth || 0.75));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(videoEl, 0, 0, w, h);
    let box = { x: w * 0.28, y: h * 0.12, width: w * 0.44, height: h * 0.72 };
    let faceFound = false;
    if (window.FaceDetector) {
      try {
        const faces = await new window.FaceDetector({ fastMode: true }).detect(canvas);
        if (faces.length) { box = faces[0].boundingBox; faceFound = true; }
      } catch { /* fall back to centred guide */ }
    }
    const { data } = ctx.getImageData(0, 0, w, h);
    const fx = Math.round(box.x), fy = Math.round(box.y);
    const fw = Math.round(box.width), fh = Math.round(box.height);
    const at = (rx0, ry0, rx1, ry1) => regionStats(data, w,
      Math.max(0, fx + Math.round(fw * rx0)), Math.max(0, fy + Math.round(fh * ry0)),
      Math.min(w, fx + Math.round(fw * rx1)), Math.min(h, fy + Math.round(fh * ry1)));
    // Mouth: dark-pixel centroid at corners vs centre. Corners higher
    // (smaller y) than centre = smile; corners lower = frown.
    const mouthL = at(0.18, 0.68, 0.38, 0.88);
    const mouthC = at(0.40, 0.68, 0.60, 0.92);
    const mouthR = at(0.62, 0.68, 0.82, 0.88);
    const cornerY = (mouthL.darkCentroidY + mouthR.darkCentroidY) / 2;
    const mouthCurve = Math.max(-1, Math.min(1,
      (mouthC.darkCentroidY - cornerY) / Math.max(4, fh * 0.06)));
    const mouthOpen = Math.min(1, mouthC.darkRatio * 3.2);
    // Brows/eyes band vs forehead band darkness.
    const brow = at(0.15, 0.30, 0.85, 0.42);
    const forehead = at(0.20, 0.12, 0.80, 0.26);
    const eyes = at(0.15, 0.40, 0.85, 0.52);
    const browLower = Math.min(1, Math.max(0, (brow.darkRatio - forehead.darkRatio) * 4));
    const browRaise = Math.min(1, Math.max(0, (forehead.darkRatio - brow.darkRatio) * 3));
    const eyeOpen = Math.min(1, Math.max(0.05, 1 - eyes.darkRatio * 2.4));
    return { faceFound, metrics: { mouthCurve, mouthOpen, browLower, browRaise, eyeOpen } };
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    videoEl.srcObject = null;
    videoEl.hidden = true;
  }
}
