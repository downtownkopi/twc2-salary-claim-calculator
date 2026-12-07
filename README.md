# TWC2 Salary Claim Calculator

An internal tool for [TWC2](https://twc2.org.sg) (Transient Workers Count Too), a Singapore
nonprofit that helps migrant workers recover wages they're legally owed but weren't paid. It
turns a caseworker's raw evidence — timesheets, an IPA (In-Principle Approval) letter, bank
statements, medical bills — into a filled salary-calculation spreadsheet and a printable claim
breakdown, without hand-transcribing every timesheet row first.

## The problem

Wage-claim evidence is almost always messy: handwritten paper timesheets in mixed languages,
photographed at odd angles, spanning many months. Figuring out what's owed means applying the
Employment Act 1968's overtime/rest-day/public-holiday rules to every date — previously done by
hand-copying each page into a spreadsheet, which doesn't scale and is itself error-prone. This
tool automates the reading/extraction while keeping a human reviewing every result before it's
used — it assists a claim, it doesn't decide one.

## How it works

1. **Upload** — timesheets + IPA letter (required), bank statements + medical bills (optional).
2. **Preview** — thumbnails for rotation/page-exclusion checks before the real scan runs.
3. **Process** — a vision model reads each page; timesheet pages are scanned 3x independently and
   cross-checked before being trusted (see below).
4. **Review** — results stream in page-by-page; caseworker edits any row, with every dollar figure
   computed client-side off the reviewed rows.
5. **Export** — a Worker Personal Details breakdown exports as DOCX/PDF.

```mermaid
flowchart LR
    A[Upload evidence] --> B[Preview]
    B --> C[Process<br/>vision-model extraction]
    C --> D[Review<br/>caseworker edits rows]
    D --> E[Export findings]
```

## How extraction works

```mermaid
flowchart TD
    P[Page image] --> CTX[Page context pass<br/>month/year, data model]
    CTX --> S1[Attempt 1] & S2[Attempt 2] & S3[Attempt 3]
    S1 & S2 & S3 --> R[Reconcile<br/>unanimity / majority]
    R --> V[Verify disputed dates<br/>on the page]
    V -->|fails| FB[Re-scan w/ fallback model] --> OUT[Result]
    V -->|passes| OUT
```

Three independently-seeded attempts per timesheet page (`lib/reconcile.ts`) mean a systematic
model bias — e.g. repeating a previous row's value on a dense table — shows up as disagreement
instead of being silently reproduced. IPA extraction (one printed document, not a handwritten
table) skips this and runs a single deterministic pass. Timesheet batches run as background jobs
(`lib/jobs/`) since real scans take 15–20+ minutes — the browser polls and renders each page as
it finishes.

## Employment Act rules

`docs/employment-act-1968-rules.md` and `docs/singapore-public-holidays-2025-2026.md` are
reference material on the Act's overtime/rest-day/public-holiday pay rules and gazetted holiday
dates. Not yet wired into automatic dollar calculations — tracked as future work.

## Models used

All extraction goes through `sendVisionRequest`/`sendVisionRequestWithTools`
(`lib/ocr/visionClient.ts`), calling **`xiaomi/mimo-v2.6-flash`** (`PRIMARY_VISION_MODEL`) via
[OpenRouter](https://openrouter.ai) by default — see that file's own comments for the model-choice
history (why v2.5 was dropped, what was compared against what, and why). `FALLBACK_VISION_MODEL`
(`qwen/qwen3-vl-235b-a22b-instruct`) is a genuinely different model, escalated to only when every
agreeing primary-model attempt returns zero rows. Calls are traced via
[LangSmith](https://smith.langchain.com) when configured.

## Architecture

```mermaid
flowchart LR
    UI[public/index.html] -->|upload / poll| Server
    subgraph Server["server.ts (Express)"]
        JOBS[lib/jobs] --> OCR[lib/ocr] --> RECON[lib/reconcile.ts]
        XLSX[lib/xlsx.ts]
        DOCX[workerDetailsDocx/Pdf.ts]
    end
    OCR -->|vision requests| OR[OpenRouter]
    Server --> DB[(local SQLite —<br/>data/history.sqlite)]
    Server --> LS[LangSmith]
```

See `docs/architecture.md` for the full end-to-end diagram and a purpose-by-purpose breakdown of
every library/cloud service this app actually uses.

Sits behind an SSO gate keyed off `camans.twc2.org.sg`'s login (shared JWT cookie on
`.twc2.org.sg`) — a caseworker signed into the main case-management system doesn't need to log in
again here. See top of `server.ts`.

## Getting started

```bash
npm install
npm run server   # loads .env, runs on :3002 by default
```

| Variable | Required | Purpose |
|---|---|---|
| `OPENROUTER_API_KEY` | yes | Vision model calls |
| `JWT_ACCESS_TOKEN_SECRET` | yes | Verifying the shared SSO cookie |
| `LANGSMITH_API_KEY`/`_TRACING`/`_ENDPOINT`/`_PROJECT` | no | Tracing |
| `DISABLE_SSO` | no | `true` skips the SSO gate locally (non-production only) |
| `PORT` | no | Defaults to `3002` |
