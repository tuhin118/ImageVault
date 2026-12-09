const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit for mobile browsers

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `iv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function decodeImageDimensions(file) {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close()
    };
  }

  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        cleanup: () => URL.revokeObjectURL(objectUrl)
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`Unable to decode image "${file.name}".`));
    };
    img.src = objectUrl;
  });
}

function renderResizedBlob(source, srcWidth, srcHeight, maxDimension, quality) {
  const ratio = Math.min(1, maxDimension / Math.max(srcWidth, srcHeight));
  const targetWidth = Math.max(1, Math.round(srcWidth * ratio));
  const targetHeight = Math.max(1, Math.round(srcHeight * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d', { alpha: true });
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);

  return new Promise((resolve, reject) => {
    canvas.toBlob((webpBlob) => {
      if (webpBlob) {
        resolve(webpBlob);
        return;
      }
      canvas.toBlob((jpegBlob) => {
        if (jpegBlob) resolve(jpegBlob);
        else reject(new Error('Canvas encoding failed.'));
      }, 'image/jpeg', quality);
    }, 'image/webp', quality);
  });
}

export function validateImageFile(file) {
  if (!file || !ALLOWED_TYPES.has(file.type)) {
    return `Unsupported file format (${file?.type || 'unknown'}). Use JPEG, PNG, WebP, GIF, or AVIF.`;
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return `"${file.name}" exceeds the 25 MB client staging limit.`;
  }
  return null;
}

export async function processImageForStaging(file, quality = 0.75) {
  const validationError = validateImageFile(file);
  if (validationError) {
    throw new Error(validationError);
  }

  const decoded = await decodeImageDimensions(file);
  try {
    // Generate small thumbnail (320px) for fast gallery & larger preview (1080px) for modal
    const thumbBlob = await renderResizedBlob(decoded.source, decoded.width, decoded.height, 320, quality);
    const previewBlob = await renderResizedBlob(decoded.source, decoded.width, decoded.height, 1080, quality);

    return {
      id: generateId(),
      name: file.name,
      type: file.type,
      originalSize: file.size,
      cachedSize: thumbBlob.size + previewBlob.size,
      width: decoded.width,
      height: decoded.height,
      createdAt: Date.now(),
      status: 'local_staged',
      cloudUrl: null,
      thumbBlob,
      previewBlob
    };
  } finally {
    // Release decoded bitmap immediately to keep RAM low on 6GB RAM phones
    decoded.cleanup();
  }
}
