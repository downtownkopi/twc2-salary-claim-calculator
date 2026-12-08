import * as path from "path";
import {
    scanPageImage,
    extractJsonBlock,
    cropIntoBands,
    extractPageContext,
    verifyDatesOnPage,
    resizeForDisplay,
    rotateImage,
    PRIMARY_VISION_MODEL,
    FALLBACK_VISION_MODEL,
    combineHints,
    type PageDataModel,
    type PagedImages,
} from "../ocr";
import { buildReviewRows, MONTH_ABBR, type TimeEntry, type FillWarning, type RestDay } from "../xlsx";
import { reconcileAttempts, reconcileRosterAttempts, reconcileGridAttempts, coerceBbox, type ParsedEntry, type RosterPageAttempt, type RosterRow, type RosterReconciledEntry, type GridPageAttempt } from "../reconcile";
import { extractIpaFields, classifyIpaPage, type IpaFields } from "../ipa";
import { buildPrompt } from "../timesheetPrompt";
import { buildRosterPrompt } from "../rosterPrompt";
import { runAgentLoop, type AgentEvent, type AgentLoopResult, type ShapeFamily } from "../ocr/agentLoop";
import type { WorkerMatchConfidence } from "../workerMatch";
import { persistScan, appendScanPages } from "../history";
import {
    loadPagesForFile,
    SUPPORTED_YEARS,
    SCAN_TEMPERATURES,
    runSequentially,
    BANDS_PER_PAGE,
    JOB_TTL_MS,
    MAX_PAGES_PER_JOB,
    MAX_PAGE_CONCURRENCY,
    USE_AGENTIC_DISCOVERY,
    checkPageCount,
    cleanupJobDir,
    jobPagesDir,
} from "./shared";

// Rotation degrees a human confirmed in the pre-scan staging step (public/index.html), keyed so
// /api/process can look up which page they apply to. pdfs are keyed "<fileIndex>-<pageIndex>"
// since there can be several multi-page files; ipa is a single number since only its first page is
// ever used downstream (../ipa.ts).
// ipa is keyed by page INDEX (as a string, e.g. "0", "1") same convention as pdfs — the IPA upload
// can be a multi-page file (a cover letter, the actual approval page, maybe an annex), and a human
// may need to rotate more than one of those pages while staging it, not just page 0.
export type RotationMap = { pdfs?: Record<string, number>; ipa?: Record<string, number> };

// A page's own image + everything read from it so far, in the exact shape public/index.html
// already knows how to render — used both as a live in-progress snapshot (pushed as each page
// finishes scanning) and as the authoritative final version (once the whole job is done, which
// additionally has coverage-check warnings attached — see the end of runProcessJob).
export type PageReview = {
    source: string;
    image: string;
    // Which uploaded file (0-indexed, upload order) and which page within it (0-indexed) this
    // review came from — lets the client build this page's "Rotate + Rescan" key directly from the
    // scan result itself, rather than depending on a separate positional zip against the
    // /api/preview staging data (see pageImages' own comment above, where this is set).
    fileIndex: number;
    pageIndex: number;
    entries: { date: string; type: string;[k: string]: unknown }[];
    warnings: FillWarning[];
    dataModel: PageDataModel;
    pageContext: string;
    // This page's own resolved claim year/month, straight from extractPageContext's page-level
    // header read — independent of whether any individual DAY on the page actually produced a row.
    // Lets public/index.html's detectAndInsertMissingDays recognize "this page covers November
    // 2026" even for a genuinely blank template (zero rows at all), which the row-date-only
    // fallback it already has can't do on its own. null when this page printed no usable
    // year/month label (see resolvedYearBySource/resolvedMonthBySource's own comments).
    resolvedYear: number | null;
    resolvedMonth: number | null;
    modelsUsed: string[]; // every model that touched this page — always PRIMARY_VISION_MODEL, plus FALLBACK_VISION_MODEL if that page's escalation step ran
    // Only set when dataModel is "worker_roster" — every non-struck-through worker row seen across
    // scan attempts (deduped by name), how confidently the target worker was auto-matched, and the
    // page's own resolved date (kept even when no worker was confidently matched, so a manually
    // picked row can still be built into a full YYYY-MM-DD entry) — lets public/index.html render a
    // picker to override the match if it's wrong or missing.
    rosterMatch?: { confidence: WorkerMatchConfidence; allRows: RosterRow[]; date: string | null; matchedRowIndex: number | null };
    // Only set when the agentic attempts disagreed on what KIND of record this page's dates are
    // (clock in/out times vs total hours worked), not just the exact digits — see
    // detectInterpretationDisagreement. Lets public/index.html group same-conflictType pages across
    // the whole document into one caseworker resolution, then rescan just those pages with the
    // caseworker's answer as a hint (lib/ocr/agentLoop.ts's interpretationHint).
    interpretationDisagreement?: InterpretationDisagreement;
};

export type InterpretationDisagreement = {
    conflictType: string; // e.g. "times_vs_hoursWorked" — used for grouping pages client-side
    candidates: { attemptIndex: number; rows: ParsedEntry[] }[]; // each attempt's full extracted rows for this page
};

// /api/process kicks off a scan as a background job (12 real-world pages can take 15-20+ minutes
// sequentially) and returns a jobId immediately rather than holding the HTTP request open the
// whole time — a connection held open that long is fragile (proxies/networks can drop it), and it
// gave the browser zero visibility into per-page progress. public/index.html polls
// GET /api/process/:jobId to render each page's card as soon as that page finishes, instead of
// waiting for the entire batch.
export type ProcessJob = {
    status: "running" | "done" | "error" | "cancelled";
    pages: PageReview[]; // grows live while running; replaced with the authoritative final list once done
    result: Record<string, unknown> | null; // set once status is "done" — same shape /api/process used to return directly
    error: string | null;
    // Live "what the agent is doing" feed (lib/ocr/agentLoop.ts), only populated when
    // USE_AGENTIC_DISCOVERY is on — grows live during the scan, same polling model as `pages`.
    // Capped at push time (see the agentic branch in processPage below) so a long job with many
    // pages' worth of tool-call turns doesn't grow this unbounded.
    events: AgentEvent[];
    // Not serialized to the client — set by server.ts on job creation, aborted by the cancel
    // endpoint. Threaded down into every vision call so an in-flight request actually cancels.
    controller: AbortController;
    // Also not serialized to the client — set by server.ts on job creation (from the SSO JWT),
    // read back once the scan finishes purely to persist it to history. See lib/history.ts.
    userId: number;
    userFullname: string;
    userEmail: string;
};
// Named processJobs, not jobs — the per-page scan loop below already uses a local variable
// called `jobs` for its band x temperature attempt list, and shadowing that would be a landmine.
export const processJobs = new Map<string, ProcessJob>();
// Called once runProcessJob's promise settles (success or error — see server.ts's
// `.finally(() => scheduleJobCleanup(jobId))`), so this is the single point every exit path funnels
// through. The rendered-page temp dir is reclaimed right away (disk, not worth holding for the full
// TTL); the small in-memory job entry itself still waits out JOB_TTL_MS, so a client polling
// GET /api/process/:jobId a bit late still gets the final result.
/** Schedules a process job's entry to be evicted from {@link processJobs} after {@link JOB_TTL_MS}, and reclaims its temp page dir immediately. */
export function scheduleJobCleanup(jobId: string) {
    cleanupJobDir(jobPagesDir(jobId));
    setTimeout(() => processJobs.delete(jobId), JOB_TTL_MS);
}

// The actual scan/reconcile/fill-prep pipeline — everything /api/process's handler used to do
// inline before returning res.json() directly. Now runs detached from the request that started
// it (see server.ts's /api/process handler), mutating the processJobs entry in place as it goes so
// GET /api/process/:jobId always reflects current progress.
/**
 * Runs the full timesheet scan/reconcile pipeline for one `/api/process` job: resolves each page's
 * claim year, scans every page (band x temperature fan-out, cross-attempt reconciliation, date
 * verification, fallback-model escalation on disputed dates), and writes the final result into
 * `processJobs.get(jobId)`.
 *
 * @param jobId - The job's id in {@link processJobs} (already set to `"running"` by the caller).
 * @param claimId - Groups this scan together with any other scan types submitted in the same
 * combined "Extract details" click (see lib/history.ts's `claims` table) — forwarded straight into
 * persistScan at the end of this function.
 * @param files - The uploaded timesheet files.
 * @param ipaFile - The uploaded IPA letter, if any.
 * @param rotations - Human-confirmed page rotations from the pre-scan staging step.
 * @param excludedPages - Pages dropped by the caseworker in staging, keyed `"<fileIndex>-<pageIndex>"`.
 * @param excludedIpaPages - IPA pages dropped by the caseworker in staging (page indices) — the IPA
 * upload can span several pages; the first page NOT in this set is the one actually used.
 * @param standardBreakHours - The caseworker's declared standard meal break.
 * @param fallbackYear - Only set by the single-page "Rotate + Rescan" flow (public/index.html) —
 * that request deliberately excludes every OTHER page of the file (to avoid re-scanning/re-billing
 * pages that were already fine), which means the neighbor-page year-inference below has nothing to
 * borrow from. The client already knows what year that page's rows used the first time around, so
 * it resends it here as a last-resort fallback, used only if this page still can't resolve a year
 * on its own even after being rescanned (e.g. the rotation fix was needed for the date header
 * itself). A normal full-batch job never passes this — every page there can still borrow from a
 * real neighbor.
 * @param interpretationHint - A caseworker-authored note on how to read this document: either an
 * answer to a structural interpretation question the agentic loop flagged (see
 * `detectInterpretationDisagreement` below), e.g. "Qty/Amount columns are clock in/out times, not
 * hours+dollars"; free text typed into the single-page "Rescan" popup; or free text typed into the
 * main form's upfront "Reading notes for this scan" field (public/index.html), sent on the very
 * first scan attempt rather than after the fact. Forwarded into every agentic-path page this
 * request scans (see lib/ocr/agentLoop.ts's `interpretationHint` param), the non-agentic buildPrompt
 * path (see lib/timesheetPrompt.ts's `interpretationHint` param), and into the IPA extraction below.
 * @param claimStartDate - The caseworker's declared claim period start (YYYY-MM-DD), if declared.
 * Any extracted entry/rest day/hours-row dated before this is dropped (with an `outside_claim_period`
 * warning) before it reaches reviewRows/scanOutput/pageReviews — never displayed, not just filtered
 * client-side.
 * @param claimEndDate - Same as {@link claimStartDate} but for the declared claim period end,
 * inclusive.
 */
export async function runProcessJob(
    jobId: string,
    claimId: string,
    // Set only by `POST /api/claims/:groupId/append` when this claim already has a timesheet scan —
    // merges these newly-scanned pages/rows into that EXISTING scan row (via `appendScanPages`)
    // instead of inserting a brand-new one. `undefined` for every normal fresh "Extract details"
    // submit, which always inserts.
    appendToScanId: string | undefined,
    files: Express.Multer.File[],
    ipaFile: Express.Multer.File | undefined,
    rotations: RotationMap,
    excludedPages: Set<string>,
    excludedIpaPages: Set<number>,
    standardBreakHours: number,
    fallbackYear?: number,
    signal?: AbortSignal,
    interpretationHint?: string,
    // The caseworker's declared claim period (public/index.html's contractStartDate/contractEndDate
    // fields), YYYY-MM-DD, inclusive on both ends. Undefined means that bound wasn't declared — never
    // treat an undefined bound as "today" or any other default, just skip filtering on that side.
    // Any extracted entry/rest day/hours-row outside this range is dropped before it ever reaches
    // reviewRows/scanOutput/pageReviews, so there is no code path where a date outside the declared
    // claim period can appear on the right-hand review table — see the filter below.
    claimStartDate?: string,
    claimEndDate?: string,
    // A note attached to one SPECIFIC uploaded file (public/index.html's per-file note inputs),
    // keyed by that file's 0-indexed position in `files` — distinct from `interpretationHint`
    // (applies identically to every file in the batch). Combined per-page via
    // lib/ocr/visionClient.ts's combineHints, looked up by each page's own `fi` (file index,
    // already in scope at every prompt-building call site below).
    perFileHints?: Record<number, string>
): Promise<void> {
    const startedAt = Date.now();

    const timeEntries: TimeEntry[] = [];
    const restDays: RestDay[] = [];
    // Days where the source page recorded a total hours-worked(+OT) figure with no FULL clock-time
    // pair — either lib/ocr.ts's PageDataModel "hours_total" (no clock times at all), or a partial
    // clock reading (e.g. a start time with no end time) alongside a separately-stated OT figure.
    // lib/xlsx.ts's buildReviewRows synthesizes a normal editable clockIn/clockOut row from these
    // (anchored on whichever clockIn is actually known, or DEFAULT_SHIFT_CLOCK_IN otherwise) rather
    // than leaving them stuck as a read-only "please enter manually" warning.
    const hoursEntries: { date: Date; clockIn: number | null; hoursWorked: number | null; otHours: number | null; source: string; guessed: boolean }[] = [];
    const warnings: FillWarning[] = [];
    // The model every timesheet-scanning call (page-context reads, scan attempts, date
    // verification) uses — now just PRIMARY_VISION_MODEL directly, same as IPA/bank-statement
    // extraction, now that all three document types are on the same model (see lib/ocr.ts). Kept as
    // its own named binding (rather than inlining PRIMARY_VISION_MODEL at each call site) so a
    // future model split between document types is a one-line change here again, not a hunt through
    // every call site.
    const timesheetModel = PRIMARY_VISION_MODEL;
    let totalCostUsd = 0; // sums OpenRouter's own reported usage.cost across every call this request makes
    // Split out by model id (e.g. PRIMARY_VISION_MODEL vs FALLBACK_VISION_MODEL) so a caseworker can
    // see how much of a job's cost came from the cheap default pass vs the fallback-model escalation
    // — the hybrid setup only pays fallback-model rates on the specific pages that needed it.
    const costByModel: Record<string, number> = {};
    function addCost(model: string, cost: number) {
        totalCostUsd += cost;
        costByModel[model] = (costByModel[model] ?? 0) + cost;
    }
    // Every page always uses PRIMARY_VISION_MODEL at least once (page-context read, if nothing
    // else); FALLBACK_VISION_MODEL is added to a page's set only if that page's escalation step
    // actually ran. Surfaced per-page in pageReviews so a caseworker can see which pages needed the
    // more expensive model, not just the job-wide total.
    const pageModelsUsed = new Map<string, Set<string>>();
    function markModelUsed(source: string, model: string) {
        const set = pageModelsUsed.get(source) ?? new Set<string>();
        set.add(model);
        pageModelsUsed.set(source, set);
    }
    // Display-only (downscaled) copy of every page, for the side-by-side review UI — keyed by the
    // same `source` string ("file.pdf p2") already used to tag every entry/warning from that page.
    // Pre-sized to pageTasks.length and written by INDEX (each page's position in upload order),
    // not push()'d, because pages now run concurrently and can finish in any order — pushing would
    // scramble page order in the final review UI to "whichever finished first" instead of the
    // order the files/pages were actually uploaded in. A page that fails before reaching its first
    // write leaves a hole, filtered out below once every page has settled.
    const pageImages: ({ source: string; image: string; fileIndex: number; pageIndex: number } | undefined)[] = [];
    // dataModel/pageContext per page, keyed by source — populated once extractPageContext runs
    // below. Carried into pageReviews purely so a later "flag this page" action (public/index.html)
    // can send this classification along with the flag, without the client having to re-derive it.
    const pageMeta = new Map<string, { dataModel: PageDataModel; pageContext: string }>();
    // Roster-match info per page, keyed by source — populated only for dataModel "worker_roster"
    // pages, carried into pageReviews so the client can render the worker-picker fallback UI.
    const pageRosterMeta = new Map<string, { confidence: WorkerMatchConfidence; allRows: RosterRow[]; date: string | null; matchedRowIndex: number | null }>();
    // Structural interpretation disagreement per page, keyed by source — populated only when the
    // agentic attempts disagreed on WHAT KIND of record a date's row is (clock-times vs total
    // hours), not just the exact values, recurring across several dates on the page. See
    // detectInterpretationDisagreement below. Carried into pageReviews so the client can group
    // same-conflictType pages into one caseworker resolution (public/index.html).
    const pageInterpretationDisagreement = new Map<string, InterpretationDisagreement>();

    // toLocalDateString, not toISOString: .toISOString() converts to UTC, which silently shifts
    // the calendar date by a day in timezones ahead of UTC (e.g. a local-midnight Sept 11 becomes
    // "2025-09-10") — exactly the class of date bug this debug output exists to help catch, so
    // shipping that here would be self-defeating. Every date elsewhere in this codebase is
    // constructed and read in local time (new Date(year, month, day)), so this matches that.
    // Declared up here (rather than down by scanOutput, where it used to live) since the live
    // per-page progress push inside the loop below needs it too.
    const toLocalDateString = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    // Builds the same {date, type, ...} shape /api/process has always returned per page, filtered
    // to one page's own source — shared by the live in-progress snapshot pushed inside the loop
    // below and the authoritative final pageReviews built after the whole loop completes.
    function entriesForSource(source: string) {
        return [
            ...timeEntries
                .filter(e => e.source === source)
                .map(e => ({
                    date: toLocalDateString(e.date),
                    type: "worked" as const,
                    clockIn: e.clockIn,
                    clockOut: e.clockOut,
                    guessed: e.guessed,
                })),
            ...restDays
                .filter(r => r.source === source)
                .map(r => ({
                    date: `${r.year}-${String(r.month).padStart(2, "0")}-${String(r.day).padStart(2, "0")}`,
                    type: "rest_day" as const,
                })),
            ...hoursEntries
                .filter(h => h.source === source)
                .map(h => ({
                    date: toLocalDateString(h.date),
                    type: "hours_worked" as const,
                    clockIn: h.clockIn,
                    hoursWorked: h.hoursWorked,
                    otHours: h.otHours,
                    guessed: h.guessed,
                })),
        ].sort((a, b) => a.date.localeCompare(b.date));
    }

    // Kicked off before the timesheet-page loop below (not awaited yet) so it runs concurrently
    // with that loop's sequential per-file/per-page work instead of adding its own latency on top.
    // An IPA is one MOM-issued document (unlike timesheets, never multiple files) — single page,
    // single deterministic extraction pass (see lib/ipa.ts), so no per-page/band/temperature
    // fan-out is needed here the way the timesheet loop needs it.
    let ipaWarning: string | null = null;
    // Resized display copy of the IPA's own page, alongside its extracted fields — public/index.html
    // shows this next to the editable salary/allowance inputs in the page-by-page review, the same
    // "verify against the source scan" pattern every timesheet page already gets.
    let ipaImage: string | null = null;
    const ipaPromise: Promise<IpaFields | null> = ipaFile
        ? (async () => {
            try {
                const images = await loadPagesForFile(ipaFile, path.join(jobPagesDir(jobId), "ipa"), MAX_PAGES_PER_JOB);
                if (images.length === 0) {
                    ipaWarning = "IPA file had no readable pages";
                    return null;
                }
                // The IPA upload can be multi-page (a cover sheet, the actual approval page, maybe an
                // annex) — only ONE page is ever actually extracted from (extractIpaFields below is a
                // single-document pass). The caseworker can already remove pages they don't want
                // scanned in the pre-submit staging grid; among whatever's left, a cheap per-page
                // classification (classifyIpaPage) picks the first one that actually looks like the
                // terms page, rather than blindly assuming page order puts it first. Skipped entirely
                // for the overwhelmingly common single-page case — no reason to spend an extra call
                // deciding between one candidate.
                const candidateIndices: number[] = [];
                for (let i = 0; i < images.length; i++) {
                    if (!excludedIpaPages.has(i)) candidateIndices.push(i);
                }
                if (candidateIndices.length === 0) {
                    ipaWarning = "every page of the IPA file was removed in the staging step — nothing left to scan";
                    return null;
                }
                let pageIdx = candidateIndices[0];
                if (candidateIndices.length > 1) {
                    const classifications = await Promise.all(
                        candidateIndices.map(async i => {
                            try {
                                const { isIpaPage, cost } = await classifyIpaPage(await images.get(i));
                                addCost(PRIMARY_VISION_MODEL, cost);
                                return { i, isIpaPage };
                            } catch {
                                // A failed classification call shouldn't eliminate this page from
                                // consideration — treat it the same as "inconclusive" (see
                                // classifyIpaPage's own permissive fallback) rather than as a hard "no".
                                return { i, isIpaPage: true };
                            }
                        })
                    );
                    const matched = classifications.find(c => c.isIpaPage);
                    pageIdx = matched ? matched.i : candidateIndices[0];
                    if (!matched) {
                        ipaWarning = "none of the IPA file's pages were confidently identified as the terms page — used the first page, please verify";
                    }
                }
                const rawPage = await images.get(pageIdx);
                const rotationDeg = rotations.ipa?.[String(pageIdx)];
                const image = rotationDeg ? await rotateImage(rawPage, rotationDeg) : rawPage;
                ipaImage = await resizeForDisplay(image, 1400);
                const { fields, cost } = await extractIpaFields(image, interpretationHint);
                addCost(PRIMARY_VISION_MODEL, cost);
                return fields;
            } catch (e: any) {
                ipaWarning = `could not process IPA document: ${e.message}`;
                return null;
            }
        })()
        : Promise.resolve(null);

    // ---- Resolve each page's own claim year before any per-row scanning starts ---------------
    // buildPrompt (below) bakes a resolved year into a page's prompt text, so it has to be known
    // before the main loop's first buildPrompt call, not discovered partway through it. Loads
    // every file's pages once here (rotated to their confirmed orientation) and the main loop
    // below reuses this same in-memory array — this isn't a second, wasted image-load pass. Only
    // extractPageContext (a cheap page-level read, the same one month-header detection already
    // relies on) runs an extra time here, once per non-excluded page, looking for a printed/typed
    // year label. See lib/ocr.ts's extractPageContext and the updated comment above buildPrompt.
    //
    // Deliberately PER-PAGE, not one job-wide majority vote — a real multi-month upload can
    // genuinely span a year boundary (e.g. Sep 2025 - Jul 2026, one sheet per month, each with its
    // own correct "Month Year" header), and a single job-wide vote would let the more numerous
    // year silently overwrite the genuinely different year on the minority pages, mislabeling
    // real, correctly-scanned data. Each page keeps its own resolved year instead.
    const imagesByFile: PagedImages[] = [];
    const fileLoadErrors = new Map<number, string>();
    const pageContextCache = new Map<string, { context: string; isTimesheet: boolean; dataModel: PageDataModel; year: number | null; month: number | null }>();
    for (let fi = 0; fi < files.length; fi++) {
        const file = files[fi];
        try {
            imagesByFile[fi] = await loadPagesForFile(file, path.join(jobPagesDir(jobId), `pdf-${fi}`), MAX_PAGES_PER_JOB);
        } catch (e: any) {
            const isImage = file.mimetype.startsWith("image/");
            fileLoadErrors.set(fi, `could not read ${isImage ? "image" : "PDF"}: ${e.message}`);
            continue;
        }
        for (let i = 0; i < imagesByFile[fi].length; i++) {
            if (excludedPages.has(`${fi}-${i}`)) continue;
            const pageRotation = rotations.pdfs?.[`${fi}-${i}`];
            if (pageRotation) await imagesByFile[fi].set(i, await rotateImage(await imagesByFile[fi].get(i), pageRotation));
            const source = `${file.originalname} p${i + 1}`;
            try {
                const result = await extractPageContext(await imagesByFile[fi].get(i), timesheetModel, signal);
                const validYear = result.year !== null && SUPPORTED_YEARS.includes(result.year) ? result.year : null;
                pageContextCache.set(source, { context: result.context, isTimesheet: result.isTimesheet, dataModel: result.dataModel, year: validYear, month: result.month });
                addCost(timesheetModel, result.cost);
                markModelUsed(source, timesheetModel);
            } catch {
                // Leave uncached — the main loop below re-attempts extractPageContext itself and
                // reports the failure there, same as it always has.
            }
        }
    }

    // Bounds vision-model cost/latency across the whole job (not memory — pdfToImages already
    // rejected any single over-limit PDF before rendering it, see loadPagesForFile above; this
    // catches several smaller files that only add up to too many pages combined).
    try {
        checkPageCount(imagesByFile.reduce((sum, p) => sum + (p?.length ?? 0), 0));
    } catch (e: any) {
        const job = processJobs.get(jobId);
        if (job) { job.status = "error"; job.error = e.message; }
        return;
    }

    // Fill in pages that had no year label of their own (common — a header is often only printed
    // once per month/section, not on every page) from the NEAREST page in the SAME FILE that did
    // have one — forward first (a header usually precedes the pages it covers), then backward for
    // any still-unresolved leading pages. Scoped to one file at a time: two separately uploaded
    // files have no guaranteed relationship to each other, so a year detected in file A must never
    // leak into file B's undated pages.
    const resolvedYearBySource = new Map<string, number>();
    // Unlike year (one stable value typically shared across a whole file), MONTH is NOT
    // forward/backward-filled from a neighboring page — a multi-page upload routinely has a
    // DIFFERENT month on each page (e.g. one calendar-month sheet per page), so borrowing a
    // neighbor's month would mislabel pages that genuinely belong to a different month. Each
    // page's own resolved month stands alone, null if that specific page printed no month header —
    // see its own use in the final pageReviews construction below (lets the client recognize "this
    // page's whole month" even when zero rows were read off it, e.g. a genuinely blank template).
    const resolvedMonthBySource = new Map<string, number>();
    // Which uploaded files have NO month of their own anywhere (every one of their pages came back
    // with resolvedMonth null) — used just below to detect the specific case where this actually
    // matters: 2+ such files sharing one single-month declared claim period would otherwise both
    // get silently anchored to the exact same dates (see resolveFallbackMonthForPage), colliding
    // every date they both happen to number the same way (near-universal for a bare 1-31 card).
    const fileHasOwnMonth: boolean[] = [];
    for (let fi = 0; fi < files.length; fi++) {
        const images = imagesByFile[fi];
        if (!images) continue;
        const sources = Array.from({ length: images.length }, (_, i) => `${files[fi].originalname} p${i + 1}`).filter(s => pageContextCache.has(s));
        let anyMonth = false;
        for (const source of sources) {
            const m = pageContextCache.get(source)!.month;
            if (m !== null) { resolvedMonthBySource.set(source, m); anyMonth = true; }
        }
        fileHasOwnMonth[fi] = anyMonth;
        let lastKnown: number | null = null;
        for (const source of sources) {
            const y = pageContextCache.get(source)!.year;
            if (y !== null) lastKnown = y;
            else if (lastKnown !== null) resolvedYearBySource.set(source, lastKnown);
            if (y !== null) resolvedYearBySource.set(source, y);
        }
        lastKnown = null;
        for (let idx = sources.length - 1; idx >= 0; idx--) {
            const source = sources[idx];
            const y = pageContextCache.get(source)!.year;
            if (y !== null) lastKnown = y;
            else if (!resolvedYearBySource.has(source) && lastKnown !== null) resolvedYearBySource.set(source, lastKnown);
        }
    }

    // A single unambiguous month from the declared claim period, used ONLY as the fallback-of-
    // last-resort for a page with no month information of its own anywhere (see
    // resolveFallbackMonthForPage below) — e.g. "1/11/2026 - 30/11/2026" resolves to 11, but a
    // multi-month period (e.g. spanning October AND November) resolves to null here, since there's
    // no single month left to safely guess for an undated page in that case.
    const claimPeriodSingleMonth =
        claimStartDate && claimEndDate && claimStartDate.slice(0, 7) === claimEndDate.slice(0, 7)
            ? Number(claimStartDate.slice(5, 7))
            : null;
    // 2+ files with no month of their own, both falling back to the SAME single-month claim
    // period, is exactly the case that silently produces colliding dates (see fileHasOwnMonth's own
    // comment) — flagged once, claim-level, not tied to any one date, rather than leaving the
    // caseworker to notice it only via a pile of "2 shifts collapsed" warnings on every shared date.
    // Only a warning, never a hard block — a caseworker who genuinely has 2 header-less files that
    // really are both the same month (e.g. two pages of one physical card, or an honest duplicate
    // they're already aware of) should still be able to proceed.
    if (claimPeriodSingleMonth !== null) {
        const headerlessFiles = files.filter((_, fi) => fileHasOwnMonth[fi] === false);
        if (headerlessFiles.length >= 2) {
            warnings.push({
                source: headerlessFiles.map(f => f.originalname).join(", "),
                reason: `${headerlessFiles.length} uploaded files (${headerlessFiles.map(f => f.originalname).join(", ")}) have no printed month/year header of their own — all of them got anchored to the single declared claim period month (${claimPeriodSingleMonth}) for any date resolution. If these files are actually DIFFERENT months, every date they both number the same way will incorrectly collide (shown as "shifts collapsed" warnings on those rows) — please verify, or scan/rescan them with distinct claim periods if they genuinely cover different months.`,
                category: "ambiguous_month",
            });
        }
    }
    // The per-row scan prompts (buildPrompt/runAgentLoop) need SOME month for every row they emit
    // — unlike year, there's no null escape hatch in the output schema, so a page that genuinely
    // has no month information anywhere (e.g. a bare day-numbers-only punch card) otherwise forces
    // the model into an uninformed guess (observed defaulting to January). Prefers this page's own
    // resolved header month; falls back to the declared claim period only when that period is
    // itself unambiguous (a single calendar month) — passed to every scan prompt as a last-resort
    // anchor, never a license to override real information actually visible on the page.
    function resolveFallbackMonthForPage(source: string): number | undefined {
        return resolvedMonthBySource.get(source) ?? claimPeriodSingleMonth ?? undefined;
    }

    // No timesheet page had a usable date header — before giving up, try the IPA letter's own Work
    // Permit validity dates (lib/ipa.ts's wpValidityStart/wpValidityEnd). Unlike a timesheet, the
    // IPA is mandatory on every single request (server.ts), so this is the one date source that's
    // always available — most useful for a timesheet-optional claim (a payslip-only case, or here,
    // an IPA scanned on its own) where there's no timesheet page to have a date header at all.
    // ipaPromise was already kicked off above and runs concurrently with the page-context loop, so
    // awaiting it here rarely adds real latency; `ipa` is reused (not re-fetched) by the `await
    // ipaPromise` further down once the promise has already settled.
    if (resolvedYearBySource.size === 0 && fallbackYear === undefined) {
        const ipaFieldsForYear = await ipaPromise;
        const ipaYear = [ipaFieldsForYear?.wpValidityStart, ipaFieldsForYear?.wpValidityEnd]
            .map(d => (d ? Number(d.slice(0, 4)) : null))
            .find((y): y is number => y !== null && SUPPORTED_YEARS.includes(y));
        if (ipaYear !== undefined) {
            fallbackYear = ipaYear;
        } else {
            const job = processJobs.get(jobId);
            if (job) {
                job.status = "error";
                job.error = "Could not detect a claim year from any uploaded page — none had a printed/typed date header (a title, filename, or form field naming the month/year), the IPA letter's own Work Permit validity dates didn't resolve to one either, and none fell in the supported range (" + SUPPORTED_YEARS.join(", ") + ").";
            }
            return;
        }
    }

    for (let fi = 0; fi < files.length; fi++) {
        const loadError = fileLoadErrors.get(fi);
        if (loadError) warnings.push({ source: files[fi].originalname, reason: loadError, category: "system" });
    }

    // Adaptive page concurrency: capped at MAX_PAGE_CONCURRENCY pages in flight at once (see
    // shared.ts — a large upload firing every page's own render-read + vision calls simultaneously
    // would spike both RAM and outbound request volume with no bound), and pageConcurrencyLimit
    // only ever ratchets DOWN from there, never back up. A page's scan attempts failing
    // (sendVisionRequest already retried 429s internally before giving up on any single attempt, so
    // a failure surfacing here means the provider was already pushed hard) halves the limit for
    // every page that hasn't started yet. Never scales back up mid-job — we can't distinguish "the
    // provider recovered" from "we just got lucky this batch" from in here, and erring toward the
    // safer, more sequential side for the rest of THIS job costs little; a fresh job starts
    // optimistic again regardless.
    const pageTasks: { fi: number; i: number }[] = [];
    for (let fi = 0; fi < files.length; fi++) {
        if (fileLoadErrors.has(fi)) continue;
        const images = imagesByFile[fi];
        for (let i = 0; i < images.length; i++) {
            if (excludedPages.has(`${fi}-${i}`)) continue; // dropped by a human in the staging preview — not a failure, nothing to warn about
            pageTasks.push({ fi, i });
        }
    }
    let pageConcurrencyLimit = Math.min(MAX_PAGE_CONCURRENCY, Math.max(1, pageTasks.length));

    // Per-file "is this whole file hard for the primary model" state (agentic path only). The
    // file's FIRST scanned page decides: if PRIMARY_VISION_MODEL comes back with zero rows there
    // (the empty-array bail-out failure mode — see the escalation logic in processPage below), the
    // rest of that SAME file skips straight to FALLBACK_VISION_MODEL (run with its own normal 2-3
    // attempt vote, not a single unvoted reading) instead of paying for a primary-model attempt
    // that's very likely to fail again — observed in practice: a dense page's failure is a property
    // of the whole document's layout, not a one-off per-page fluke (every page of
    // sample-data/137X/137X_Timesheets.pdf failed identically). A later file in the same upload
    // batch starts fresh on primary — this is scoped per uploaded file, not job-wide.
    const fileModelMode = new Map<number, "primary" | "fallback">();
    // Resolves once a file's first page has decided fileModelMode for it, so every other page of
    // that file can await it before choosing which model to scan with. Built eagerly for every file
    // that has at least one page task, not lazily on first access, so a later page's first-run
    // doesn't race the gate's own creation.
    const fileGates = new Map<number, { promise: Promise<void>; resolve: () => void }>();
    for (const fi of new Set(pageTasks.map(t => t.fi))) {
        let resolveGate!: () => void;
        const promise = new Promise<void>(r => { resolveGate = r; });
        fileGates.set(fi, { promise, resolve: resolveGate });
    }
    // pageTasks is built file-by-file (see the loop just above), so the first occurrence of each fi
    // is that file's first scanned page — not necessarily image index 0 (a human may have excluded
    // page 0 in the staging preview).
    const firstPageOrderIndexByFile = new Map<number, number>();
    pageTasks.forEach((t, idx) => {
        if (!firstPageOrderIndexByFile.has(t.fi)) firstPageOrderIndexByFile.set(t.fi, idx);
    });

    // Index into this array (rather than push) is each task's position here — i.e. upload order.
    pageImages.length = pageTasks.length;
    // Same fix applied to the LIVE progress array clients poll mid-job (see the GET handler, which
    // filters out not-yet-filled holes before sending) — otherwise the in-progress view would also
    // show pages in "whichever finished first" order instead of upload order while the job runs.
    const liveJob = processJobs.get(jobId);
    if (liveJob) liveJob.pages.length = pageTasks.length;

    // Detects a STRUCTURAL interpretation disagreement between independent agentic attempts — not
    // the normal "attempts agree it's a clock-time pair but disagree on the exact digits" noise
    // reconcileAttempts already handles via unanimity/majority/drop, but attempts disagreeing on
    // WHAT KIND of record a date's row even is (e.g. one attempt read "800/2200" as a clock in/out
    // pair, another read the same row as "8 hours worked"). A single such date could just be one
    // attempt's misread; this only flags the page when the SAME kind of field-type mismatch recurs
    // across several dates — a strong signal the attempts disagree about this document's own
    // convention (e.g. "does the Qty/Amount column mean hours or clock-times"), not about one hard
    // row. Observed live on sample-data/338M/338M_Timecards.pdf: isolated single-attempt runs on the
    // same page produced times-based and hoursWorked-based reads for the same dates.
    function detectInterpretationDisagreement(attempts: ParsedEntry[][]): InterpretationDisagreement | null {
        if (attempts.length < 2) return null;

        const fieldKindOf = (e: ParsedEntry): "times" | "hoursWorked" | "rest_day" | "none" => {
            if (e.rest_day === true) return "rest_day";
            if (e.times && e.times.length > 0) return "times";
            if (e.hoursWorked !== null && e.hoursWorked !== undefined) return "hoursWorked";
            return "none";
        };

        const maps = attempts.map(rows => {
            const m = new Map<string, ParsedEntry>();
            for (const e of rows) if (e.day !== null && e.month !== null) m.set(`${e.month}-${e.day}`, e);
            return m;
        });
        const allKeys = new Set<string>();
        for (const m of maps) for (const k of m.keys()) allKeys.add(k);

        let conflictCount = 0;
        for (const key of allKeys) {
            const kinds = new Set<string>();
            for (const m of maps) {
                const e = m.get(key);
                if (e) kinds.add(fieldKindOf(e));
            }
            if (kinds.has("times") && kinds.has("hoursWorked")) conflictCount++;
        }

        const DISAGREEMENT_THRESHOLD = 3; // a lone conflicting date is more likely one misread than a convention question
        if (conflictCount < DISAGREEMENT_THRESHOLD) return null;

        return {
            conflictType: "times_vs_hoursWorked",
            candidates: attempts.map((rows, attemptIndex) => ({ attemptIndex, rows })),
        };
    }

    // Agentic discovery+extraction for one page's shape (lib/ocr/agentLoop.ts) — replaces
    // extractPageContext's fixed dataModel classification AND the roster/normal-path split below
    // when USE_AGENTIC_DISCOVERY is on. Applies its own entries via applyParsedEntries/
    // applyRosterResult so the rest of processPage (live-progress push, finally block) doesn't need
    // to know whether a page was classified the old way or discovered agentically.
    function applyParsedEntries(parsed: ParsedEntry[], source: string, pageYear: number): void {
        for (const entry of parsed) {
            if (entry.day === null || entry.month === null) {
                warnings.push({
                    source,
                    reason: `skipped a row with no determinable date (times=${entry.times ? entry.times.join(",") : entry.times})${entry.notes ? `: ${entry.notes}` : ""}`,
                    category: "skipped_invalid",
                });
                continue;
            }
            // Prefers this entry's OWN printed year (set only when the source document actually
            // prints one at the cell/column level — see ParsedEntry.year's own comment) over the
            // single page-level pageYear, so a page whose table genuinely spans a year boundary
            // (e.g. a duty-roster week running 29/12/25 through 4/1/26) doesn't get every entry
            // silently stamped with the same wrong year for whichever half disagrees with it.
            const entryYear = entry.year !== null && SUPPORTED_YEARS.includes(entry.year) ? entry.year : pageYear;
            if (entry.month < 1 || entry.month > 12 || entry.day < 1 || entry.day > 31) {
                warnings.push({ source, reason: `implausible date day=${entry.day} month=${entry.month}, skipped`, category: "skipped_invalid" });
                continue;
            }
            const daysInThisMonth = new Date(entryYear, entry.month, 0).getDate();
            if (entry.day > daysInThisMonth) {
                warnings.push({
                    source,
                    reason: `day=${entry.day} does not exist in month=${entry.month}/${entryYear} (only has ${daysInThisMonth} days), skipped`,
                    category: "skipped_invalid",
                });
                continue;
            }
            if (entry.rest_day === true) {
                restDays.push({ year: entryYear, month: entry.month, day: entry.day, source, notes: entry.notes, bbox: entry.bbox });
                continue;
            }
            const entryDate = `${entryYear}-${String(entry.month).padStart(2, "0")}-${String(entry.day).padStart(2, "0")}`;
            if ((!entry.times || entry.times.length === 0) && entry.hoursWorked !== null) {
                hoursEntries.push({
                    date: new Date(entryYear, entry.month - 1, entry.day),
                    clockIn: null,
                    hoursWorked: entry.hoursWorked,
                    otHours: entry.otHours,
                    source,
                    guessed: entry.guessed === true,
                });
                warnings.push({
                    source,
                    reason: `day=${entry.day} month=${entry.month}: only a total-hours figure was found (${entry.hoursWorked}h${entry.otHours ? ` + ${entry.otHours}h OT` : ""}), no clock in/out times — synthesized a placeholder Start/End on the review row from this total, please verify against the source PDF`,
                    category: "flagged_review",
                    date: entryDate,
                });
                continue;
            }
            if (!entry.times || entry.times.length === 0) {
                // A mark (circle, checkmark, dash, unclear notation, ...) with no actual readable
                // clock time/hours/leave-code is NOT evidence of a worked day — the general rule is
                // we never add a date's entry unless there's a real timing (or an explicit rest/
                // leave marking) for it, same as a genuinely blank box. Used to fabricate a
                // DEFAULT_SHIFT_CLOCK_IN/OUT "guessed" row here, which looked like a confidently
                // scanned shift rather than what it actually was — pure invention. Pushing nothing
                // leaves this date uncovered, same as a truly blank box — it surfaces via the final
                // coverage check below (a plain "no entry anywhere, please check the source PDF"
                // missing_data warning) and gets the SAME treatment a blank date already gets
                // client-side: confirmed as a rest day if it falls on the worker's declared weekly
                // rest day (public/index.html's detectAndInsertMissingDays), otherwise left for the
                // caseworker to fill in by hand — never a silently-assumed workday either way.
                continue;
            }
            if (entry.times.length % 2 !== 0) {
                // A lone (unpaired) clock value usually means a genuinely unreadable/ambiguous
                // reading — skipped as before. But when it's accompanied by a separately-stated OT
                // figure (e.g. a timesheet printing a start time plus its own OT-hours column, no
                // end time), that's real signal worth keeping rather than discarding outright —
                // routed the same way as an hours-only day, just with the known clockIn carried
                // through too (see lib/xlsx.ts's buildReviewRows, which synthesizes clockOut from
                // whichever of clockIn/hoursWorked/otHours it actually has).
                if (entry.otHours !== null) {
                    hoursEntries.push({
                        date: new Date(entryYear, entry.month - 1, entry.day),
                        clockIn: entry.times[0],
                        hoursWorked: entry.hoursWorked,
                        otHours: entry.otHours,
                        source,
                        guessed: true,
                    });
                    warnings.push({
                        source,
                        reason: `day=${entry.day} month=${entry.month}: a clock-in time (${entry.times[0]}) and a separately-stated OT figure (${entry.otHours}h) were found, but no matching clock-out — synthesized a placeholder End time on the review row, please verify against the source PDF`,
                        category: "flagged_review",
                        date: entryDate,
                    });
                    continue;
                }
                warnings.push({
                    source,
                    reason: `day=${entry.day} month=${entry.month}: odd number of time values (${entry.times.join(", ")}) — cannot pair into clock-in/out shifts, skipped, please verify against the original page`,
                    category: "skipped_invalid",
                    date: entryDate,
                });
                continue;
            }
            if (entry.guessed === true) {
                const alreadyHasCta = entry.notes ? /verify|double check/i.test(entry.notes) : false;
                warnings.push({
                    source,
                    reason: `day=${entry.day} month=${entry.month} is a model-derived guess (${entry.times.join(", ")})${entry.notes ? `: ${entry.notes}` : ""}${alreadyHasCta ? "" : " — please double check"}`,
                    category: "flagged_review",
                    date: entryDate,
                });
            }
            for (let ti = 0; ti < entry.times.length; ti += 2) {
                timeEntries.push({
                    date: new Date(entryYear, entry.month - 1, entry.day),
                    clockIn: entry.times[ti],
                    clockOut: entry.times[ti + 1],
                    source,
                    guessed: entry.guessed === true,
                    noBreak: entry.noBreak === true,
                    // Only meaningful for a single-shift day (buildReviewRows ignores it for a
                    // multi-shift day's collapsed row, which uses the observed gap-as-break
                    // instead) — harmless to carry through unconditionally either way.
                    breakHours: entry.breakHours,
                    // A separately-stated OT figure riding alongside a full clock-time reading
                    // (e.g. a timesheet printing both a start/end pair AND its own OT-hours column)
                    // — previously discarded entirely here even when reconcile.ts's otHoursVotes
                    // confirmed every attempt agreed on it. Only meaningful for a single-shift day,
                    // same as breakHours above — a multi-shift day's collapsed row has no single
                    // entry's otHours to attribute the whole day's OT to.
                    statedOtHours: entry.otHours,
                    bbox: entry.bbox,
                });
            }
        }
    }

    // Shared by the legacy worker_roster branch and the agentic one_date_many_workers branch — both
    // produce the exact same reconcileRosterAttempts() output shape, just via different extraction
    // front-ends, so they apply it identically.
    function applyRosterResult(
        pageYear: number,
        source: string,
        rosterDate: { day: number; month: number } | null,
        entry: RosterReconciledEntry | null,
        allRows: RosterRow[],
        rosterWarnings: FillWarning[]
    ): void {
        warnings.push(...rosterWarnings);
        const rosterDateStr = rosterDate ? `${pageYear}-${String(rosterDate.month).padStart(2, "0")}-${String(rosterDate.day).padStart(2, "0")}` : null;
        pageRosterMeta.set(source, {
            confidence: entry?.matchConfidence ?? "none",
            allRows,
            date: rosterDateStr,
            matchedRowIndex: entry?.matchedRowIndex ?? null,
        });

        if (!entry) return;
        const entryDate = `${pageYear}-${String(entry.month).padStart(2, "0")}-${String(entry.day).padStart(2, "0")}`;
        if (entry.actualTimeIn !== null && entry.actualTimeOut !== null) {
            timeEntries.push({
                date: new Date(pageYear, entry.month - 1, entry.day),
                clockIn: entry.actualTimeIn,
                clockOut: entry.actualTimeOut,
                source,
                guessed: entry.guessed,
                noBreak: entry.mealBreakHours === 0,
                // A roster row already carries its own observed meal-break figure (RosterRow's own
                // field, distinct from the duty-grid "third number" case elsewhere in this file) —
                // pass it through as the real reading instead of only using it to derive noBreak
                // above.
                breakHours: entry.mealBreakHours,
                bbox: null, // roster pages aren't wired up for hover-highlight yet
            });
            if (entry.guessed) {
                warnings.push({
                    source,
                    reason: `day=${entry.day} month=${entry.month}: roster match for the target worker is a model-derived guess${entry.notes ? `: ${entry.notes}` : ""} — please double check`,
                    category: "flagged_review",
                    date: entryDate,
                });
            }
        } else {
            // Matched on the roster for this date, but actual time in/out couldn't be read — same
            // "don't fabricate a shift" principle as applyParsedEntries' own unclear-mark case:
            // pushing nothing leaves this date uncovered, surfacing via the final coverage check
            // (missing_data) and getting the same declared-rest-day/manual-fill treatment a
            // genuinely blank date already gets, instead of a confidently-labeled fake 08:00-17:00
            // guess.
        }
    }

    async function processPage(fi: number, i: number, orderIndex: number): Promise<void> {
            const file = files[fi];
            const images = imagesByFile[fi];
            const source = `${file.originalname} p${i + 1}`;
            let displayImage = "";
            let pageContext = "";
            let dataModel: PageDataModel = "unclear";
            // Computed once, up front, so both the USE_AGENTIC_DISCOVERY branch below AND the
            // top-level `finally`'s gate-resolution safety net (further down) agree on whether this
            // is the page deciding fileModelMode for the rest of its file.
            const isFileFirstPage = firstPageOrderIndexByFile.get(fi) === orderIndex;
            if (signal?.aborted) {
                warnings.push({ source, reason: "cancelled by user before this page started", category: "system" });
                // Not wrapped in the try/finally below (it returns before that starts) — resolve the
                // gate here too, or a cancelled first page would permanently hang every sibling page
                // already awaiting it.
                if (isFileFirstPage && !fileModelMode.has(fi)) {
                    fileModelMode.set(fi, "primary");
                    fileGates.get(fi)!.resolve();
                }
                return;
            }
            // Wrapped in try/finally (rather than checking success at every one of this block's
            // several early `return`s) so the live progress push below always fires exactly once
            // per page — whether it fully scanned, got skipped as a non-timesheet, or every scan
            // attempt failed. A page the user is watching "process" should never just disappear
            // without ever being accounted for in the live view.
            try {
                // Read once from disk (see PagedImages, lib/ocr/pagedImages.ts) and reused for the
                // rest of this page's processing below, instead of re-reading on every use — rotation
                // was already applied and persisted to disk in the prescan pass above, so this is
                // already the human-confirmed upright orientation from the /api/preview staging step,
                // not the raw (possibly sideways) render.
                const pageImage = await images.get(i);
                displayImage = await resizeForDisplay(pageImage);
                // fileIndex/pageIndex carried through to PageReview below so the client can build
                // this page's "Rotate + Rescan" key directly from the scan's own result, instead of
                // depending on a separate positional zip against the /api/preview staging data (that
                // dependency meant rescan silently disappeared entirely whenever preview was skipped
                // — see PREVIEW_ENABLED in public/index.html).
                pageImages[orderIndex] = { source, image: displayImage, fileIndex: fi, pageIndex: i };

                // Page-level context (e.g. a month header) + timesheet/data-model classification —
                // normally already computed by the prescan pass above; only re-run here on a prescan
                // cache miss (that page's extractPageContext call itself failed up there).
                let cached = pageContextCache.get(source);
                if (!cached) {
                    try {
                        const result = await extractPageContext(pageImage, timesheetModel, signal);
                        const validYear = result.year !== null && SUPPORTED_YEARS.includes(result.year) ? result.year : null;
                        cached = { context: result.context, isTimesheet: result.isTimesheet, dataModel: result.dataModel, year: validYear, month: result.month };
                        if (result.month !== null) resolvedMonthBySource.set(source, result.month);
                        addCost(timesheetModel, result.cost);
                        markModelUsed(source, timesheetModel);
                        // Same forward/backward-fill this page missed out on during the prescan pass
                        // (its own extractPageContext call failed there) — fall back to whichever
                        // neighboring page in this SAME file already has a resolved year, preferring
                        // the previous page (a header usually precedes the pages it covers).
                        if (validYear !== null) {
                            resolvedYearBySource.set(source, validYear);
                        } else if (!resolvedYearBySource.has(source)) {
                            const prevYear = i > 0 ? resolvedYearBySource.get(`${file.originalname} p${i}`) : undefined;
                            const nextYear = resolvedYearBySource.get(`${file.originalname} p${i + 2}`);
                            const fallbackYear = prevYear ?? nextYear;
                            if (fallbackYear !== undefined) resolvedYearBySource.set(source, fallbackYear);
                        }
                    } catch (e: any) {
                        warnings.push({ source, reason: `could not extract page-level context (e.g. month header): ${e.message} — bands will rely on per-row reading only`, category: "scan_quality" });
                    }
                }
                if (cached) {
                    pageContext = cached.context;
                    dataModel = cached.dataModel;
                    pageMeta.set(source, { dataModel, pageContext });
                    if (!cached.isTimesheet) {
                        warnings.push({
                            source,
                            reason: `page does not appear to be a work time/attendance record${pageContext ? ` (${pageContext})` : ""} — skipped, no scan attempts made`,
                            category: "system",
                        });
                        return;
                    }
                }
                const pageYear = resolvedYearBySource.get(source) ?? fallbackYear;
                if (pageYear === undefined) {
                    warnings.push({
                        source,
                        reason: "could not determine which year this page's dates belong to (no printed/typed year header on this page, and no nearby page in the same file to infer it from) — skipped, no scan attempts made",
                        category: "system",
                    });
                    return;
                }

                // Agentic discovery (lib/ocr/agentLoop.ts) replaces extractPageContext's fixed
                // dataModel classification AND both legacy branches below (worker_roster vs
                // everything else) with a single routing step: 3 independent agent-loop runs (one
                // per SCAN_TEMPERATURES entry, same fan-out the legacy path already uses) each
                // explore the page themselves and settle on a shapeFamily + extracted rows; the 3
                // results are majority-voted on shapeFamily, then routed to whichever existing
                // reconciler matches (reconcileAttempts/reconcileRosterAttempts/reconcileGridAttempts
                // — all three completely unchanged, only the extraction front-end feeding them is
                // agentic). Gated behind USE_AGENTIC_DISCOVERY so the proven legacy path below stays
                // one env var away from instantly reinstated.
                if (USE_AGENTIC_DISCOVERY) {
                    const ipa = await ipaPromise;
                    const targetWorker = { name: ipa?.workerName ?? null, fin: ipa?.workerFin ?? null };

                    const onEvent = (e: AgentEvent) => {
                        const job = processJobs.get(jobId);
                        if (!job) return;
                        // Deliberately never trimmed/shifted — public/index.html's renderAgentEvents
                        // diffs against the array's raw length each poll (events.slice(lastRenderedCount)),
                        // which only works if length only ever grows. A shift()-based cap (tried earlier)
                        // breaks that invariant once the cap kicks in — the array's length can plateau or
                        // shrink relative to what the client already counted, silently stalling the live
                        // feed until it desyncs and dumps everything at once. A few thousand small event
                        // objects for one job's lifetime (bounded by MAX_PAGES_PER_JOB=200 pages and
                        // JOB_TTL_MS) costs nowhere near enough memory to justify reintroducing that bug.
                        job.events.push(e);
                    };
                    const onCost = (m: string, c: number) => {
                        addCost(m, c);
                        markModelUsed(source, m);
                    };

                    // This file's first scanned page decides fileModelMode for every other page of
                    // the same file (see its declaration above) — every page but that first one
                    // waits here for that decision before picking which model to scan with. A no-op
                    // wait for the common case (primary model works fine): the gate resolves the
                    // moment the first page's own primary attempts finish, not after its whole
                    // escalation flow completes, so later pages aren't held up by cases they don't
                    // need to wait on.
                    if (!isFileFirstPage) await fileGates.get(fi)!.promise;
                    const modelForThisPage = !isFileFirstPage && fileModelMode.get(fi) === "fallback" ? FALLBACK_VISION_MODEL : timesheetModel;

                    const runAttempt = (idx: number) => {
                        const { temperature, seed } = SCAN_TEMPERATURES[idx];
                        return runAgentLoop(pageImage, source, idx, temperature, seed, targetWorker, onEvent, onCost, signal, 8, modelForThisPage, combineHints(interpretationHint, perFileHints?.[fi]), resolveFallbackMonthForPage(source));
                    };

                    // Run the first two attempts, then check whether they already agree — both the
                    // shapeFamily AND the extracted rows themselves, not just the shape — before ever
                    // starting the third. The downstream routing below already requires at least 2
                    // agreeing attempts to trust a shape-family decision (winningCount < 2 is treated
                    // as "no agreement" a bit further down), and reconcileAttempts/reconcileRosterAttempts/
                    // reconcileGridAttempts can each already reach a confident "unanimous" result from
                    // just 2 fully-agreeing attempts — a 3rd identical reading wouldn't change the
                    // outcome, only the bill. The 3rd ("tiebreaker") attempt is only worth paying for
                    // when the first two genuinely disagree, exactly where a majority vote needs it.
                    // Sequential (not Promise.allSettled), same reasoning as every other job type's
                    // SCAN_TEMPERATURES fan-out — each attempt here is a whole multi-turn agentic
                    // conversation, not just one request, so running 2 at once was a real peak-memory
                    // multiplier on top of MAX_PAGE_CONCURRENCY pages already running concurrently.
                    const [first, second] = await runSequentially([() => runAttempt(0), () => runAttempt(1)]);
                    if (first.status === "rejected") console.error(`${source} agent attempt 0 rejected —`, first.reason);
                    if (second.status === "rejected") console.error(`${source} agent attempt 1 rejected —`, second.reason);

                    const settled: AgentLoopResult[] = [];
                    if (first.status === "fulfilled") settled.push(first.value);
                    if (second.status === "fulfilled") settled.push(second.value);

                    // `notes` is free-form natural language the model re-phrases differently almost
                    // every single call, even when the actual day/month/times/hours it read are
                    // identical (observed live: two attempts agreeing on every extracted value still
                    // failed a raw JSON.stringify equality check purely over notes wording) — stripped
                    // recursively (it appears at every nesting level: a plain date row, a roster
                    // worker row, a grid cell) before comparing, so "agree" means "agree on the actual
                    // substance", not "happened to phrase it identically".
                    const stripNotes = (v: unknown): unknown => {
                        if (Array.isArray(v)) return v.map(stripNotes);
                        if (v !== null && typeof v === "object") {
                            const out: Record<string, unknown> = {};
                            for (const [k, val] of Object.entries(v)) {
                                if (k === "notes") continue;
                                out[k] = stripNotes(val);
                            }
                            return out;
                        }
                        return v;
                    };
                    const agentResultsAgree = (a: AgentLoopResult, b: AgentLoopResult): boolean =>
                        a.shapeFamily === b.shapeFamily &&
                        JSON.stringify(stripNotes("rows" in a ? a.rows : a.reason)) === JSON.stringify(stripNotes("rows" in b ? b.rows : b.reason));

                    const firstTwoAgree = first.status === "fulfilled" && second.status === "fulfilled" && agentResultsAgree(first.value, second.value);

                    if (!firstTwoAgree) {
                        try {
                            settled.push(await runAttempt(2));
                        } catch (e) {
                            console.error(`${source} agent attempt 2 rejected —`, e);
                        }
                    }

                    if (settled.length === 0) {
                        warnings.push({ source, reason: "all agentic discovery attempts for this page failed — page was skipped entirely", category: "scan_quality" });
                        // Every early return below this point must still resolve this file's gate if
                        // it's the first page — otherwise sibling pages awaiting fileGates.get(fi)
                        // above hang forever. Treated as "fallback" (the conservative default) since
                        // primary clearly didn't produce anything usable here either.
                        if (isFileFirstPage) {
                            fileModelMode.set(fi, "fallback");
                            fileGates.get(fi)!.resolve();
                        }
                        return;
                    }

                    // Majority-vote the SHAPE first (2-of-3) — the 3 attempts are independent explorations,
                    // not 3 reads of one fixed prompt, so they can genuinely disagree about what shape the
                    // page even is, not just about values within an agreed shape. Only attempts that agreed
                    // with the winning shape are used below; the rest are dropped, same "excluded from
                    // voting, not a real reading" treatment reconcileAttempts already gives a non-participant.
                    const familyVotes = new Map<ShapeFamily, number>();
                    for (const r of settled) familyVotes.set(r.shapeFamily, (familyVotes.get(r.shapeFamily) ?? 0) + 1);
                    let winningFamily: ShapeFamily | null = null;
                    let winningCount = 0;
                    for (const [family, count] of familyVotes) {
                        if (count > winningCount) { winningFamily = family; winningCount = count; }
                    }

                    if (winningFamily === null || winningCount < 2) {
                        warnings.push({
                            source,
                            reason: `agentic discovery attempts could not agree on this page's shape (${settled.map(r => r.shapeFamily).join(", ")}) — skipped, please check the source PDF directly`,
                            category: "flagged_review",
                        });
                        dataModel = "unclear";
                        pageMeta.set(source, { dataModel, pageContext });
                        if (isFileFirstPage) {
                            fileModelMode.set(fi, "fallback");
                            fileGates.get(fi)!.resolve();
                        }
                        return;
                    }

                    if (winningFamily === "other") {
                        const reasons = settled.filter(r => r.shapeFamily === "other").map(r => (r as Extract<AgentLoopResult, { shapeFamily: "other" }>).reason);
                        warnings.push({ source, reason: `flagged for human review: ${reasons.join("; ")}`, category: "flagged_review" });
                        dataModel = "unclear";
                        pageMeta.set(source, { dataModel, pageContext });
                        if (isFileFirstPage) {
                            fileModelMode.set(fi, "fallback");
                            fileGates.get(fi)!.resolve();
                        }
                        return;
                    }

                    const winning = settled.filter(r => r.shapeFamily === winningFamily);

                    if (winningFamily === "one_worker_many_dates") {
                        dataModel = "clock_times"; // closest existing label — only used for display/picker gating
                        pageMeta.set(source, { dataModel, pageContext });
                        let attempts = winning.map(r => (r as Extract<AgentLoopResult, { shapeFamily: "one_worker_many_dates" }>).rows);
                        // Every agreeing attempt independently called emitRows with zero rows — a
                        // majority-vote "confident" answer that is indistinguishable, to the voting
                        // logic above, from a genuinely blank page. Seen in practice on dense
                        // multi-table pages: the model correctly identifies the shape/worker/dates but
                        // bails on transcribing dozens of rows in one call, and an empty array is
                        // schema-valid so nothing upstream rejects it.
                        const primaryEmpty = attempts.every(a => a.length === 0);
                        // This file's first scanned page decides fileModelMode for the rest of the
                        // file (see its declaration above) — resolved as soon as this is known, before
                        // the (possibly slow) escalation call below, so sibling pages already waiting
                        // on the gate aren't held up by it.
                        if (isFileFirstPage) {
                            fileModelMode.set(fi, primaryEmpty ? "fallback" : "primary");
                            fileGates.get(fi)!.resolve();
                        }
                        // Set when attempts ends up holding a single unvoted fallback-model reading —
                        // reconcileAttempts' requireFullParticipation demands >=2 agreeing attempts
                        // per day ("sufficientRedundancy"), which a lone reading can never satisfy;
                        // every entry would otherwise get silently dropped as "not enough redundancy",
                        // defeating the whole point of the escalation. NOT set when modelForThisPage
                        // was already FALLBACK_VISION_MODEL (the sticky file-mode case) — there,
                        // `attempts` holds 2-3 independently voted fallback readings, same as a normal
                        // primary-model page, so the strict redundancy check is exactly right.
                        let usedFallbackRecovery = false;
                        if (primaryEmpty) {
                            if (modelForThisPage === FALLBACK_VISION_MODEL) {
                                // This page already ran its OWN 2-3 attempt vote using the fallback
                                // model (this file switched after its first page's primary attempts
                                // came back empty) and still got nothing — no further model to escalate
                                // to.
                                warnings.push({ source, reason: `this file switched to the fallback model (${FALLBACK_VISION_MODEL}) after an earlier page's primary-model attempts came back empty, but even the fallback model's own voted attempts extracted zero entries for this page — likely genuinely illegible; please check the source PDF directly`, category: "scan_quality" });
                            } else {
                                // Single-shot escalation: either this IS the file's first page
                                // (deciding fileModelMode for the rest of the file), or a later page
                                // that's still on primary (the file's first page succeeded) but
                                // independently failed anyway. PRIMARY_VISION_MODEL consistently
                                // bailed on this page with a schema-valid empty answer rather than
                                // doing the (genuinely large) read — a capability gap, not a one-off
                                // fluke, so retrying the same model gets the same result. One attempt
                                // with FALLBACK_VISION_MODEL instead, on the full page (not
                                // bands/cropped) — only runs on a page that's already come back empty,
                                // so the extra cost is bounded to the failure case.
                                try {
                                    const fb = await runAgentLoop(pageImage, `${source} fallback`, 0, 0, 42, targetWorker, onEvent, onCost, signal, 8, FALLBACK_VISION_MODEL, combineHints(interpretationHint, perFileHints?.[fi]), resolveFallbackMonthForPage(source));
                                    if (fb.shapeFamily === "one_worker_many_dates" && fb.rows.length > 0) {
                                        attempts = [fb.rows];
                                        usedFallbackRecovery = true;
                                        warnings.push({ source, reason: `primary model (${timesheetModel}) extracted zero entries for this page; recovered entries using the fallback model (${FALLBACK_VISION_MODEL}) instead — this reading is not independently voted, please double-check against the source PDF`, category: "scan_quality" });
                                    } else {
                                        warnings.push({ source, reason: `agentic discovery classified this page as having clock-time data, but both the primary model (${timesheetModel}) and the fallback model (${FALLBACK_VISION_MODEL}) extracted zero entries — likely a genuinely illegible or ambiguous page; please check the source PDF directly`, category: "scan_quality" });
                                    }
                                } catch (e: any) {
                                    console.error(`${source} fallback-model escalation failed —`, e);
                                    warnings.push({ source, reason: `agentic discovery classified this page as having clock-time data, but extracted zero entries, and the fallback-model escalation itself failed (${e?.message ?? e}) — please check the source PDF directly`, category: "scan_quality" });
                                }
                            }
                        }
                        const disagreement = detectInterpretationDisagreement(attempts);
                        if (disagreement) pageInterpretationDisagreement.set(source, disagreement);
                        const { entries: reconciled, warnings: w } = reconcileAttempts(attempts, source, !usedFallbackRecovery, pageYear, true);
                        warnings.push(...w);

                        // Same verification pass the legacy band-based path already runs (see its own
                        // call to verifyDatesOnPage further below) — strict cross-attempt unanimity
                        // only catches DISAGREEMENT, not the model confidently, consistently
                        // hallucinating the same fabricated/pattern-completed date on every attempt
                        // (confirmed live: a genuinely blank/rest-day row sitting next to several real
                        // populated rows repeatedly got the SAME wrong non-blank reading across 3
                        // separately-worded prompt attempts). One extra focused call per page — not
                        // per date — asks specifically whether each candidate date's row actually has
                        // real content on the page, against the full uncropped image, and drops
                        // anything not confirmed rather than trusting transcription alone. Was
                        // previously only wired into the legacy path; the agentic path (this app's
                        // default) never got it.
                        let entries = reconciled;
                        const candidates = reconciled
                            .filter((e): e is ParsedEntry & { day: number; month: number } => e.day !== null && e.month !== null)
                            .map(e => ({ day: e.day, month: e.month }));
                        if (candidates.length > 0) {
                            try {
                                const { confirmed, cost } = await verifyDatesOnPage(pageImage, candidates, timesheetModel, signal);
                                addCost(timesheetModel, cost);
                                markModelUsed(source, timesheetModel);
                                entries = reconciled.filter(e => {
                                    if (e.day === null || e.month === null) return true; // let existing validation handle it
                                    const isConfirmed = confirmed.has(`${e.month}-${e.day}`);
                                    if (!isConfirmed) {
                                        // "missing_data", not "dropped_disagreement" — this isn't a
                                        // disputed reading (something real but illegible/contested,
                                        // which SHOULD block the client's auto-insert-a-blank-row pass
                                        // from overwriting it), it's an independently CONFIRMED
                                        // absence: the page-level recheck found no genuine content
                                        // here at all. Using "missing_data" lets public/index.html's
                                        // detectAndInsertMissingDays (which only ever excludes
                                        // non-missing_data warnings from its auto-insert pass) treat
                                        // this exactly like any other genuinely blank date — auto-
                                        // confirmed as a rest day if it falls on the declared weekly
                                        // rest day/a public holiday, otherwise inserted as a blank,
                                        // editable placeholder — rather than silently vanishing with
                                        // nothing but a collapsed "couldn't be read" note.
                                        warnings.push({
                                            source,
                                            reason: `day=${e.day} month=${e.month}: failed page-level verification (no genuine row found for this date on a full-page recheck) — dropped, please check the source PDF for this date directly`,
                                            category: "missing_data",
                                            date: `${pageYear}-${String(e.month).padStart(2, "0")}-${String(e.day).padStart(2, "0")}`,
                                        });
                                    }
                                    return isConfirmed;
                                });
                            } catch (e: any) {
                                warnings.push({ source, reason: `date verification pass failed (${e.message}) — entries for this page were NOT independently verified, please review carefully`, category: "scan_quality" });
                            }
                        }

                        applyParsedEntries(entries, source, pageYear);
                        return;
                    }

                    if (winningFamily === "one_date_many_workers") {
                        dataModel = "worker_roster";
                        pageMeta.set(source, { dataModel, pageContext });
                        let attempts = winning.map(r => (r as Extract<AgentLoopResult, { shapeFamily: "one_date_many_workers" }>).rows);
                        // See the one_worker_many_dates branch above — same empty-but-"agreeing" failure mode.
                        const primaryEmptyRoster = attempts.every(a => a.workers.length === 0);
                        if (isFileFirstPage) {
                            fileModelMode.set(fi, primaryEmptyRoster ? "fallback" : "primary");
                            fileGates.get(fi)!.resolve();
                        }
                        if (primaryEmptyRoster) {
                            if (modelForThisPage === FALLBACK_VISION_MODEL) {
                                warnings.push({ source, reason: `this file switched to the fallback model (${FALLBACK_VISION_MODEL}) after an earlier page's primary-model attempts came back empty, but even the fallback model's own voted attempts extracted zero worker rows for this page — likely genuinely illegible; please check the source PDF directly`, category: "scan_quality" });
                            } else {
                                try {
                                    const fb = await runAgentLoop(pageImage, `${source} fallback`, 0, 0, 42, targetWorker, onEvent, onCost, signal, 8, FALLBACK_VISION_MODEL, combineHints(interpretationHint, perFileHints?.[fi]), resolveFallbackMonthForPage(source));
                                    if (fb.shapeFamily === "one_date_many_workers" && fb.rows.workers.length > 0) {
                                        attempts = [fb.rows];
                                        warnings.push({ source, reason: `primary model (${timesheetModel}) extracted zero worker rows for this page; recovered rows using the fallback model (${FALLBACK_VISION_MODEL}) instead — this reading is not independently voted, please double-check against the source PDF`, category: "scan_quality" });
                                    } else {
                                        warnings.push({ source, reason: `agentic discovery classified this page as a worker-roster page, but both the primary model (${timesheetModel}) and the fallback model (${FALLBACK_VISION_MODEL}) extracted zero worker rows — likely a genuinely illegible or ambiguous page; please check the source PDF directly`, category: "scan_quality" });
                                    }
                                } catch (e: any) {
                                    console.error(`${source} fallback-model escalation failed —`, e);
                                    warnings.push({ source, reason: `agentic discovery classified this page as a worker-roster page, but extracted zero worker rows, and the fallback-model escalation itself failed (${e?.message ?? e}) — please check the source PDF directly`, category: "scan_quality" });
                                }
                            }
                        }
                        const { date, entry, allRows, warnings: w } = reconcileRosterAttempts(attempts, source, targetWorker.name, targetWorker.fin, pageYear);
                        applyRosterResult(pageYear, source, date, entry, allRows, w);
                        return;
                    }

                    // many_workers_many_dates — the shape the fixed 4-way classifier never had a bucket
                    // for at all (e.g. sample-data/745X_Timesheets.pdf's duty-roster grid).
                    dataModel = "worker_roster"; // reuses the same label so the UI's existing picker-fallback check also covers a grid page
                    pageMeta.set(source, { dataModel, pageContext });
                    let attempts: GridPageAttempt[] = winning.map(r => (r as Extract<AgentLoopResult, { shapeFamily: "many_workers_many_dates" }>).rows);
                    // See the one_worker_many_dates branch above — same empty-but-"agreeing" failure mode.
                    const primaryEmptyGrid = attempts.every(a => a.workers.length === 0);
                    if (isFileFirstPage) {
                        fileModelMode.set(fi, primaryEmptyGrid ? "fallback" : "primary");
                        fileGates.get(fi)!.resolve();
                    }
                    if (primaryEmptyGrid && modelForThisPage === FALLBACK_VISION_MODEL) {
                        warnings.push({ source, reason: `this file switched to the fallback model (${FALLBACK_VISION_MODEL}) after an earlier page's primary-model attempts came back empty, but even the fallback model's own voted attempts extracted zero worker rows for this page — likely genuinely illegible; please check the source PDF directly`, category: "scan_quality" });
                    } else if (primaryEmptyGrid) {
                        try {
                            const fb = await runAgentLoop(pageImage, `${source} fallback`, 0, 0, 42, targetWorker, onEvent, onCost, signal, 8, FALLBACK_VISION_MODEL, combineHints(interpretationHint, perFileHints?.[fi]), resolveFallbackMonthForPage(source));
                            if (fb.shapeFamily === "many_workers_many_dates" && fb.rows.workers.length > 0) {
                                attempts = [fb.rows];
                                warnings.push({ source, reason: `primary model (${timesheetModel}) extracted zero worker rows for this page; recovered rows using the fallback model (${FALLBACK_VISION_MODEL}) instead — this reading is not independently voted, please double-check against the source PDF`, category: "scan_quality" });
                            } else {
                                warnings.push({ source, reason: `agentic discovery classified this page as a worker-grid page, but both the primary model (${timesheetModel}) and the fallback model (${FALLBACK_VISION_MODEL}) extracted zero worker rows — likely a genuinely illegible or ambiguous page; please check the source PDF directly`, category: "scan_quality" });
                            }
                        } catch (e: any) {
                            console.error(`${source} fallback-model escalation failed —`, e);
                            warnings.push({ source, reason: `agentic discovery classified this page as a worker-grid page, but extracted zero worker rows, and the fallback-model escalation itself failed (${e?.message ?? e}) — please check the source PDF directly`, category: "scan_quality" });
                        }
                    }
                    const { entries, warnings: w, matchConfidence, allWorkerNames, matchedRowIndex } = reconcileGridAttempts(attempts, source, targetWorker.name, targetWorker.fin, pageYear);
                    warnings.push(...w);
                    pageRosterMeta.set(source, {
                        confidence: matchConfidence,
                        allRows: allWorkerNames.map(name => ({ workerName: name, workerIc: null, actualTimeIn: null, actualTimeOut: null, mealBreakHours: null, struckThrough: false, notes: null })),
                        date: null,
                        matchedRowIndex,
                    });
                    applyParsedEntries(entries, source, pageYear);
                    return;
                }

                // ---- Legacy, non-agentic path (USE_AGENTIC_DISCOVERY=false) — unchanged below ----
                //
                // A worker-roster page (one shared date, many named workers as rows) is the inverse
                // shape of every other dataModel — extracted and reconciled via a completely
                // different path (lib/rosterPrompt.ts + lib/reconcile.ts's reconcileRosterAttempts,
                // keyed by worker identity rather than day/month) that ends by producing a normal
                // TimeEntry/RestDay for the target worker, so nothing downstream of this branch
                // (buildReviewRows, fillTimesheetFromRows) needs to know this page was a roster at
                // all. No band-cropping (irrelevant for a short worker list) and no fallback-model
                // escalation in this first version — matches the simpler shape of
                // bankStatementJob.ts/medicalBillsJob.ts, neither of which have escalation either.
                if (dataModel === "worker_roster") {
                    const ipa = await ipaPromise;
                    const targetName = ipa?.workerName ?? null;
                    const targetFin = ipa?.workerFin ?? null;

                    const rosterPrompt = buildRosterPrompt();
                    const rosterResults = await runSequentially(
                        SCAN_TEMPERATURES.map(({ temperature, seed }) => () => scanPageImage(pageImage, rosterPrompt, temperature, seed, timesheetModel, signal))
                    );

                    const rosterAttempts: RosterPageAttempt[] = [];
                    let rosterTruncatedCount = 0;
                    let rosterFailedCount = 0;
                    rosterResults.forEach((result, idx) => {
                        const { temperature, seed } = SCAN_TEMPERATURES[idx];
                        if (result.status === "rejected") {
                            rosterFailedCount++;
                            console.error(`${source} temp=${temperature} seed=${seed}: roster scan attempt rejected —`, result.reason);
                            return;
                        }
                        const { content, truncated, cost } = result.value;
                        addCost(timesheetModel, cost);
                        markModelUsed(source, timesheetModel);
                        if (truncated) rosterTruncatedCount++;
                        try {
                            const parsed = JSON.parse(extractJsonBlock(content));
                            if (!Array.isArray(parsed.workers)) throw new Error("workers is not an array");
                            rosterAttempts.push({
                                day: typeof parsed.day === "number" ? parsed.day : null,
                                month: typeof parsed.month === "number" ? parsed.month : null,
                                workers: parsed.workers.map((w: any) => ({
                                    workerName: typeof w.workerName === "string" ? w.workerName : null,
                                    workerIc: typeof w.workerIc === "string" ? w.workerIc : null,
                                    actualTimeIn: typeof w.actualTimeIn === "number" ? w.actualTimeIn : null,
                                    actualTimeOut: typeof w.actualTimeOut === "number" ? w.actualTimeOut : null,
                                    mealBreakHours: typeof w.mealBreakHours === "number" ? w.mealBreakHours : null,
                                    struckThrough: w.struckThrough === true,
                                    notes: typeof w.notes === "string" ? w.notes : null,
                                })),
                            });
                        } catch (e: any) {
                            rosterFailedCount++;
                            console.error(`${source} temp=${temperature} seed=${seed} truncated=${truncated}: failed to parse roster scan output (${e.message}). Raw content:\n`, content);
                        }
                    });

                    const rosterTotalAttempts = SCAN_TEMPERATURES.length;
                    if (rosterTruncatedCount > 0) {
                        warnings.push({ source, reason: `${rosterTruncatedCount}/${rosterTotalAttempts} roster scan attempts were truncated (hit token limit) — this page may be missing worker rows`, category: "scan_quality" });
                    }
                    if (rosterFailedCount > 0) {
                        warnings.push({ source, reason: `${rosterFailedCount}/${rosterTotalAttempts} roster scan attempts failed or returned unparseable output`, category: "scan_quality" });
                    }
                    if (rosterAttempts.length === 0) {
                        warnings.push({ source, reason: "all scan attempts for this worker-roster page failed — page was skipped entirely", category: "scan_quality" });
                        return;
                    }

                    const { date: rosterDate, entry, allRows, warnings: rosterWarnings } = reconcileRosterAttempts(rosterAttempts, source, targetName, targetFin, pageYear);
                    warnings.push(...rosterWarnings);
                    const rosterDateStr = rosterDate ? `${pageYear}-${String(rosterDate.month).padStart(2, "0")}-${String(rosterDate.day).padStart(2, "0")}` : null;
                    pageRosterMeta.set(source, {
                        confidence: entry?.matchConfidence ?? "none",
                        allRows,
                        date: rosterDateStr,
                        matchedRowIndex: entry?.matchedRowIndex ?? null,
                    });

                    if (entry) {
                        const entryDate = `${pageYear}-${String(entry.month).padStart(2, "0")}-${String(entry.day).padStart(2, "0")}`;
                        if (entry.actualTimeIn !== null && entry.actualTimeOut !== null) {
                            timeEntries.push({
                                date: new Date(pageYear, entry.month - 1, entry.day),
                                clockIn: entry.actualTimeIn,
                                clockOut: entry.actualTimeOut,
                                source,
                                guessed: entry.guessed,
                                noBreak: entry.mealBreakHours === 0,
                                breakHours: entry.mealBreakHours,
                                bbox: null, // roster pages aren't wired up for hover-highlight yet
                            });
                            if (entry.guessed) {
                                warnings.push({
                                    source,
                                    reason: `day=${entry.day} month=${entry.month}: roster match for the target worker is a model-derived guess${entry.notes ? `: ${entry.notes}` : ""} — please double check`,
                                    category: "flagged_review",
                                    date: entryDate,
                                });
                            }
                        } else {
                            // Matched the worker, but couldn't resolve a usable actual time in/out —
                            // pushing nothing leaves this date uncovered, same "don't fabricate a
                            // shift" principle as applyParsedEntries' own unclear-mark case, surfacing
                            // via the final coverage check (missing_data) instead of a confidently-
                            // labeled fake 08:00-17:00 guess.
                        }
                    }
                    return;
                }

                const prompt = buildPrompt(pageYear, pageContext, dataModel, combineHints(interpretationHint, perFileHints?.[fi]), resolveFallbackMonthForPage(source));

                const bands = await cropIntoBands(pageImage, BANDS_PER_PAGE);

                // flatten band x temperature into one sequential batch — same reasoning as every
                // other job type's SCAN_TEMPERATURES fan-out (lib/jobs/shared.ts's runSequentially):
                // each attempt is its own full-resolution image payload, so running them one at a
                // time trades wall-clock time for not multiplying peak memory per page.
                const scanJobs = bands.flatMap((bandImage, b) =>
                    SCAN_TEMPERATURES.map(({ temperature, seed }) => ({ bandImage, b, temperature, seed }))
                );
                const results = await runSequentially(
                    scanJobs.map(({ bandImage, temperature, seed }) => () => scanPageImage(bandImage, prompt, temperature, seed, timesheetModel, signal))
                );

                const attemptsByBand: ParsedEntry[][][] = bands.map(() => []);
                let truncatedCount = 0;
                let failedCount = 0;
                results.forEach((result, idx) => {
                    const { b, temperature, seed } = scanJobs[idx];
                    if (result.status === "rejected") {
                        failedCount++;
                        // Previously silent — a rejected scan attempt (network error, the OpenRouter
                        // SDK's internal parse bug, our own 90s timeout) gave zero trace of what
                        // actually happened, making failure patterns like "most attempts on most
                        // pages failed" undiagnosable after the fact.
                        console.error(`${source} band ${b} temp=${temperature} seed=${seed}: scan attempt rejected —`, result.reason);
                        return;
                    }
                    const { content, truncated, cost } = result.value;
                    addCost(timesheetModel, cost);
                    markModelUsed(source, timesheetModel);
                    if (truncated) truncatedCount++;
                    try {
                        const parsed = JSON.parse(extractJsonBlock(content));
                        if (!Array.isArray(parsed)) throw new Error("not a JSON array");
                        for (const entry of parsed) if (entry && typeof entry === "object") entry.bbox = coerceBbox(entry.bbox);
                        attemptsByBand[b].push(parsed);
                    } catch (e: any) {
                        failedCount++;
                        // Same visibility gap as above, but for a response that came back at all yet
                        // failed to parse as the expected JSON array — logging the raw text (not just
                        // "failedCount++") is the only way to tell a truncation cutoff apart from a
                        // genuinely malformed reply apart from extractJsonBlock picking the wrong
                        // bracket pair.
                        console.error(`${source} band ${b} temp=${temperature} seed=${seed} truncated=${truncated}: failed to parse scan output (${e.message}). Raw content:\n`, content);
                    }
                });

                const totalAttempts = scanJobs.length;
                if (truncatedCount > 0) {
                    warnings.push({
                        source,
                        reason: `${truncatedCount}/${totalAttempts} scan attempts were truncated (hit token limit) — this page may still be missing rows, please review carefully`,
                        category: "scan_quality",
                    });
                }
                if (failedCount > 0) {
                    warnings.push({
                        source,
                        reason: `${failedCount}/${totalAttempts} scan attempts failed or returned unparseable output`,
                        category: "scan_quality",
                    });
                    const reduced = Math.max(1, Math.floor(pageConcurrencyLimit / 2));
                    if (reduced < pageConcurrencyLimit) {
                        console.warn(`${source}: ${failedCount}/${totalAttempts} scan attempts failed — reducing page concurrency ${pageConcurrencyLimit} -> ${reduced} for the rest of this job`);
                        pageConcurrencyLimit = reduced;
                    }
                }

                // Reconcile WITHIN each band first (its own SCAN_TEMPERATURES attempts, all looking
                // at the exact same cropped image — full participation required here, since a lone
                // attempt hallucinating something the other attempts of the SAME image never mention
                // is a genuine disagreement about the same source material). A band that fully
                // failed contributes nothing (skipped, not pushed as an empty attempt) so it doesn't
                // dilute the "X/N attempts agreed" bookkeeping for bands that did report.
                // A punch-log page (lib/ocr.ts's PageDataModel) has no meaningful left-to-right/
                // row order to preserve — each entry is independently timestamped by the app itself,
                // unlike a table row where order distinguishes e.g. a real overnight shift from its
                // reverse. Only relax reconcileAttempts's order-sensitivity for pages classified as
                // such (see lib/reconcile.ts for why this can't safely be the default everywhere).
                const orderMatters = dataModel !== "punch_log";

                const bandResults: ParsedEntry[][] = [];
                for (let b = 0; b < bands.length; b++) {
                    if (attemptsByBand[b].length === 0) continue;
                    const bandSource = bands.length > 1 ? `${source} (band ${b + 1}/${bands.length})` : source;
                    const { entries: bandEntries, warnings: bandWarnings } = reconcileAttempts(attemptsByBand[b], bandSource, true, pageYear, orderMatters);
                    bandResults.push(bandEntries);
                    warnings.push(...bandWarnings);
                }

                if (bandResults.length === 0) {
                    warnings.push({ source, reason: "all scan attempts for this page failed — page was skipped entirely", category: "scan_quality" });
                    return;
                }

                // Reconcile ACROSS bands leniently (requireFullParticipation=false): bands see
                // genuinely different, only partially overlapping crops by design, so a day sitting
                // in one band's region and outside another's isn't disagreement, it's expected
                // non-coverage. Only reject when multiple bands DO report the same day with
                // conflicting values — that's a real disagreement, not a coverage gap.
                const { entries: reconciled, warnings: crossBandWarnings } = reconcileAttempts(bandResults, source, false, pageYear, orderMatters);
                warnings.push(...crossBandWarnings);

                // Strict cross-attempt unanimity (lib/reconcile.ts) only catches disagreement — it
                // can't catch the model confidently, consistently hallucinating the same fabricated
                // date on every attempt, since there's nothing for reconciliation to disagree about.
                // One extra focused call per page (not per date) asks specifically "does this date's
                // row actually exist on the page", against the full uncropped image, and drops
                // anything not confirmed rather than trusting transcription alone.
                let parsed = reconciled;
                const candidates = reconciled
                    .filter((e): e is ParsedEntry & { day: number; month: number } => e.day !== null && e.month !== null)
                    .map(e => ({ day: e.day, month: e.month }));
                if (candidates.length > 0) {
                    try {
                        const { confirmed, cost } = await verifyDatesOnPage(pageImage, candidates, timesheetModel, signal);
                        addCost(timesheetModel, cost);
                        markModelUsed(source, timesheetModel);
                        parsed = reconciled.filter(e => {
                            if (e.day === null || e.month === null) return true; // let existing validation handle it
                            const isConfirmed = confirmed.has(`${e.month}-${e.day}`);
                            if (!isConfirmed) {
                                // "missing_data", not "dropped_disagreement" — see the agentic path's
                                // identical verification call above for why: this is a CONFIRMED
                                // absence, not a disputed-but-real reading, so it must stay eligible
                                // for public/index.html's auto-insert-a-blank-row pass instead of
                                // being excluded by it.
                                warnings.push({
                                    source,
                                    reason: `day=${e.day} month=${e.month}: failed page-level verification (no genuine row found for this date on a full-page recheck) — dropped, please check the source PDF for this date directly`,
                                    category: "missing_data",
                                    date: `${pageYear}-${String(e.month).padStart(2, "0")}-${String(e.day).padStart(2, "0")}`,
                                });
                            }
                            return isConfirmed;
                        });
                    } catch (e: any) {
                        warnings.push({ source, reason: `date verification pass failed (${e.message}) — entries for this page were NOT independently verified, please review carefully`, category: "scan_quality" });
                    }
                }

                // Hybrid escalation: timesheetModel is normally the cheap PRIMARY_VISION_MODEL, which
                // occasionally can't reach agreement on a date — those show up as "dropped_disagreement"
                // warnings just above, from either band-level reconciliation or the verification pass.
                // Rather than re-scanning the whole page with the far more expensive
                // FALLBACK_VISION_MODEL (real side-by-side testing found it meaningfully more accurate
                // on hard cases, but ~5x the cost), ONE extra full-page call resolves just the disputed
                // dates. Most pages never trigger this at all — the added cost only lands on pages that
                // actually needed it.
                const disputedDates = new Set(
                    warnings
                        .filter(w => w.source === source && w.category === "dropped_disagreement" && w.date)
                        .map(w => {
                            const [, m, d] = w.date!.split("-").map(Number);
                            return `${m}-${d}`;
                        })
                );
                if (disputedDates.size > 0) {
                    try {
                        const { content: fallbackContent, cost: fallbackCost } = await scanPageImage(pageImage, prompt, 0, 42, FALLBACK_VISION_MODEL, signal);
                        addCost(FALLBACK_VISION_MODEL, fallbackCost);
                        markModelUsed(source, FALLBACK_VISION_MODEL);
                        const fallbackParsed = JSON.parse(extractJsonBlock(fallbackContent)) as ParsedEntry[];
                        for (const e of fallbackParsed) e.bbox = coerceBbox(e.bbox);
                        for (const fbEntry of fallbackParsed) {
                            if (fbEntry.day === null || fbEntry.month === null) continue;
                            const key = `${fbEntry.month}-${fbEntry.day}`;
                            if (!disputedDates.has(key)) continue;
                            // Only trust a confident fallback reading — same "genuine reading, not a
                            // guess" bar as the primary pipeline. A fallback attempt that ALSO
                            // couldn't read the date (times/rest_day/hoursWorked all empty) leaves the
                            // original drop in place rather than adding noise.
                            const hasRealReading =
                                (fbEntry.times && fbEntry.times.length > 0) ||
                                fbEntry.rest_day === true ||
                                (fbEntry.hoursWorked !== null && fbEntry.hoursWorked !== undefined);
                            if (!hasRealReading) continue;
                            parsed = [
                                ...parsed.filter(e => !(e.day === fbEntry.day && e.month === fbEntry.month)),
                                {
                                    ...fbEntry,
                                    guessed: true,
                                    notes: `resolved via fallback model (${FALLBACK_VISION_MODEL}) after primary model's attempts disagreed — please verify${fbEntry.notes ? `: ${fbEntry.notes}` : ""}`,
                                },
                            ];
                            disputedDates.delete(key);
                            warnings.push({
                                source,
                                reason: `day=${fbEntry.day} month=${fbEntry.month}: primary model's attempts disagreed (see above), but ${FALLBACK_VISION_MODEL} resolved it confidently — used its reading instead of dropping the day, please verify against the source PDF`,
                                category: "flagged_review",
                                date: `${pageYear}-${String(fbEntry.month).padStart(2, "0")}-${String(fbEntry.day).padStart(2, "0")}`,
                            });
                        }
                    } catch (e: any) {
                        warnings.push({
                            source,
                            reason: `fallback-model escalation for ${disputedDates.size} disputed date(s) failed (${e.message}) — those dates remain dropped`,
                            category: "scan_quality",
                        });
                    }
                }

                for (const entry of parsed) {
                    if (entry.day === null || entry.month === null) {
                        warnings.push({
                            source,
                            reason: `skipped a row with no determinable date (times=${entry.times ? entry.times.join(",") : entry.times})${entry.notes ? `: ${entry.notes}` : ""}`,
                            category: "skipped_invalid",
                        });
                        continue;
                    }
                    if (entry.month < 1 || entry.month > 12 || entry.day < 1 || entry.day > 31) {
                        warnings.push({ source, reason: `implausible date day=${entry.day} month=${entry.month}, skipped`, category: "skipped_invalid" });
                        continue;
                    }
                    // Generic 1-31 above isn't month-aware (e.g. April 31 doesn't exist). Entries
                    // that build a real Date (timeEntries) get this correction for free via JS's own
                    // rollover — but restDays are stored as raw numbers with no Date construction at
                    // all, so an invalid day here would silently inflate that month's day count with
                    // no bounds check downstream. Catch it here for every entry type uniformly.
                    const daysInThisMonth = new Date(pageYear, entry.month, 0).getDate();
                    if (entry.day > daysInThisMonth) {
                        warnings.push({
                            source,
                            reason: `day=${entry.day} does not exist in month=${entry.month}/${pageYear} (only has ${daysInThisMonth} days), skipped`,
                            category: "skipped_invalid",
                        });
                        continue;
                    }
                    if (entry.rest_day === true) {
                        restDays.push({ year: pageYear, month: entry.month, day: entry.day, source, notes: entry.notes, bbox: entry.bbox });
                        continue;
                    }
                    const entryDate = `${pageYear}-${String(entry.month).padStart(2, "0")}-${String(entry.day).padStart(2, "0")}`;
                    if ((!entry.times || entry.times.length === 0) && entry.hoursWorked !== null) {
                        // hours_total data model: no clock times exist for this date, only a total
                        // hours(+OT) figure. lib/xlsx.ts's buildReviewRows synthesizes a normal
                        // editable clockIn/clockOut row from this instead of leaving it stuck as a
                        // read-only warning — see the main loop's identical branch above.
                        hoursEntries.push({
                            date: new Date(pageYear, entry.month - 1, entry.day),
                            clockIn: null,
                            hoursWorked: entry.hoursWorked,
                            otHours: entry.otHours,
                            source,
                            guessed: entry.guessed === true,
                        });
                        warnings.push({
                            source,
                            reason: `day=${entry.day} month=${entry.month}: only a total-hours figure was found (${entry.hoursWorked}h${entry.otHours ? ` + ${entry.otHours}h OT` : ""}), no clock in/out times — synthesized a placeholder Start/End on the review row from this total, please verify against the source PDF`,
                            category: "flagged_review",
                            date: entryDate,
                        });
                        continue;
                    }
                    if (!entry.times || entry.times.length === 0) {
                        // A mark with no actual readable clock time/hours/leave-code is NOT evidence
                        // of a worked day — same "never add a date's entry unless there's a real
                        // timing" principle as the agentic path above. Pushing nothing leaves this
                        // date uncovered, surfacing via the final coverage check (missing_data)
                        // instead of a fabricated, confidently-labeled 08:00-17:00 guess.
                        continue;
                    }
                    if (entry.times.length % 2 !== 0) {
                        // See the main loop's identical branch above — a lone clock value with a
                        // separately-stated OT figure is kept (synthesized into a review row by
                        // lib/xlsx.ts's buildReviewRows) rather than dropped.
                        if (entry.otHours !== null) {
                            hoursEntries.push({
                                date: new Date(pageYear, entry.month - 1, entry.day),
                                clockIn: entry.times[0],
                                hoursWorked: entry.hoursWorked,
                                otHours: entry.otHours,
                                source,
                                guessed: true,
                            });
                            warnings.push({
                                source,
                                reason: `day=${entry.day} month=${entry.month}: a clock-in time (${entry.times[0]}) and a separately-stated OT figure (${entry.otHours}h) were found, but no matching clock-out — synthesized a placeholder End time on the review row, please verify against the source PDF`,
                                category: "flagged_review",
                                date: entryDate,
                            });
                            continue;
                        }
                        warnings.push({
                            source,
                            reason: `day=${entry.day} month=${entry.month}: odd number of time values (${entry.times.join(", ")}) — cannot pair into clock-in/out shifts, skipped, please verify against the original page`,
                            category: "skipped_invalid",
                            date: entryDate,
                        });
                        continue;
                    }
                    if (entry.guessed === true) {
                        // entry.notes can itself already end in its own "please verify"-style call
                        // to action (e.g. the fallback-model resolution note above) — appending
                        // "please double check" unconditionally produced a visibly redundant
                        // "please verify — please double check" tail in that case.
                        const alreadyHasCta = entry.notes ? /verify|double check/i.test(entry.notes) : false;
                        warnings.push({
                            source,
                            reason: `day=${entry.day} month=${entry.month} is a model-derived guess (${entry.times.join(", ")})${entry.notes ? `: ${entry.notes}` : ""}${alreadyHasCta ? "" : " — please double check"}`,
                            category: "flagged_review",
                            date: entryDate,
                        });
                    }
                    // Pair consecutive values into shifts: [in1,out1,in2,out2,...] -> shift per pair.
                    // Multiple TimeEntry objects sharing the same date is exactly how lib/xlsx.ts
                    // already recognizes and handles a multi-shift day (see byCell grouping there).
                    for (let ti = 0; ti < entry.times.length; ti += 2) {
                        timeEntries.push({
                            date: new Date(pageYear, entry.month - 1, entry.day),
                            clockIn: entry.times[ti],
                            clockOut: entry.times[ti + 1],
                            source,
                            guessed: entry.guessed === true,
                            noBreak: entry.noBreak === true,
                            breakHours: entry.breakHours,
                            statedOtHours: entry.otHours,
                            bbox: entry.bbox,
                        });
                    }
                }
            } finally {
                // Safety net: every code path above that decides fileModelMode for this file (the
                // agentic branch's per-shape checks, and its own early returns) also resolves
                // fileGates.get(fi) itself — but a handful of returns BEFORE that branch even starts
                // (not a timesheet page, no resolvable year) and any thrown exception don't. Since
                // every later page of this file awaits that gate, leaving it unresolved would hang
                // them forever. Defaults to "primary" (not "fallback") here — these exits aren't
                // evidence the primary model itself can't read the document, just that this
                // particular first page didn't get far enough to say either way.
                if (isFileFirstPage && !fileModelMode.has(fi)) {
                    fileModelMode.set(fi, "primary");
                    fileGates.get(fi)!.resolve();
                }
                // Live progress — pushed into the polled job as soon as this page's own processing
                // reaches any exit point (success, non-timesheet skip, or total scan failure), so
                // public/index.html can render "page N done" without waiting for the whole batch.
                // Overwritten with the authoritative final pageReviews (including coverage-check-
                // attached warnings) once the whole job finishes below.
                const job = processJobs.get(jobId);
                if (job && job.status === "running") {
                    job.pages[orderIndex] = {
                        source,
                        image: displayImage,
                        fileIndex: fi,
                        pageIndex: i,
                        entries: entriesForSource(source),
                        warnings: warnings.filter(w => w.source.split(", ").includes(source)),
                        dataModel,
                        pageContext,
                        resolvedYear: resolvedYearBySource.get(source) ?? null,
                        resolvedMonth: resolvedMonthBySource.get(source) ?? null,
                        modelsUsed: [...(pageModelsUsed.get(source) ?? new Set<string>())],
                        rosterMatch: pageRosterMeta.get(source),
                        interpretationDisagreement: pageInterpretationDisagreement.get(source),
                    };
                }
            }
    }

    // Concurrency-limited pool: starts every page's own task, up to pageConcurrencyLimit at once,
    // and starts the next queued page the moment any in-flight page finishes — so a fast page
    // frees its slot for the next one immediately rather than waiting for the whole current batch
    // to settle. pageConcurrencyLimit can shrink mid-run (see processPage's failedCount check
    // above), which this checks fresh every time a slot opens, so a mid-job reduction throttles
    // every page queued after that point without needing to touch pages already in flight.
    if (pageTasks.length > 0) {
        await new Promise<void>(resolve => {
            let nextIdx = 0;
            let active = 0;
            function pump() {
                // Once cancelled, stop STARTING new pages — in-flight pages notice the same signal
                // inside their own vision calls (threaded through scanPageImage/verifyDatesOnPage/
                // runAgentLoop above) and wind down on their own, rather than being hard-killed here.
                while (!signal?.aborted && active < pageConcurrencyLimit && nextIdx < pageTasks.length) {
                    const orderIndex = nextIdx;
                    const { fi, i } = pageTasks[nextIdx++];
                    active++;
                    // .catch() here, not just .finally() — processPage's own try/finally already
                    // records this page's progress (job.pages[orderIndex]) before any exception can
                    // escape, so nothing is silently lost, but an uncaught rejection would otherwise
                    // still propagate past .finally() (which passes rejections through, it doesn't
                    // swallow them) into a genuine Node unhandledRejection — see
                    // bankStatementJob.ts's processBankPage for the same gap caught with full repro.
                    processPage(fi, i, orderIndex).catch(e => {
                        console.error(`timesheet page ${fi}-${i} failed unexpectedly:`, e);
                    }).finally(() => {
                        active--;
                        // Also resolves once cancelled and every in-flight page has wound down, even
                        // though nextIdx never reached pageTasks.length — otherwise a cancel mid-run
                        // would leave this promise (and the whole job) hanging forever.
                        if (active === 0 && (nextIdx >= pageTasks.length || signal?.aborted)) resolve();
                        else pump();
                    });
                }
                if (active === 0 && (nextIdx >= pageTasks.length || signal?.aborted)) resolve(); // covers "already cancelled before the first page started"
            }
            pump();
        });
    }

    // No cross-page/weekday-pattern inference of missing days — a day with no entry anywhere
    // stays uncovered and gets flagged below (coverage check), rather than having hours
    // fabricated from a same-weekday pattern elsewhere in the month. Previously this inferred
    // gaps from weekday patterns, but that produced entries for days the source PDF never
    // actually showed (e.g. a day before the earliest page any file covered) — a wrong entry on
    // a wage claim is worse than a visible, honest gap.

    // A date outside the declared claim period must never reach reviewRows/scanOutput/pageReviews —
    // the caseworker is paying/claiming for the declared period only, so an entry the model happened
    // to read off a page (e.g. a trailing week of the prior month visible at the top of a scanned
    // sheet) is excluded here, not just hidden later by client-side rendering. Runs once, after every
    // page has finished contributing entries, so it catches every source (plain clock times, rest
    // days, hours-only rows) in one place rather than needing the same check repeated at each push
    // site above. Either bound can be undeclared (undefined) — only the declared side is enforced.
    if (claimStartDate || claimEndDate) {
        const withinClaimPeriod = (dateStr: string) =>
            (!claimStartDate || dateStr >= claimStartDate) && (!claimEndDate || dateStr <= claimEndDate);
        for (let i = timeEntries.length - 1; i >= 0; i--) {
            const e = timeEntries[i];
            const dateStr = toLocalDateString(e.date);
            if (withinClaimPeriod(dateStr)) continue;
            warnings.push({
                source: e.source,
                reason: `${e.date.toDateString()} was read off the source document but falls outside the declared claim period — excluded from the claim.`,
                category: "outside_claim_period",
                date: dateStr,
            });
            timeEntries.splice(i, 1);
        }
        for (let i = restDays.length - 1; i >= 0; i--) {
            const r = restDays[i];
            const dateStr = `${r.year}-${String(r.month).padStart(2, "0")}-${String(r.day).padStart(2, "0")}`;
            if (withinClaimPeriod(dateStr)) continue;
            warnings.push({
                source: r.source,
                reason: `${new Date(r.year, r.month - 1, r.day).toDateString()} was read off the source document but falls outside the declared claim period — excluded from the claim.`,
                category: "outside_claim_period",
                date: dateStr,
            });
            restDays.splice(i, 1);
        }
        for (let i = hoursEntries.length - 1; i >= 0; i--) {
            const h = hoursEntries[i];
            const dateStr = toLocalDateString(h.date);
            if (withinClaimPeriod(dateStr)) continue;
            warnings.push({
                source: h.source,
                reason: `${h.date.toDateString()} was read off the source document but falls outside the declared claim period — excluded from the claim.`,
                category: "outside_claim_period",
                date: dateStr,
            });
            hoursEntries.splice(i, 1);
        }
    }

    // One row per calendar date (multi-shift days already collapsed into a single span+break) —
    // this is the editable seed for the human-review step in the browser. Nothing gets written to
    // the spreadsheet until the reviewer submits their (possibly corrected) rows to /api/generate.
    const reviewRows = buildReviewRows(timeEntries, restDays, standardBreakHours, hoursEntries);

    // A day is "covered" once it has a review row at all (worked or rest day) — this is a
    // pre-generate PREVIEW of coverage, not the final word (fillTimesheetFromRows does its own
    // 24h-sanity check later and can still reject a row the human never fixed).
    const coveredByMonth = new Map<string, Set<number>>(); // key `${year}-${monthIndex0}`
    for (const r of reviewRows) {
        const [y, m, d] = r.date.split("-").map(Number);
        const k = `${y}-${m - 1}`;
        (coveredByMonth.get(k) ?? coveredByMonth.set(k, new Set()).get(k)!).add(d);
    }

    // A day that reconciliation already explained with a specific warning (e.g. "dropped due to
    // conflicting reads") doesn't need this generic catch-all repeating "no entry anywhere" for
    // the exact same date — that's the duplication that made the warnings list feel long-winded.
    // Only dates with zero explanation anywhere get the generic message.
    const explainedDates = new Set(warnings.map(w => w.date).filter((d): d is string => d !== undefined));

    // Final coverage check: every skip path above (reconcile, fillTimesheet) is supposed to
    // leave a warning behind — but a page whose model output is a successfully parsed, genuinely
    // empty array isn't a "failure" by any check above, so if that happens on every attempt for
    // a page, a day can vanish with zero trail. Walk every calendar day of every month actually
    // touched by this upload and loudly flag anything still uncovered, regardless of which step
    // (or bug) caused it, so a day is never silently missing again. No inference happens here —
    // an uncovered day just stays uncovered and gets flagged for the user to check manually.
    const monthSummary: { label: string; filled: number; total: number }[] = [];
    for (const [key, daysCovered] of [...coveredByMonth].sort()) {
        const [y, monthIndex0] = key.split("-").map(Number);
        const daysInMonth = new Date(y, monthIndex0 + 1, 0).getDate();
        let daysInClaimPeriod = 0;
        for (let day = 1; day <= daysInMonth; day++) {
            const dateStr = `${y}-${String(monthIndex0 + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            // A day outside the declared claim period isn't expected to be covered at all (its
            // entries, if any, were already dropped above) — skip it here too, rather than flagging
            // "no entry" for a date nobody is claiming.
            if (claimStartDate && dateStr < claimStartDate) continue;
            if (claimEndDate && dateStr > claimEndDate) continue;
            daysInClaimPeriod++;
            if (daysCovered.has(day)) continue;
            if (explainedDates.has(dateStr)) continue;
            const date = new Date(y, monthIndex0, day);
            warnings.push({
                source: "coverage check",
                reason: `${date.toDateString()} has no entry anywhere — not read by any scan attempt on any page, and not a confirmed rest day. Please check the source PDF for this date directly.`,
                category: "missing_data",
                date: dateStr,
            });
        }
        monthSummary.push({ label: `${MONTH_ABBR[monthIndex0]} ${y}`, filled: daysCovered.size, total: daysInClaimPeriod });
    }

    // Every entry that was attempted, with its exact origin (a specific page/band scan), so a
    // wrong result (e.g. dates appearing that the source PDF never showed) can be traced back
    // without needing to reproduce the run to find out.
    const scanOutput = [
        ...timeEntries.map(e => ({
            date: toLocalDateString(e.date),
            type: "worked" as const,
            clockIn: e.clockIn,
            clockOut: e.clockOut,
            guessed: e.guessed,
            source: e.source,
        })),
        ...restDays.map(r => ({
            date: `${r.year}-${String(r.month).padStart(2, "0")}-${String(r.day).padStart(2, "0")}`,
            type: "rest_day" as const,
            source: r.source,
        })),
        ...hoursEntries.map(h => ({
            date: toLocalDateString(h.date),
            type: "hours_worked" as const,
            hoursWorked: h.hoursWorked,
            otHours: h.otHours,
            guessed: h.guessed,
            source: h.source,
        })),
    ].sort((a, b) => a.date.localeCompare(b.date));

    // Side-by-side review data: each page's (downscaled) image next to everything relevant to
    // it — every entry attempted from that page (written, flagged, or guessed) plus every warning
    // about it, so a user can visually compare the source handwriting against what the pipeline
    // produced without needing the separate scan-output JSON download. This is the authoritative
    // version — supersedes the live in-progress snapshots pushed into processJobs during the loop
    // above, since only here do coverage-check warnings get attached to their nearest page (below).
    //
    // Every warning attached to a page here is tracked in `assignedWarnings` and excluded from the
    // top-level `warnings` field below — a warning about a specific page belongs next to that page,
    // not duplicated in a separate general list. Only warnings with no page to attach to (e.g. the
    // coverage check for a day nothing ever read, or a file-level "could not read PDF" error) stay
    // in the general list.
    const allWarnings = warnings;
    const assignedWarnings = new Set<FillWarning>();
    // Holes (pages that threw before ever writing their pageImages slot — see processPage) are
    // dropped here; every slot that DID get written keeps its original upload-order position
    // relative to the others, since pageImages was written by index, not push().
    const orderedPageImages = pageImages.filter((p): p is { source: string; image: string; fileIndex: number; pageIndex: number } => p !== undefined);
    const pageReviews: PageReview[] = orderedPageImages.map(({ source, image, fileIndex, pageIndex }) => {
        const entries = entriesForSource(source);

        // Some warnings combine multiple sources into one comma-joined string (e.g. a multi-shift
        // day's shifts collapsing into one row) — split-and-match avoids a prefix false-positive
        // like "file.pdf p1" wrongly matching a warning actually about "file.pdf p10".
        const pageWarnings = allWarnings.filter(w => w.source.split(", ").includes(source));
        pageWarnings.forEach(w => assignedWarnings.add(w));

        const meta = pageMeta.get(source);
        const modelsUsed = [...(pageModelsUsed.get(source) ?? new Set<string>())];
        return {
            source,
            image,
            fileIndex,
            pageIndex,
            entries,
            warnings: pageWarnings,
            dataModel: meta?.dataModel ?? "unclear",
            pageContext: meta?.pageContext ?? "",
            resolvedYear: resolvedYearBySource.get(source) ?? null,
            resolvedMonth: resolvedMonthBySource.get(source) ?? null,
            modelsUsed,
            rosterMatch: pageRosterMeta.get(source),
            interpretationDisagreement: pageInterpretationDisagreement.get(source),
        };
    });

    // A warning with no specific page source (e.g. the coverage check for a day nothing read at
    // all) still carries a date — matched to whichever page's actual entries sit closest to that
    // day, so it lands next to the page it would have appeared on if the data existed, rather
    // than a generic top-level list. Matched by nearest day-of-month, not just "any page sharing
    // that month" — matters when a month spans multiple pages (e.g. Dec 1-18 on page 1, Dec 19-29
    // on page 2), where a missing day near the end of the month belongs with the page covering
    // that range, not whichever page happens to come first.
    const pageMonthRanges = pageReviews.map(pr => {
        const ranges = new Map<string, { minDay: number; maxDay: number }>(); // "YYYY-MM" -> day range
        for (const e of pr.entries) {
            const ym = e.date.slice(0, 7);
            const day = Number(e.date.slice(8, 10));
            const existing = ranges.get(ym);
            if (!existing) ranges.set(ym, { minDay: day, maxDay: day });
            else {
                existing.minDay = Math.min(existing.minDay, day);
                existing.maxDay = Math.max(existing.maxDay, day);
            }
        }
        return ranges;
    });
    for (const w of allWarnings) {
        if (assignedWarnings.has(w) || !w.date) continue;
        const ym = w.date.slice(0, 7);
        const day = Number(w.date.slice(8, 10));
        let bestIdx = -1;
        let bestDistance = Infinity;
        pageMonthRanges.forEach((ranges, idx) => {
            const range = ranges.get(ym);
            if (!range) return;
            const distance = day < range.minDay ? range.minDay - day : day > range.maxDay ? day - range.maxDay : 0;
            if (distance < bestDistance) {
                bestDistance = distance;
                bestIdx = idx;
            }
        });
        if (bestIdx !== -1) {
            pageReviews[bestIdx].warnings.push(w);
            assignedWarnings.add(w);
        }
    }

    const generalWarnings = allWarnings.filter(w => !assignedWarnings.has(w));

    // Awaited last (not right after being kicked off) so its work overlapped with the timesheet
    // loop above rather than blocking ahead of it.
    const ipa = await ipaPromise;

    const job = processJobs.get(jobId);
    if (!job) return; // expired/evicted before the scan finished — nothing left to report to
    job.pages = pageReviews;
    // Every distinct year actually resolved across the upload's pages, not a single job-wide
    // value — a real upload can genuinely span a year boundary (see the prescan comment above).
    // public/index.html surfaces this as-is so a caseworker can sanity-check what got detected.
    const years = [...new Set(resolvedYearBySource.values())].sort((a, b) => a - b);
    job.result = {
        success: true,
        years,
        warnings: generalWarnings,
        monthSummary,
        scanOutput,
        pageReviews,
        reviewRows,
        ipa,
        ipaImage,
        ipaWarning,
        costUsd: totalCostUsd,
        costByModel,
        durationMs: Date.now() - startedAt,
        cancelled: job.status === "cancelled",
    };
    // The cancel endpoint (server.ts) may have already flipped status to "cancelled" while this
    // was still assembling — don't stomp that back to "done". Either way job.result above still
    // reflects whatever pages actually finished, so a cancelled run still renders a (partial) result
    // instead of nothing.
    if (job.status === "running") job.status = "done";
    // Only a genuine successful completion gets saved to history — a cancelled run's partial
    // result is still useful to render live, but isn't worth persisting as a "scan".
    if (job.status === "done") {
        if (appendToScanId) {
            // allowAnyOwner: true — the route that kicked off this append (server.ts's
            // POST /api/claims/:groupId/append) already resolved the claim via getClaimGroupAny
            // (any authenticated user, not just its owner), so the permission decision has already
            // been made by the time execution reaches here; re-enforcing ownership at this inner
            // call would silently undo that for every job type whose completion lands here.
            appendScanPages(appendToScanId, job.userId, {
                result: job.result,
                costUsd: job.result.costUsd as number,
                durationMs: job.result.durationMs as number,
            }, true);
        } else {
            persistScan({
                id: jobId,
                claimId,
                scanType: "timesheet",
                userId: job.userId,
                userFullname: job.userFullname,
                userEmail: job.userEmail,
                title: ipa?.workerName ?? null,
                costUsd: job.result.costUsd as number,
                durationMs: job.result.durationMs as number,
                result: job.result,
                ipaImage,
            });
        }
    }
}
