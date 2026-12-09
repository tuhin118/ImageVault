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
- **Memory & Pixel-Bomb Protection:**
  - Pre-decode binary header inspection (PNG, GIF, JPEG, WebP) + post-decode dimension guards.
  - Limits: `25 MB` max file size, `8192 px` max width/height, `50.5 MP` max total pixels.
  - Sequential processing, immediate `bitmap.close()`, and explicit canvas buffer release (`width = 0; height = 0`).
- **Real Storage Usage Metrics:** Uses actual IndexedDB byte totals (Originals + Previews + Thumbnails) paired with `navigator.storage.estimate()`.
- **Mobile-First Performance Mode:** Optional Low-Power toggle disables `backdrop-filter` blur and animations on budget GPUs.
- **Offline-Ready PWA:** App Shell caching, installability, and automatic update detection that safely defers reloads while image processing is active.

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
