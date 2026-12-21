export const fileLimit = 3;
export const fileTypes = '.txt,.log,.md,.csv,.tsv,.json,.xml,.yaml,.yml,.ini,.cfg,.png,.jpg,.jpeg,.webp';
const textSuffix = /\.(txt|log|md|csv|tsv|json|xml|ya?ml|ini|cfg)$/i;
const imageSuffix = /\.(png|jpe?g|webp)$/i;

const invalid = key => new Error(key);

export async function readAssistantFile(file) {
  const name = [...file.name.replace(/[\u0000-\u001f\u007f]/g,'')].slice(0,100).join('');
  if (!name || !file.size) throw invalid('aiFileType');
  if (textSuffix.test(name)) {
    if (file.size > 32 * 1024) throw invalid('aiFileSize');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    let text;
    try { text = new TextDecoder(encoding,{ fatal:true }).decode(bytes); }
    catch { throw invalid('aiFileType'); }
    if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw invalid('aiFileType');
    return { kind:'text', name, text };
  }
  if (!imageSuffix.test(name)) throw invalid('aiFileType');
  if (file.size > 10 * 1024 * 1024) throw invalid('aiFileSize');

  let image;
  try {
    image = await createImageBitmap(file);
    if (!image.width || !image.height || image.width * image.height > 60_000_000) throw invalid('aiFileSize');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1,1600 / Math.max(image.width,image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    const data = canvas.toDataURL('image/jpeg',0.82).split(',')[1];
    if (!data || data.length > 1_500_000) throw invalid('aiFileSize');
    return { kind:'image', name, data };
  } finally {
    image?.close();
  }
}
