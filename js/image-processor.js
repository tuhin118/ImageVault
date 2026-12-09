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
const HEADER_CHUNK_BYTES = 262_144; // 256 KB slice
const MAX_AVIF_META_BYTES = 2 * 1024 * 1024; // 2 MB cap for AVIF meta box
const MAX_IPCO_PROPERTIES = 256; // Maximum AVIF ipco properties allowed

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `iv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function readFourCC(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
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

async function readPngDimensions(file) {
  if (file.size < 24) {
    throw new Error(`Invalid PNG file "${file.name}" (truncated header).`);
  }
  const buffer = await file.slice(0, 24).arrayBuffer();
  const view = new DataView(buffer);

  const validSig = view.getUint32(0, false) === 0x89504e47
    && view.getUint32(4, false) === 0x0d0a1a0a
    && view.getUint32(12, false) === 0x49484452; // IHDR

  if (!validSig) {
    throw new Error(`"${file.name}" is not a valid PNG image.`);
  }

  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false)
  };
}

async function readGifDimensions(file) {
  if (file.size < 10) {
    throw new Error(`Invalid GIF file "${file.name}" (truncated header).`);
  }
  const buffer = await file.slice(0, 10).arrayBuffer();
  const view = new DataView(buffer);

  const sig = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
    view.getUint8(4),
    view.getUint8(5)
  );

  if (sig !== 'GIF87a' && sig !== 'GIF89a') {
    throw new Error(`"${file.name}" is not a valid GIF image.`);
  }

  return {
    width: view.getUint16(6, true),
    height: view.getUint16(8, true)
  };
}

async function readWebpDimensions(file) {
  if (file.size < 30) {
    throw new Error(`Invalid WebP file "${file.name}" (truncated header).`);
  }
  const buffer = await file.slice(0, 32).arrayBuffer();
  const view = new DataView(buffer);

  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57454250) {
    throw new Error(`"${file.name}" is not a valid WebP image.`);
  }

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

  throw new Error(`Unsupported or corrupted WebP header in "${file.name}".`);
}

async function readJpegDimensions(file) {
  if (file.size < 4) {
    throw new Error(`Invalid JPEG file "${file.name}" (truncated header).`);
  }

  let fileOffset = 0;
  let markersChecked = 0;
  let chunkRefills = 0;

  let buffer = await file.slice(0, Math.min(file.size, HEADER_CHUNK_BYTES)).arrayBuffer();
  let view = new DataView(buffer);

  if (view.getUint16(0, false) !== 0xffd8) {
    throw new Error(`"${file.name}" is not a valid JPEG image.`);
  }

  let localOffset = 2;

  const ensureBytes = async (needed) => {
    if (localOffset + needed <= view.byteLength) return true;
    if (fileOffset + localOffset >= file.size || chunkRefills >= 16) return false;
    chunkRefills++;
    fileOffset += localOffset;
    localOffset = 0;
    const nextEnd = Math.min(file.size, fileOffset + HEADER_CHUNK_BYTES);
    buffer = await file.slice(fileOffset, nextEnd).arrayBuffer();
    view = new DataView(buffer);
    return view.byteLength >= needed;
  };

  while (markersChecked < 128) {
    if (!(await ensureBytes(2))) break;
    if (view.getUint8(localOffset) !== 0xff) break;

    while (await ensureBytes(1) && view.getUint8(localOffset) === 0xff) {
      localOffset++;
    }
    if (!(await ensureBytes(1))) break;

    const marker = view.getUint8(localOffset);
    localOffset++;
    markersChecked++;

    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (!(await ensureBytes(2))) break;
    const segLen = view.getUint16(localOffset, false);
    if (segLen < 2 || fileOffset + localOffset + segLen > file.size) break;

    const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF) {
      if (segLen < 7 || !(await ensureBytes(7))) break;
      return {
        height: view.getUint16(localOffset + 3, false),
        width: view.getUint16(localOffset + 5, false)
      };
    }

    localOffset += segLen;
  }

  throw new Error(`Unable to verify JPEG dimensions safely for "${file.name}".`);
}

function parseIsoBoxHeader(view, offset, limit) {
  if (offset + 8 > limit) return null;
  const rawSize = view.getUint32(offset, false);
  const type = readFourCC(view, offset + 4);

  let size = rawSize;
  let headerSize = 8;

  if (rawSize === 1) {
    if (offset + 16 > limit) return null;
    const hi = view.getUint32(offset + 8, false);
    const lo = view.getUint32(offset + 12, false);
    size = hi * 4294967296 + lo;
    headerSize = 16;
  } else if (rawSize === 0) {
    size = limit - offset;
  }

  if (!Number.isSafeInteger(size) || size < headerSize || offset + size > limit) {
    return null;
  }

  return {
    type,
    size,
    headerSize,
    start: offset,
    end: offset + size
  };
}

function findChildBox(view, startOffset, endOffset, targetType) {
  let cursor = startOffset;
  let count = 0;
  while (cursor + 8 <= endOffset && count < 256) {
    const box = parseIsoBoxHeader(view, cursor, endOffset);
    if (!box) return null;
    if (box.type === targetType) return box;
    cursor = box.end;
    count++;
  }
  return null;
}

async function readAvifDimensions(file) {
  if (file.size < 24) {
    throw new Error(`Invalid AVIF file "${file.name}" (truncated header).`);
  }

  // 1. Verify ftyp box and AVIF/AVIS brand
  const ftypSlice = await file.slice(0, Math.min(file.size, 4096)).arrayBuffer();
  const ftypView = new DataView(ftypSlice);
  const ftypBox = parseIsoBoxHeader(ftypView, 0, Math.min(file.size, ftypView.byteLength));
  if (!ftypBox || ftypBox.type !== 'ftyp' || ftypBox.size < ftypBox.headerSize + 8) {
    throw new Error(`"${file.name}" is missing a valid AVIF ftyp box.`);
  }

  let hasAvifBrand = false;
  const majorBrand = readFourCC(ftypView, ftypBox.headerSize);
  if (majorBrand === 'avif' || majorBrand === 'avis') {
    hasAvifBrand = true;
  } else {
    for (let p = ftypBox.headerSize + 8; p + 4 <= ftypBox.end; p += 4) {
      const brand = readFourCC(ftypView, p);
      if (brand === 'avif' || brand === 'avis') {
        hasAvifBrand = true;
        break;
      }
    }
  }

  if (!hasAvifBrand) {
    throw new Error(`"${file.name}" does not declare a valid AVIF brand.`);
  }

  // 2. Walk top-level box headers without loading mdat into RAM to find 'meta'
  let offset = ftypBox.end;
  let topBoxes = 0;
  let metaBoxRange = null;

  while (offset + 8 <= file.size && topBoxes < 64) {
    const hdrBuf = await file.slice(offset, Math.min(file.size, offset + 16)).arrayBuffer();
    const hdrView = new DataView(hdrBuf);
    if (hdrView.byteLength < 8) break;

    const rawSize = hdrView.getUint32(0, false);
    const type = readFourCC(hdrView, 4);
    let size = rawSize;
    let headerSize = 8;

    if (rawSize === 1) {
      if (hdrView.byteLength < 16) break;
      const hi = hdrView.getUint32(8, false);
      const lo = hdrView.getUint32(12, false);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (rawSize === 0) {
      size = file.size - offset;
    }

    if (!Number.isSafeInteger(size) || size < headerSize || offset + size > file.size) {
      throw new Error(`Corrupted ISOBMFF box structure in "${file.name}".`);
    }

    if (type === 'meta') {
      if (size > MAX_AVIF_META_BYTES) {
        throw new Error(`AVIF metadata box in "${file.name}" exceeds safe 2 MB limit.`);
      }
      metaBoxRange = { start: offset, end: offset + size, headerSize };
      break;
    }

    offset += size;
    topBoxes++;
  }

  if (!metaBoxRange) {
    throw new Error(`"${file.name}" is missing required AVIF meta box.`);
  }

  // 3. Parse meta -> iprp -> ipco -> ispe (strict fail-closed property traversal)
  const metaBuf = await file.slice(metaBoxRange.start, metaBoxRange.end).arrayBuffer();
  const metaView = new DataView(metaBuf);
  const metaChildrenStart = metaBoxRange.headerSize + 4; // FullBox version + flags
  if (metaChildrenStart >= metaView.byteLength) {
    throw new Error(`Invalid AVIF meta FullBox in "${file.name}".`);
  }

  const iprpBox = findChildBox(metaView, metaChildrenStart, metaView.byteLength, 'iprp');
  if (!iprpBox) {
    throw new Error(`"${file.name}" is missing AVIF iprp box.`);
  }

  const ipcoBox = findChildBox(metaView, iprpBox.start + iprpBox.headerSize, iprpBox.end, 'ipco');
  if (!ipcoBox) {
    throw new Error(`"${file.name}" is missing AVIF ipco box.`);
  }

  let cursor = ipcoBox.start + ipcoBox.headerSize;
  let propCount = 0;
  let ispeCount = 0;
  let maxDims = null;
  let maxPixels = 0;

  while (cursor < ipcoBox.end) {
    if (propCount >= MAX_IPCO_PROPERTIES) {
      throw new Error(
        `AVIF property count in "${file.name}" exceeds maximum safe limit (${MAX_IPCO_PROPERTIES}).`
      );
    }

    const propBox = parseIsoBoxHeader(metaView, cursor, ipcoBox.end);
    if (!propBox) {
      throw new Error(`Corrupted AVIF property box in "${file.name}".`);
    }

    if (propBox.type === 'ispe') {
      if (propBox.size < propBox.headerSize + 12) {
        throw new Error(`Invalid AVIF ispe box in "${file.name}".`);
      }
      const width = metaView.getUint32(propBox.start + propBox.headerSize + 4, false);
      const height = metaView.getUint32(propBox.start + propBox.headerSize + 8, false);

      // Enforce pixel limits on every spatial extent before any decode occurs
      assertSafeDimensions(width, height, file.name);
      ispeCount++;

      const pixels = width * height;
      if (pixels >= maxPixels) {
        maxPixels = pixels;
        maxDims = { width, height };
      }
    }

    cursor = propBox.end;
    propCount++;
  }

  if (cursor !== ipcoBox.end) {
    throw new Error(`Incomplete AVIF ipco property parsing in "${file.name}".`);
  }

  if (ispeCount === 0 || !maxDims) {
    throw new Error(`Unable to verify AVIF dimensions (missing ispe box) for "${file.name}".`);
  }

  return maxDims;
}

async function readVerifiedDimensionsFromHeader(file) {
  switch (file.type) {
    case 'image/png':
      return readPngDimensions(file);
    case 'image/gif':
      return readGifDimensions(file);
    case 'image/webp':
      return readWebpDimensions(file);
    case 'image/jpeg':
      return readJpegDimensions(file);
    case 'image/avif':
      return readAvifDimensions(file);
    default:
      throw new Error(`Unsupported file format (${file.type || 'unknown'}).`);
  }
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

  // Mandatory pre-decode header & pixel-limit check for ALL supported formats including AVIF
  const headerDims = await readVerifiedDimensionsFromHeader(file);
  assertSafeDimensions(headerDims.width, headerDims.height, file.name);

  const decoded = await decodeImageDimensions(file);
  try {
    // Defense-in-depth post-decode dimension verification
    assertSafeDimensions(decoded.width, decoded.height, file.name);

    const isGif = file.type === 'image/gif';

    // Static 320px thumbnail for lightweight gallery grids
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
