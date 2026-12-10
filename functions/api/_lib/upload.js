import { ApiError } from './errors.js';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_FILENAME_LENGTH = 255;
const MAX_AVIF_FTYP_INSPECT_BYTES = 512;
const INITIAL_BUFFER_BYTES = 64 * 1024; // 64 KiB initial buffer before signature verification

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

export function parseAndValidateImageContentType(request) {
  const raw = request.headers.get('Content-Type');
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Image Content-Type header is required.');
  }
  const mime = raw.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported image Content-Type.');
  }
  return mime;
}

export function validateUploadFilename(request) {
  const raw = request.headers.get('X-Image-Filename');
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'INVALID_FILENAME', 'X-Image-Filename header is required.');
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FILENAME_LENGTH) {
    throw new ApiError(400, 'INVALID_FILENAME', `Filename must be between 1 and ${MAX_FILENAME_LENGTH} characters.`);
  }

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new ApiError(400, 'INVALID_FILENAME', 'Filename contains invalid control characters.');
    }
  }

  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new ApiError(400, 'INVALID_FILENAME', 'Filename must not contain path traversal or separators.');
  }

  return trimmed;
}

export function checkPreliminaryContentLength(request) {
  const raw = request.headers.get('Content-Length');
  if (raw === null) return null;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Invalid Content-Length header.');
  }

  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Invalid Content-Length header.');
  }
  if (declared === 0) {
    throw new ApiError(400, 'INVALID_OBJECT_BODY', 'Image request body must not be empty.');
  }
  if (declared > MAX_UPLOAD_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Declared upload size exceeds 25 MiB limit.');
  }
  return declared;
}

function readFourCC(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function checkAvifSignature(bytes, isFinal) {
  if (bytes.length < 12) {
    return isFinal ? 'invalid' : 'pending';
  }
  if (readFourCC(bytes, 4) !== 'ftyp') {
    return 'invalid';
  }

  const boxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (boxSize < 16 || boxSize > 4096) {
    return 'invalid';
  }

  const inspectLimit = Math.min(boxSize, MAX_AVIF_FTYP_INSPECT_BYTES);
  if (bytes.length < inspectLimit) {
    if (!isFinal) return 'pending';
    if (bytes.length < 16) return 'invalid';
  }

  const majorBrand = readFourCC(bytes, 8);
  if (majorBrand === 'avif' || majorBrand === 'avis') {
    return 'valid';
  }

  const end = Math.min(bytes.length, inspectLimit);
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    const brand = readFourCC(bytes, offset);
    if (brand === 'avif' || brand === 'avis') {
      return 'valid';
    }
  }

  return 'invalid';
}

export function checkImageSignature(mime, bytes, isFinal = false) {
  switch (mime) {
    case 'image/jpeg':
      if (bytes.length < 3) return isFinal ? 'invalid' : 'pending';
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'valid' : 'invalid';

    case 'image/png':
      if (bytes.length < 8) return isFinal ? 'invalid' : 'pending';
      return (
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
      ) ? 'valid' : 'invalid';

    case 'image/webp':
      if (bytes.length < 12) return isFinal ? 'invalid' : 'pending';
      return readFourCC(bytes, 0) === 'RIFF' && readFourCC(bytes, 8) === 'WEBP'
        ? 'valid'
        : 'invalid';

    case 'image/gif':
      if (bytes.length < 6) return isFinal ? 'invalid' : 'pending';
      {
        const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
        return header === 'GIF87a' || header === 'GIF89a' ? 'valid' : 'invalid';
      }

    case 'image/avif':
      return checkAvifSignature(bytes, isFinal);

    default:
      return 'invalid';
  }
}

export async function readAndValidateImageStream(request, declaredMime) {
  const declaredLength = checkPreliminaryContentLength(request);

  if (!request.body) {
    throw new ApiError(400, 'INVALID_OBJECT_BODY', 'Image request body must not be empty.');
  }

  const reader = request.body.getReader();
  const initialSize = declaredLength !== null
    ? Math.min(declaredLength, INITIAL_BUFFER_BYTES)
    : INITIAL_BUFFER_BYTES;

  // Single bounded buffer eliminates parallel chunks[] + final merged Uint8Array double allocation
  let buffer = new Uint8Array(Math.max(initialSize, MAX_AVIF_FTYP_INSPECT_BYTES));
  let totalBytes = 0;
  let signatureVerified = false;
  let resizedToDeclared = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const nextTotal = totalBytes + value.byteLength;
      if (nextTotal > MAX_UPLOAD_BYTES) {
        buffer = null;
        await reader.cancel().catch(() => {});
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Image exceeds maximum 25 MiB upload limit.');
      }

      if (nextTotal > buffer.byteLength) {
        const doubled = Math.min(MAX_UPLOAD_BYTES, buffer.byteLength * 2);
        const targetCap = Math.min(MAX_UPLOAD_BYTES, Math.max(doubled, nextTotal));
        const nextBuffer = new Uint8Array(targetCap);
        nextBuffer.set(buffer.subarray(0, totalBytes), 0);
        buffer = nextBuffer;
      }

      buffer.set(value, totalBytes);
      totalBytes = nextTotal;

      if (!signatureVerified) {
        const peekView = buffer.subarray(0, Math.min(totalBytes, MAX_AVIF_FTYP_INSPECT_BYTES));
        const sigStatus = checkImageSignature(declaredMime, peekView, false);
        if (sigStatus === 'invalid') {
          buffer = null;
          await reader.cancel().catch(() => {});
          throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'File binary signature does not match declared image MIME type.');
        }
        if (sigStatus === 'valid') {
          signatureVerified = true;
          if (!resizedToDeclared && declaredLength !== null && declaredLength > buffer.byteLength) {
            const nextBuffer = new Uint8Array(declaredLength);
            nextBuffer.set(buffer.subarray(0, totalBytes), 0);
            buffer = nextBuffer;
            resizedToDeclared = true;
          }
        }
      }
    }
  } catch (err) {
    buffer = null;
    if (err instanceof ApiError) throw err;
    await reader.cancel().catch(() => {});
    throw new ApiError(400, 'INVALID_REQUEST', 'Unable to read image upload stream.');
  }

  if (totalBytes === 0) {
    buffer = null;
    throw new ApiError(400, 'INVALID_OBJECT_BODY', 'Image request body must not be empty.');
  }

  if (!signatureVerified) {
    const peekView = buffer.subarray(0, Math.min(totalBytes, MAX_AVIF_FTYP_INSPECT_BYTES));
    if (checkImageSignature(declaredMime, peekView, true) !== 'valid') {
      buffer = null;
      throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'File binary signature does not match declared image MIME type.');
    }
  }

  const bytes = totalBytes === buffer.byteLength
    ? buffer
    : buffer.subarray(0, totalBytes);

  return {
    bytes,
    sizeBytes: totalBytes,
    contentType: declaredMime
  };
}
