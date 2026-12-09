# ImageVault (v1.0 — Phase 2 Step 2.2)

**ImageVault** is a lightweight, mobile-first Progressive Web App (PWA) designed with a futuristic Black + Neon Green (`#05070A` / `#00FF88` / `#063D2A`) glassmorphism interface. Phase 1 provides the client-side IndexedDB v2 vault and offline App Shell; Phase 2 Step 2.2 establishes the foundational **Cloudflare Pages Functions** backend structure.

> **Current Implementation Stage:** Phase 1 (Approved) + Phase 2 Step 2.2 (Backend Foundation)  
> **Not Yet Implemented:** R2 uploads/storage, D1 schema/migrations, album creation/sharing, public image delivery, and owner authentication.

---

## Project Structure

```text
imagevault/
├── index.html
├── manifest.json
├── sw.js
├── _headers                 (Static asset headers on Cloudflare Pages)
├── _routes.json               (Limits Pages Functions routing strictly to /api/*)
├── wrangler.toml              (Cloudflare Pages local/deploy config)
├── package.json               (Zero dependencies; enables ESM for node --test)
├── README.md
├── .github/
│   └── workflows/
│       └── generate-icons.yml
├── functions/
│   └── api/
│       ├── _middleware.js     (CORS, preflight, security headers, error boundary)
│       ├── health.js          (GET /api/health)
│       ├── [[path]].js        (JSON 404 fallback for unknown /api/* routes)
│       └── _lib/
│           ├── cors.js        (Origin allowlist enforcement; no wildcard *)
│           ├── env.js         (Safe boolean env & binding availability checks)
│           ├── errors.js      (Centralized ApiError & safe 500 masking)
│           ├── response.js    (Consistent JSON envelope & API security headers)
│           └── validation.js  (Method, query, Content-Type, and payload limits)
├── tests/
│   └── api-step-2-2.test.mjs  (Zero-dependency Node Web API unit tests)
├── icons/
├── scripts/
├── css/
└── js/
