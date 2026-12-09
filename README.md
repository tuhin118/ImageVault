# ImageVault (v1.0 — Phase 1)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) designed with a futuristic Black + Neon Green (`#05070A` / `#00FF88` / `#063D2A`) glassmorphism interface. It is optimized for smooth performance on 6GB RAM Android devices (such as Redmi 14C) with zero JavaScript frameworks and zero external runtime dependencies.

> **Current Phase:** Phase 1 (Client Foundation & Offline PWA Shell)  
> **Cloud Backend Status:** Phase 2 (Cloudflare Workers + R2 + D1) is intentionally excluded from Phase 1. No fake uploads or fake CDN links are generated.

---

## Key Features (Phase 1)

- **True Local Staging (`ImageVaultDB` v2):**
  - `staged_images`: Lightweight metadata + fast `320px` thumbnail blobs for low-RAM gallery rendering.
  - `image_previews`: `1080px` downscaled previews for static images.
  - `image_originals`: Untouched original `File/Blob` preservation (never replaced by preview).
- **Animated GIF Support:** Generates a static `320px` thumbnail for fast gallery scrolling while playing the untouched original animated GIF inside the Detail Modal.
- **Pre-Decode Image & AVIF Security:**
  - Enforces binary header dimension parsing **before** pixel decoding across **all** supported formats: `PNG (IHDR)`, `GIF (87a/89a)`, `WebP (VP8X/VP8/VP8L)`, `JPEG (SOF)`, and `AVIF (ISOBMFF ftyp -> meta -> iprp -> ipco -> ispe)`.
  - Files with missing, corrupted, or unverifiable headers are safely rejected before decoding.
  - Limits: `25 MB` max file size, `8192 px` max width/height, `50.5 MP` max total pixels, plus `2 MB` max AVIF `meta` box cap.
- **Strict CSP Compatibility (`style-src 'self'`):**
  - Uses native semantic HTML5 `<progress>` elements styled in external CSS—zero inline `<style>` tags, zero `style=""` attributes, and zero `element.style.*` mutations in JavaScript.
- **Real Storage Usage Metrics:** Uses actual IndexedDB byte totals (Originals + Previews + Thumbnails) paired with `navigator.storage.estimate()`.
- **Offline-Ready PWA:** App Shell caching (`imagevault-*` scoped cleanup), installability, and automatic update detection that defers reloads until active image processing finishes.

---

## Project Structure

```text
imagevault/
├── index.html
├── manifest.json
├── sw.js
├── _headers
├── README.md
├── .github/
│   └── workflows/
│       └── generate-icons.yml
├── icons/
│   ├── icon.svg
│   ├── icon-192.png          (generated via GitHub Actions or local Node)
│   ├── icon-512.png          (generated via GitHub Actions or local Node)
│   ├── icon-maskable-512.png (generated via GitHub Actions or local Node)
│   └── apple-touch-icon.png  (generated via GitHub Actions or local Node)
├── scripts/
│   └── generate-icons.mjs
├── css/
│   ├── tokens.css
│   ├── base.css
│   ├── components.css
│   └── animations.css
└── js/
    ├── app.js
    ├── db.js
    ├── image-processor.js
    ├── storage-stats.js
    ├── settings.js
    └── ui.js
