export interface PreparedUploadPayload {
  fileName: string;
  mimeType: string;
  base64Data: string;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Gagal membaca berkas media.'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Gagal memproses gambar.'));
    img.src = src;
  });
}

/**
 * Optimizes large raster images (e.g. >900KB or >1600px) client-side before upload
 * so question images sync quickly across mobile devices and stay safely under
 * serverless request body limits.
 */
export async function prepareUploadImagePayload(
  file: File,
  fallbackKind: 'image' | 'video' | 'other' = 'image'
): Promise<PreparedUploadPayload> {
  const fallbackName =
    file.name ||
    `soal_media_${Date.now()}.${file.type?.includes('png') ? 'png' : 'jpg'}`;
  const rawMime = file.type || (fallbackKind === 'video' ? 'video/mp4' : 'image/png');
  const rawDataUrl = await readBlobAsDataUrl(file);

  const isCompressibleRaster =
    rawMime === 'image/jpeg' || rawMime === 'image/png' || rawMime === 'image/webp';
  const MAX_DIM = 1600;
  const TARGET_BYTES = 900 * 1024;

  if (!isCompressibleRaster || (file.size > 0 && file.size <= TARGET_BYTES)) {
    return {
      fileName: fallbackName,
      mimeType: rawMime,
      base64Data: rawDataUrl,
    };
  }

  try {
    const img = await loadImageElement(rawDataUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      return { fileName: fallbackName, mimeType: rawMime, base64Data: rawDataUrl };
    }

    const scale = Math.min(1, MAX_DIM / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { fileName: fallbackName, mimeType: rawMime, base64Data: rawDataUrl };
    }

    // Preserve transparency for PNG/WebP or draw cleanly for JPEG
    if (rawMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    // WebP gives excellent quality + alpha transparency at tiny sizes; fallback to JPEG
    const outMime = rawMime === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
    const compressedUrl = canvas.toDataURL(outMime, 0.85);
    if (compressedUrl.startsWith(`data:${outMime}`) && compressedUrl.length < rawDataUrl.length) {
      const ext = outMime === 'image/webp' ? 'webp' : 'jpg';
      const baseName = fallbackName.replace(/\.[^.]+$/, '');
      return {
        fileName: `${baseName}.${ext}`,
        mimeType: outMime,
        base64Data: compressedUrl,
      };
    }
  } catch {
    // Fall back gracefully to the original file payload
  }

  return {
    fileName: fallbackName,
    mimeType: rawMime,
    base64Data: rawDataUrl,
  };
}
