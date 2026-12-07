# Architecture

End-to-end flow of how a caseworker's uploaded evidence becomes a reviewed wage claim. This is a
more detailed companion to the summary diagram in the main `README.md`.

## Full request lifecycle

```mermaid
flowchart TD
    subgraph Browser["Browser — public/index.html (single-page app, no build step)"]
        UP[Upload: timesheets / IPA / bank statements /<br/>medical bills / medical certs / payslips]
        PREVIEW[Pre-submit staging grid<br/>rotate / exclude pages before scanning]
        POLL[Poll job status<br/>render pages as they finish]
        REVIEW[Review UI<br/>edit any row, hover → source highlight]
        EXPORT_UI[Export: fill calculation.xltx,<br/>Worker Personal Details DOCX/PDF]
        UP --> PREVIEW --> SUBMIT[POST /api/process etc.]
    end

    subgraph Auth["SSO gate (server.ts top)"]
        JWT[Verify shared JWT cookie<br/>on .twc2.org.sg<br/>DISABLE_SSO=true skips locally]
    end

    SUBMIT --> JWT --> Server

    subgraph Server["server.ts (Express)"]
        ROUTES["/api/process, /api/bank-statement,<br/>/api/medical-bills, /api/medical-certificates,<br/>/api/payslips, /api/preview,<br/>/api/claims/:id/*, /api/export-*"]
        ROUTES --> JOBRUNNER
    end

    subgraph JobLayer["lib/jobs/* — one in-memory Map<jobId, job> per scan type"]
        JOBRUNNER["runProcessJob / runBankStatementJob /<br/>runMedicalBillsJob / runMedicalCertificateJob /<br/>runPayslipJob (background, not request-blocking)"]
        PAGES[loadPagesForFile<br/>PDF/image → per-page PNGs]
        JOBRUNNER --> PAGES
    end

    PAGES --> CTX

    subgraph Pipeline["Vision extraction (lib/ocr/*, lib/ipa.ts, lib/*.ts per type)"]
        CTX["extractPageContext<br/>(timesheet only) — month/year header,<br/>isTimesheet?, dataModel hint"]
        CTX --> ATT1 & ATT2 & ATT3
        ATT1["Attempt 1<br/>temp 0"] & ATT2["Attempt 2<br/>temp 0.3"] & ATT3["Attempt 3<br/>temp 0.5"]
        ATT1 & ATT2 & ATT3 --> AGENT["Agentic loop (timesheet default)<br/>lib/ocr/agentLoop.ts — tools:<br/>cropRegion, getTargetWorker,<br/>describeShape, emitRows(+tableAnchor),<br/>flagForHuman"]
        AGENT --> VISION["sendVisionRequestWithTools /<br/>sendVisionRequest (lib/ocr/visionClient.ts)"]
        IPA_CLASSIFY["classifyIpaPage — picks the right page<br/>of a multi-page IPA upload"] --> VISION
        VISION -->|"OpenRouter API"| MODEL[("xiaomi/mimo-v2.5<br/>vision-language model")]
    end

    VISION -.->|traced| LS[(LangSmith)]

    ATT1 & ATT2 & ATT3 --> RECON

    subgraph Reconcile["lib/reconcile.ts"]
        RECON["reconcileAttempts /<br/>reconcileRosterAttempts /<br/>reconcileGridAttempts<br/>— unanimous → majority → flagged default"]
        BBOX["bbox resolution: tableAnchor<br/>interpolation → self-reported →<br/>tight-crop fallback → none"]
        RECON --> BBOX
    end

    RECON --> XLSX

    subgraph BusinessLogic["lib/xlsx.ts + lib/tierCondition.ts"]
        XLSX["buildReviewRows — groups by date,<br/>single/multi-shift, warnings<br/>(dropped_disagreement, missing_data,<br/>flagged_review, ambiguous_month, ...)"]
        TIER["Non-fixed-allowance tier conditions<br/>(caseworker English → expression)"]
    end

    XLSX --> JOBRESULT[job.result: pageReviews,<br/>reviewRows, warnings, costUsd]
    JOBRESULT --> POLL

    POLL --> REVIEW
    REVIEW -->|"rescan one page"| JOBRUNNER
    REVIEW --> EXPORT_UI

    subgraph Persistence["lib/history.ts — better-sqlite3 (data/history.sqlite)<br/>+ per-scan page images on local disk (data/images/)"]
        DB[("claims, scans tables<br/>— one row per saved scan,<br/>result_json blob")]
    end

    JOBRESULT -->|"on completion"| DB
    DB --> HISTORY["History/Admin views<br/>— list, reopen, edit, delete, cost summary"]
    HISTORY --> REVIEW

    EXPORT_UI --> EXPORTSRV["/api/export-docx, /api/export-pdf<br/>(server.ts)"]
    EXPORTSRV --> DOCX["lib/workerDetailsDocx.ts /<br/>workerDetailsPdf.ts<br/>— formats client-computed totals only,<br/>no money math happens server-side here"]
    DOCX --> FILE[("Breakdown.docx / .pdf<br/>streamed back to browser")]
```

## Layer-by-layer

### Client — `public/index.html`
One large file, no build step or framework. Handles all 5 upload types (timesheets, IPA, bank
statements, medical bills, medical certificates, payslips), a pre-submit staging grid (rotate/
exclude pages before the real scan runs), polling a job's progress, rendering/editing extracted
rows, the hover-highlight that shows roughly where a row was read from on the source image, and
building the export payload (every dollar figure is computed **client-side** off the reviewed
rows — the server only extracts and reconciles raw data, it never applies Employment Act math).

### Auth — SSO gate (`server.ts`, top)
Verifies a shared JWT cookie issued by `camans.twc2.org.sg`'s login, scoped to `.twc2.org.sg` —
a caseworker already signed into the main case-management system doesn't need a separate login
here. `DISABLE_SSO=true` skips this locally (non-production only).

### Server routing — `server.ts`
Express routes per scan type (`/api/process`, `/api/bank-statement`, `/api/medical-bills`,
`/api/medical-certificates`, `/api/payslips`), a shared `/api/preview` (thumbnail staging pass),
per-claim history routes (`/api/claims/:groupId/*` — rescan a page, edit fields, delete), export
routes (`/api/export-docx`, `/api/export-pdf`), and a few text-LLM utility routes
(`/api/translate-tier-condition`, `/api/parse-tier-conditions`).

### Job layer — `lib/jobs/*`
Each scan type has its own job runner (`runProcessJob` for timesheets, `runBankStatementJob`,
`runMedicalBillsJob`, `runMedicalCertificateJob`, `runPayslipJob`) and its own in-memory
`Map<jobId, job>` (not persisted until done — a server restart mid-scan loses in-flight jobs).
Jobs run in the background; the client polls a status endpoint and renders pages incrementally as
each one finishes, since a real multi-file scan can take 15–20+ minutes. `lib/jobs/shared.ts`
holds cross-type constants (`SUPPORTED_YEARS`, `SCAN_TEMPERATURES`, upload size limits, a
concurrency-limited page runner).

### Vision extraction — `lib/ocr/*`, `lib/ipa.ts`, `lib/bankstatement.ts`, `lib/payslips.ts`, etc.
- **Page context** (`lib/ocr/pageScan.ts`'s `extractPageContext`, timesheets only): one cheap,
  deterministic pass per page — is this genuinely a timesheet page, what data model does it use
  (clock times / hours-only / punch log / worker roster), and any printed month/year header.
- **IPA page picking** (`lib/ipa.ts`'s `classifyIpaPage`): for a multi-page IPA upload, classifies
  each candidate page and picks the first one that actually states the declared terms, instead of
  always assuming page 1.
- **3x reconciliation** (timesheets): every page is scanned 3 independent times
  (`SCAN_TEMPERATURES` — one temperature-0 deterministic pass, two higher-temperature passes), so a
  systematic model bias shows up as disagreement between attempts instead of being silently
  reproduced identically 3 times.
- **Agentic loop** (`lib/ocr/agentLoop.ts`, the default timesheet extraction path): instead of one
  fixed prompt, the model gets tools — `cropRegion` (zoom into an illegible region),
  `getTargetWorker` (for roster-shaped pages), `describeShape`, and the terminal `emitRows` (now
  also optionally reporting `tableAnchor`, a few calibration points used to geometrically place the
  row-highlight box) or `flagForHuman`.
- **Transport**: every vision call funnels through `sendVisionRequest`/`sendVisionRequestWithTools`
  (`lib/ocr/visionClient.ts`) → OpenRouter → `xiaomi/mimo-v2.5`. All calls are wrapped in
  LangSmith's `traceable()` when `LANGSMITH_API_KEY`/`_TRACING` are set.

### Reconciliation — `lib/reconcile.ts`
Per date, merges the 3 attempts: unanimous agreement wins cleanly; a 2-of-3 strict majority wins
flagged as a guess; otherwise a date is dropped with a `dropped_disagreement` warning (or, in
lenient fallback, a flagged default shift). Also resolves each row's highlight `bbox`: a
`tableAnchor`-interpolated position takes priority, falling back to the model's own self-reported
box, then the tightest `cropRegion` the model actually used during that page's scan, then nothing.

### Business rules — `lib/xlsx.ts`, `lib/tierCondition.ts`
`buildReviewRows` groups reconciled entries by date (single-shift row, or a flagged multi-shift
collapse), and the whole pipeline accumulates typed warnings (`dropped_disagreement`,
`missing_data`, `flagged_review`, `skipped_invalid`, `scan_quality`, `system`,
`outside_claim_period`, `ambiguous_month`) that get attached to the page/date they concern, or
surfaced as a claim-level banner when they aren't tied to either. `tierCondition.ts` turns a
caseworker's plain-English non-fixed-allowance rule into a structured expression the client
re-validates before use.

### Persistence — `lib/history.ts`
Local SQLite (`better-sqlite3`, `data/history.sqlite`) holds `claims` and `scans` tables — one row
per saved scan, with the full `result_json` blob (pages, rows, warnings, cost) plus metadata for
the history/admin list and cost-summary views. Each scan's page images live as individual PNG
files on local disk (`data/images/<scanId>/page-N.png`), referenced from `result_json` rather than
embedded in it.

### Export — `/api/export-docx`, `/api/export-pdf`
The browser has already computed every dollar figure the Worker Personal Details document needs
(basic pay, allowances, overtime, rest days, public holidays — all client-side, off the reviewed
rows). These two endpoints only format that already-computed payload into a DOCX or PDF
(`lib/workerDetailsDocx.ts` / `workerDetailsPdf.ts`) — no calculation happens here, and this is the
only export format that actually exists today (see below).

## Notable things *not* currently wired up

- `@google-cloud/firestore`/`@google-cloud/storage` are declared as dependencies (and an older
  README draft describes a feedback-loop corpus built on them), but nothing in `lib/` or
  `server.ts` currently imports or uses them — there is no live feedback-loop/flagged-pages
  persistence today, only the local SQLite history above.
- `exceljs`/`jszip` are likewise declared but unused — there is no `calculation.xltx` spreadsheet
  template anywhere in this repo, and no code path (client or server) fills one, despite an older
  README draft describing that as the export format. `lib/xlsx.ts`, despite its filename, contains
  no spreadsheet file I/O at all — it's pure business logic (`ReviewRow`/`WarningCategory` types,
  `buildReviewRows`). The DOCX/PDF Worker Personal Details document above is the only real export.

## Tools, libraries, and cloud services

### Runtime dependencies (`package.json`)

| Package | Purpose | Used? |
|---|---|---|
| `express` | HTTP server + routing — the entire `server.ts` API | ✅ |
| `multer` | Express middleware parsing multipart file uploads (timesheets, IPA, bank statements, etc.) | ✅ |
| `cookie-parser` | Reads the SSO JWT cookie off incoming requests | ✅ |
| `jsonwebtoken` | Verifies/decodes the shared SSO JWT from `camans.twc2.org.sg` | ✅ |
| `@openrouter/sdk` | Client for [OpenRouter](https://openrouter.ai), the gateway used for every vision-model and text-LLM call | ✅ |
| `langsmith` | Tracing/observability — `traceable()` wraps every vision call so prompt/response/latency/cost shows up on the LangSmith dashboard | ✅ |
| `better-sqlite3` | Synchronous embedded SQLite driver — backs all of `lib/history.ts` (claims, scans, cost summaries) | ✅ |
| `sharp` | Image processing: resizing pages for display, rotating pages, cropping a region (the agentic loop's `cropRegion` tool), reading image metadata | ✅ |
| `pdf-to-img` | Renders an uploaded PDF's pages to PNGs before they can be sent to the vision model | ✅ |
| `piscina` | Worker-thread pool — runs PDF-to-image rendering (`lib/ocr/pdfRenderWorker.ts`) off the main event loop so it doesn't block request handling during a large batch | ✅ |
| `docx` | Generates the Worker Personal Details `.docx` export (`lib/workerDetailsDocx.ts`) | ✅ |
| `pdfkit` | Generates the Worker Personal Details `.pdf` export (`lib/workerDetailsPdf.ts`) | ✅ |
| `@google-cloud/firestore` | Declared for a feedback-loop corpus described in an older README draft | ❌ unused |
| `@google-cloud/storage` | Declared for the same feedback-loop corpus (flagged-page image storage) | ❌ unused |
| `exceljs` | Declared, presumably for filling a spreadsheet export template | ❌ unused |
| `jszip` | Declared, likely a transitive need for the same planned spreadsheet export | ❌ unused |

### Dev dependencies

| Package | Purpose |
|---|---|
| `tsx` | Runs TypeScript directly (`--require tsx/cjs`) — no separate build/compile step for `server.ts` or scripts |
| `typescript` | Type-checking only (`npx tsc --noEmit`) — nothing is compiled to JS for runtime, `tsx` handles that |
| `vitest` | Test runner for everything under `test/` |
| `@types/*` | Type definitions only, no runtime effect |

### External/cloud services (not npm packages — called over the network)

| Service | Purpose |
|---|---|
| **OpenRouter** | Hosted gateway/router to the actual vision-language model doing every page read — chosen for model flexibility without juggling multiple providers' own SDKs/keys directly |
| **`xiaomi/mimo-v2.5`** (via OpenRouter) | The vision-language model itself — reads every page image and answers in structured JSON/tool calls |
| **LangSmith** | Hosted tracing dashboard — every vision call's prompt, response, latency, and cost, visible per-run; opt-in via `LANGSMITH_API_KEY`/`_TRACING`/`_ENDPOINT`/`_PROJECT` |
| **TWC2 SSO** (`camans.twc2.org.sg`) | Not called directly by this app — it's the login system whose shared JWT cookie (`.twc2.org.sg`) this app verifies, so a caseworker already signed into the main case-management system doesn't need a second login |
