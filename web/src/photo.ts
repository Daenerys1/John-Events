const MAX_SIDE = 1920;

/**
 * Phone photos are often huge, or in a format Discord doesn't take (HEIC, WebP). Anything this browser can open is
 * redrawn as a JPG that fits. GIFs stay as they are.
 */
export async function shrinkPhoto(file: File): Promise<Blob> {
  if (file.type === 'image/gif') return file;
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) return file; // the server says what's wrong with it
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff'; // JPG has no see-through
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((ok) => canvas.toBlob((b) => ok(b ?? file), 'image/jpeg', 0.88));
}
