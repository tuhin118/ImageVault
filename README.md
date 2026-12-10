# ImageVault (v1.0 — Phase 2 Step 3.1)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) designed with a futuristic Black + Neon Green (`#05070A` / `#00FF88` / `#063D2A`) glassmorphism interface. Phase 1 provides the client-side IndexedDB v2 vault and offline App Shell; Phase 2 builds the Cloudflare Pages Functions backend foundation (Step 2.2), Automated API Tests (Step 2.3), and Cloudflare D1 Database Schema & Access Layer (Step 3.1).

> **Current Implementation Stage:** Phase 1 (Approved) + Phase 2 Step 2.2 & 2.3 (Completed) + Step 3.1 (D1 Schema & Data Access Layer)  
> **Not Yet Implemented:** R2 storage operations, image upload API, album publishing API, public album page, share URL endpoint, and owner authentication/session management.

---

## Project Structure

```text
imagevault/
├── index.html
├── manifest.json
├── sw.js
├── _headers                 (Static asset headers on Cloudflare Pages)
├── _routes.json               (Limits Pages Functions routing strictly to /api/*)
├── wrangler.toml              (Cloudflare Pages & D1 binding config)
├── package.json               (Zero dependencies; enables ESM for node --test)
├── README.md
├── migrations/
│   └── 0001_initial_schema.sql (D1 albums & album_images schema + indexes)
├── .github/
│   └── workflows/
│       ├── api-tests.yml      (Automated Node test runner on push/PR/dispatch)
│       └── generate-icons.yml (Mobile-friendly PNG icon generator)
├── functions/
│   └── api/
│       ├── _middleware.js     (CORS, preflight, security headers, error boundary)
│       ├── health.js          (GET /api/health)
│       ├── [[path]].js        (JSON 404 fallback for unknown /api/* routes)
│       └── _lib/
│           ├── cors.js        (Origin allowlist enforcement; no wildcard *)
│           ├── database.js    (D1 binding guard, prepared statements, masked errors)
│           ├── env.js         (Safe boolean env & binding availability checks)
│           ├── errors.js      (Centralized ApiError & safe 500 masking)
│           ├── response.js    (Consistent JSON envelope & API security headers)
│           └── validation.js  (Method, query, Content-Type, and payload limits)
├── tests/
│   ├── api-step-2-2.test.mjs  (Step 2.2 API foundation tests)
│   └── d1-step-3-1.test.mjs   (Step 3.1 D1 access layer & migration tests)
├── icons/
├── scripts/
├── css/
└── js/
