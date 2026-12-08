import * as path from "path";
import { resizeForDisplay, rotateImage, combineHints, type PagedImages } from "../ocr";
import { extractMedicalCertificateEntries, mergeMedicalCertificateEntries, type MedicalCertificateEntry } from "../medicalCertificates";
import { persistScan, appendScanPages } from "../history";
import {
    loadPagesForFile,
    SCAN_TEMPERATURES,
    runSequentially,
    JOB_TTL_MS,
    MAX_PAGES_PER_JOB,
    MAX_PAGE_CONCURRENCY,
    checkPageCount,
    cleanupJobDir,
    jobPagesDir,
} from "./shared";

// Same standalone-job shape as the medical bills job (see ./medicalBillsJob) — a medical
// certificate scan checks for proof of MC leave and is its own independent cross-check, not part
// of the timesheet/IPA pipeline or the medical bills (billed-amount) one.
// fileIndex/pageIndex let the client build this page's "Rotate + Rescan" key directly from the
// scan's own result, instead of depending on a separate positional zip against the /api/preview
// staging data (that dependency meant rescan silently disappeared whenever preview was skipped).
export type MedicalCertificatesPageResult = { source: string; image: string; fileIndex: number; pageIndex: number; entries: MedicalCertificateEntry[] };
export type MedicalCertificateJob = {
    status: "running" | "done" | "error";
    pages: MedicalCertificatesPageResult[];
    result: { entries: (MedicalCertificateEntry & { source: string })[]; costUsd: number; durationMs: number } | null;
    error: string | null;
    // See BankStatementJob's identical fields (lib/jobs/bankStatementJob.ts) for why these exist.
    userId: number;
    userFullname: string;
    userEmail: string;
};
export const medicalCertJobs = new Map<string, MedicalCertificateJob>();

/**
 * Rescans ONE already-rendered page image — same SCAN_TEMPERATURES multi-attempt +
 * mergeMedicalCertificateEntries voting as the main per-page loop above, scoped to a single page
 * with no file/PDF-rendering step. Used by `POST /api/claims/:groupId/rescan-page`.
 */
export async function rescanPersistedMedicalCertPage(pageImageBase64: string, interpretationHint?: string): Promise<{ entries: MedicalCertificateEntry[]; costUsd: number }> {
    const results = await runSequentially(
        SCAN_TEMPERATURES.map(({ temperature, seed }) => () => extractMedicalCertificateEntries(pageImageBase64, temperature, seed, interpretationHint))
    );
    let costUsd = 0;
    const attempts: MedicalCertificateEntry[][] = [];
    for (const result of results) {
        if (result.status === "fulfilled") {
            attempts.push(result.value.entries);
            costUsd += result.value.cost;
        } else {
            console.error("medical certificate single-page rescan attempt failed:", result.reason);
        }
    }
    return { entries: mergeMedicalCertificateEntries(attempts), costUsd };
}
/** Schedules a medical-certificate job's entry to be evicted from {@link medicalCertJobs} after {@link JOB_TTL_MS}, and reclaims its temp page dir immediately. */
export function scheduleMedicalCertJobCleanup(jobId: string) {
    cleanupJobDir(jobPagesDir(jobId));
    setTimeout(() => medicalCertJobs.delete(jobId), JOB_TTL_MS);
}

/**
 * Runs the full medical-certificate scan pipeline for one `/api/medical-certificates` job: scans
 * every page for granted-leave-period entries with {@link SCAN_TEMPERATURES}'s multi-attempt
 * pattern, and writes the final result into `medicalCertJobs.get(jobId)`.
 *
 * @param jobId - The job's id in {@link medicalCertJobs} (already set to `"running"` by the caller).
 * @param claimId - Groups this scan together with any other scan types submitted in the same
 * combined "Extract details" click (see lib/history.ts's `claims` table) — forwarded straight into
 * persistScan at the end of this function.
 * @param files - The uploaded medical certificate files.
 * @param rotations - Human-confirmed page rotations, keyed `"<fileIndex>-<pageIndex>"`.
 * @param excludedPages - Pages dropped by the caseworker in staging, same keying as `rotations`.
 * @param interpretationHint - Free text typed into the single-page "Rescan" popup
 * (public/index.html) — forwarded into every page this request scans. See
 * lib/ocr/visionClient.ts's `withRescanHint`.
 */
export async function runMedicalCertificateJob(
    jobId: string,
    claimId: string,
    appendToScanId: string | undefined,
    files: Express.Multer.File[],
    rotations: Record<string, number>,
    excludedPages: Set<string>,
    interpretationHint?: string,
    // A note attached to one SPECIFIC uploaded file (public/index.html's per-file note inputs),
    // keyed by that file's 0-indexed position in `files` — see lib/ocr/visionClient.ts's
    // combineHints for how it's merged with the claim-wide interpretationHint above.
    perFileHints?: Record<number, string>
) {
    const job = medicalCertJobs.get(jobId);
    if (!job) return;
    const startedAt = Date.now();
    let totalCostUsd = 0;

    const imagesByFile: (PagedImages | undefined)[] = [];
    for (let fi = 0; fi < files.length; fi++) {
        try {
            imagesByFile[fi] = await loadPagesForFile(files[fi], path.join(jobPagesDir(jobId), `file-${fi}`), MAX_PAGES_PER_JOB);
        } catch (e: any) {
            console.error(`failed to load pages for ${files[fi].originalname}:`, e);
        }
    }

    try {
        checkPageCount(imagesByFile.reduce((sum, p) => sum + (p?.length ?? 0), 0));
    } catch (e: any) {
        job.status = "error";
        job.error = e.message;
        return;
    }

    const pageTasks: { fi: number; pi: number }[] = [];
    for (let fi = 0; fi < files.length; fi++) {
        const pageCount = imagesByFile[fi]?.length ?? 0;
        for (let pi = 0; pi < pageCount; pi++) {
            if (excludedPages.has(`${fi}-${pi}`)) continue;
            pageTasks.push({ fi, pi });
        }
    }
    // Capped at MAX_PAGE_CONCURRENCY pages in flight at once (see shared.ts), ratcheting down
    // (never back up) if a page's scan fails — same adaptive-concurrency pattern as the timesheet,
    // bank-statement, and medical-bills job runners.
    let pageConcurrencyLimit = Math.min(MAX_PAGE_CONCURRENCY, Math.max(1, pageTasks.length));
    const pages: (MedicalCertificatesPageResult | undefined)[] = new Array(pageTasks.length);
    job.pages.length = pageTasks.length;

    async function processMedicalCertPage(fi: number, pi: number, orderIndex: number): Promise<void> {
        const file = files[fi];
        const source = `${file.originalname} p${pi + 1}`;
        // Wrapped end-to-end — see bankStatementJob.ts's processBankPage for why: the only caller
        // (the pump loop below) attaches `.finally()`, not `.catch()`, so a failure anywhere in this
        // function used to escape as a genuine Node `unhandledRejection` and leave
        // `pages[orderIndex]` permanently `undefined` (silently dropped from results).
        try {
            const images = imagesByFile[fi]!;
            const key = `${fi}-${pi}`;
            const rotation = rotations[key] || 0;
            if (rotation) await images.set(pi, await rotateImage(await images.get(pi), rotation));
            const pageImage = await images.get(pi);

            const page: MedicalCertificatesPageResult = { source, image: await resizeForDisplay(pageImage, 1400), fileIndex: fi, pageIndex: pi, entries: [] };
            const results = await runSequentially(
                SCAN_TEMPERATURES.map(({ temperature, seed }) => () => extractMedicalCertificateEntries(pageImage, temperature, seed, combineHints(interpretationHint, perFileHints?.[fi])))
            );
            const attempts: MedicalCertificateEntry[][] = [];
            let failedCount = 0;
            for (const result of results) {
                if (result.status === "fulfilled") {
                    attempts.push(result.value.entries);
                    totalCostUsd += result.value.cost;
                } else {
                    failedCount++;
                    console.error(`medical certificate scan failed for ${source}:`, result.reason);
                }
            }
            if (failedCount > 0) {
                const reduced = Math.max(1, Math.floor(pageConcurrencyLimit / 2));
                if (reduced < pageConcurrencyLimit) {
                    console.warn(`${source}: ${failedCount}/${SCAN_TEMPERATURES.length} scan attempts failed — reducing page concurrency ${pageConcurrencyLimit} -> ${reduced} for the rest of this job`);
                    pageConcurrencyLimit = reduced;
                }
            }
            page.entries = mergeMedicalCertificateEntries(attempts);
            pages[orderIndex] = page;
            if (job!.status === "running") job!.pages[orderIndex] = page;
        } catch (e: any) {
            console.error(`medical certificate page failed to load/process for ${source}:`, e);
            const errorPage: MedicalCertificatesPageResult = {
                source: `${source} — failed to process (${e.message || e}), please re-upload or rescan this page`,
                image: "",
                fileIndex: fi,
                pageIndex: pi,
                entries: [],
            };
            pages[orderIndex] = errorPage;
            if (job!.status === "running") job!.pages[orderIndex] = errorPage;
        }
    }

    if (pageTasks.length > 0) {
        await new Promise<void>(resolve => {
            let nextIdx = 0;
            let active = 0;
            function pump() {
                while (active < pageConcurrencyLimit && nextIdx < pageTasks.length) {
                    const orderIndex = nextIdx;
                    const { fi, pi } = pageTasks[nextIdx++];
                    active++;
                    processMedicalCertPage(fi, pi, orderIndex).finally(() => {
                        active--;
                        if (nextIdx >= pageTasks.length && active === 0) resolve();
                        else pump();
                    });
                }
            }
            pump();
        });
    }

    const orderedPages = pages.filter((p): p is MedicalCertificatesPageResult => p !== undefined);
    const entries = orderedPages
        .flatMap(p => p.entries.map(e => ({ ...e, source: p.source })))
        .sort((a, b) => a.leaveFrom.localeCompare(b.leaveFrom));

    job.pages = orderedPages;
    job.result = { entries, costUsd: totalCostUsd, durationMs: Date.now() - startedAt };
    job.status = "done";
    if (appendToScanId) {
        // allowAnyOwner: true — see lib/jobs/timesheetJob.ts's identical call for why.
        appendScanPages(appendToScanId, job.userId, {
            result: job.result,
            pages: job.pages,
            costUsd: job.result.costUsd,
            durationMs: job.result.durationMs,
        }, true);
    } else {
        persistScan({
            id: jobId,
            claimId,
            scanType: "medical_certificates",
            userId: job.userId,
            userFullname: job.userFullname,
            userEmail: job.userEmail,
            title: null,
            costUsd: job.result.costUsd,
            durationMs: job.result.durationMs,
            result: job.result,
            pages: job.pages,
        });
    }
}
