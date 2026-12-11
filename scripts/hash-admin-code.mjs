import crypto from 'node:crypto';

// Zero-dependency PBKDF2-SHA256 hash generator for Cloudflare Secrets (ADMIN_CODE_HASH_1..4)
// Usage (offline/local): node scripts/hash-admin-code.mjs "YOUR-STRONG-ACCESS-CODE"
// Kept at 10,000 iterations so verifying up to 4 codes fits safely within Cloudflare Workers CPU limits.
const ITERATIONS = 10_000;

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const inputCode = process.argv[2];
if (!inputCode || inputCode.trim().length < 8) {
  console.error('Provide an access code of at least 8 characters.');
  process.exit(1);
}

const salt = crypto.randomBytes(16);
const derived = crypto.pbkdf2Sync(inputCode, salt, ITERATIONS, 32, 'sha256');
console.log(`pbkdf2_sha256$${ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(derived)}`);
