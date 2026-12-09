const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB limit
const MAX_PIXEL_DIMENSION = 8192; // Max width or height (px)
const MAX_TOTAL_PIXELS = 50_500_000; // ~50.5 MP cap to prevent mobile OOM crashes
const HEADER_SLICE_BYTES = 131_072; // 128 KB slice for pre-decode dimension check

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `iv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function assertSafeDimensions(width, height, fileName) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid image dimensions in "${fileName}".`);
  }
  if (width > MAX_PIXEL_DIMENSION || height > MAX_PIXEL_DIMENSION) {
    throw new Error(
      `"${fileName}" (${width}×${height}) exceeds max ${MAX_PIXEL_DIMENSION}px dimension limit.`
    );
  }
  if (width * height > MAX_TOTAL_PIXELS) {
    throw new Error(
      `"${fileName}" (${width}×${height}) exceeds 50.5 MP memory protection limit.`
    );
  }
}

async function readDimensionsFromHeader(file) {
  const buffer = await file.slice(0, HEADER_SLICE_BYTES).arrayBuffer();
  const view = new DataView(buffer);
  const len = view.byteLength;

  // PNG (IHDR at offset 16)
  if (len >= 24 && view.getUint32(0, false) === 0x89504e47 && view.getUint32(4, false) === 0x0d0a1a0a) {
    return {
      width: view.getUint32(16, false),
      height: view.getUint32(20, false)
    };
  }

  // GIF (GIF87a / GIF89a)
  if (len >= 10 && view.getUint8(0) === 0x47 && view.getUint8(1) === 0x49 && view.getUint8(2) === 0x46) {
    return {
      width: view.getUint16(6, true),
      height: view.getUint16(8, true)
    };
  }

  // WebP (RIFF....WEBP)
  if (len >= 30 && view.getUint32(0, false) === 0x52494646 && view.getUint32(8, false) === 0x57454250) {
    const chunkId = view.getUint32(12, false);
    if (chunkId === 0x56503858) { // VP8X
      const wMinus1 = view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16);
      const hMinus1 = view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16);
      return { width: wMinus1 + 1, height: hMinus1 + 1 };
    }
    if (chunkId === 0x56503820 && view.getUint8(23) === 0x9d && view.getUint8(24) === 0x01 && view.getUint8(25) === 0x2a) { // VP8
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff
      };
    }
    if (chunkId === 0x5650384c && view.getUint8(20) === 0x2f) { // VP8L
      const bits = view.getUint32(21, true);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1
      };
    }
  }

  // JPEG (SOF markers)
  if (len >= 4 && view.getUint16(0, false) === 0xffd8) {
    let offset = 2;
    while (offset + 4 <= len) {
      if (view.getUint8(offset) !== 0xff) break;
      while (offset < len && view.getUint8(offset) === 0xff) offset++;
      if (offset >= len) break;

      const marker = view.getUint8(offset);
      offset++;

      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;

      const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSOF && segLen >= 7) {
        return {
          height: view.getUint16(offset + 3, false),
          width: view.getUint16(offset + 5, false)
        };
      }
      offset += segLen;
    }
  }

  return null;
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

  return new Promise((resolve, reject) => {
    const finalize = (blob, err) => {
      // Immediately free backing buffer memory on 6GB RAM phones
      canvas.width = 0;
      canvas.height = 0;
      if (blob) resolve(blob);
      else reject(err || new Error('Canvas encoding failed.'));
    };

    try {
      ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
      canvas.toBlob((webpBlob) => {
        if (webpBlob) {
          finalize(webpBlob);
          return;
        }
        canvas.toBlob((jpegBlob) => {
          finalize(jpegBlob, new Error('Canvas encoding failed.'));
        }, 'image/jpeg', quality);
      }, 'image/webp', quality);
    } catch (err) {
      finalize(null, err);
    }
  });
}

export function validateImageFile(file) {
  if (!file || !ALLOWED_TYPES.has(file.type)) {
    return `Unsupported file format (${file?.type || 'unknown'}). Use JPEG, PNG, WebP, GIF, or AVIF.`;
  }
  if (file.size <= 0) {
    return `"${file.name}" is empty.`;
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

  // Pre-decode header dimension check prevents pixel-bomb memory spikes
  const headerDims = await readDimensionsFromHeader(file);
  if (headerDims) {
    assertSafeDimensions(headerDims.width, headerDims.height, file.name);
  }

  const decoded = await decodeImageDimensions(file);
  try {
    assertSafeDimensions(decoded.width, decoded.height, file.name);

    const isGif = file.type === 'image/gif';

    // Always generate a fast static 320px thumbnail for lightweight gallery grids
    const thumbBlob = await renderResizedBlob(decoded.source, decoded.width, decoded.height, 320, quality);

    // Preserve GIF animation: never replace GIF preview with static rasterized image
    const previewBlob = isGif
      ? null
      : await renderResizedBlob(decoded.source, decoded.width, decoded.height, 1080, quality);

    const meta = {
      id: generateId(),
      name: file.name,
      type: file.type,
      isAnimatedGif: isGif,
      previewMode: isGif ? 'original-animated' : 'preview-1080',
      originalStored: true,
      originalSize: file.size,
      thumbSize: thumbBlob.size,
      previewSize: previewBlob ? previewBlob.size : 0,
      cachedSize: thumbBlob.size + (previewBlob ? previewBlob.size : 0),
      width: decoded.width,
      height: decoded.height,
      createdAt: Date.now(),
      status: 'local_staged',
      cloudUrl: null,
      thumbBlob
    };

    return {
      meta,
      previewBlob,
      originalBlob: file
    };
  } finally {
    decoded.cleanup();
  }
}
