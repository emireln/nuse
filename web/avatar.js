export const avatarLimit = 100 * 1024;

export async function createAvatar(file) {
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/bmp'].includes(file.type)
      || file.size > 16 * 1024 * 1024) throw new Error('avatarInvalid');

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const edge = Math.min(bitmap.width, bitmap.height);
    if (!edge || bitmap.width * bitmap.height > 60_000_000) throw new Error('avatarInvalid');
    const canvas = document.createElement('canvas');
    for (const size of [256, 192, 128]) {
      canvas.width = canvas.height = Math.min(edge, size);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, (bitmap.width-edge)/2, (bitmap.height-edge)/2, edge, edge, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.82));
      if (blob?.type === 'image/webp' && blob.size <= avatarLimit) return blob;
    }
    throw new Error('avatarInvalid');
  } catch {
    throw new Error('avatarInvalid');
  } finally {
    bitmap?.close();
  }
}
