import type { FillWarning } from "./xlsx";
import { matchWorker, type RosterCandidate, type WorkerMatchConfidence } from "./workerMatch";

// A single date's row/cell can never legitimately span this much of the FULL PAGE's height — even
// a sparse page with as few as ~10 real rows still has each row under this, and a genuinely dense
// page (20-31 rows) puts it several times over. A model occasionally reports a wildly oversized
// height anyway (observed live: h=0.45 — nearly half the page — for what was visually a single
// handwritten row), which renders as a highlight box visually spanning many OTHER rows above/below
// the real one, actively misleading rather than just imprecise. CLAMPED (not rejected) to this cap
// — rejecting outright (an earlier version of this) left most rows with no highlight at all
// whenever the model's estimate ran a bit generous, which is worse than a box that's merely capped
// at a sane size; a clamped box still points the caseworker at roughly the right area.
export const MAX_BBOX_HEIGHT_FRACTION = 0.12;

// Coerces a model-reported bbox into {x,y,w,h} (all finite, in [0,1]), or null if it isn't usable.
// Unlike e.g. lib/payslips.ts, raw timesheet scan output is otherwise trusted as-is with no
// coercion layer — bbox gets this one because a model occasionally reports it as a bare
// [x,y,w,h] array instead of the requested {x,y,w,h} object (observed live on both the agentic and
// legacy scan paths), which would otherwise silently become `{x: undefined, ...}` wherever it's
// consumed (the review UI's highlight box) instead of being caught here.
/**
 * Coerces a model-reported bbox (object `{x,y,w,h}` or bare array `[x,y,w,h]`) into the canonical
 * `{x,y,w,h}` shape (height clamped to {@link MAX_BBOX_HEIGHT_FRACTION}), or `null` if it isn't
 * usable at all.
 *
 * @param v - The raw `bbox` value from a model's JSON reply.
 * @returns The coerced bbox, or `null`.
 */
export function coerceBbox(v: unknown): { x: number; y: number; w: number; h: number } | null {
    const inRange = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
    if (Array.isArray(v) && v.length === 4 && v.every(inRange)) {
        const [x, y, w, h] = v as number[];
        return { x, y, w, h: Math.min(h, MAX_BBOX_HEIGHT_FRACTION) };
    }
    if (typeof v === "object" && v !== null) {
        const o = v as Record<string, unknown>;
        if (inRange(o.x) && inRange(o.y) && inRange(o.w) && inRange(o.h)) {
            return { x: o.x, y: o.y, w: o.w, h: Math.min(o.h, MAX_BBOX_HEIGHT_FRACTION) };
        }
    }
    return null;
}

// Coerces a model-reported per-entry year into a 4-digit number, or null if it isn't usable. Most
// pages never print a year at all (see ParsedEntry.year's own comment) — this only matters for the
// minority that genuinely do (e.g. a duty-roster grid with full "29/12/25" column headers, like
// sample-data/745X/745X_Timesheets.pdf p13). A 2-digit year (the common case — "25", "26") is
// normalized to the 2000s; a model occasionally reporting it as a numeric string rather than a
// number is tolerated the same way lib/payslips.ts's num() helper does for its own fields.
// Deliberately NOT validated against SUPPORTED_YEARS here — that's a job-level business rule
// (lib/jobs/shared.ts), and this file has no reason to depend on it; the caller (applyParsedEntries
// in lib/jobs/timesheetJob.ts) is where that check belongs, same place pageYear itself is checked.
/**
 * Coerces a model-reported per-entry year value (number or numeric string, 2-digit or 4-digit)
 * into a 4-digit year, or `null` if it isn't a usable number at all.
 *
 * @param v - The raw `year` value from a model's JSON reply for one date entry/cell.
 * @returns The coerced 4-digit year, or `null`.
 */
export function coerceYear(v: unknown): number | null {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (!Number.isFinite(n)) return null;
    const year = Math.trunc(n);
    if (year >= 0 && year < 100) return 2000 + year;
    if (year >= 1000 && year < 10000) return year;
    return null;
}

// Generic numeric coercion for a model-reported field that isn't a year (no 2-digit/4-digit
// normalization needed) — currently just ParsedEntry.breakHours. Tolerates a numeric string the
// same way coerceYear/lib/payslips.ts's num() helper do for their own fields.
/**
 * Coerces a value to a finite number, or `null` if it isn't one (numeric strings tolerated).
 *
 * @param v - The raw value from a model's JSON reply.
 * @returns The coerced number, or `null`.
 */
export function coerceOptionalNumber(v: unknown): number | null {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
}

export type ParsedEntry = {
    day: number | null;
    month: number | null;
    // The year THIS SPECIFIC entry's date was printed with, if the source document actually prints
    // one at the cell/column level (not inferred from a page title or neighboring entry) — null in
    // the overwhelming majority of cases, where a page states its year once (a "Month Year" header,
    // a filename) rather than per-row/per-column. Exists specifically for a page whose table spans
    // a year boundary with the year printed per-column (e.g. a duty-roster grid showing
    // "29/12/25" through "4/1/26" across one week — sample-data/745X/745X_Timesheets.pdf p13):
    // without this, every entry on that page would be stamped with the SAME single page-level year
    // (lib/jobs/timesheetJob.ts's pageYear), silently mis-dating whichever half of the page
    // disagreed with it. applyParsedEntries prefers this field when present (and a supported year),
    // falling back to pageYear otherwise — never the reverse.
    year: number | null;
    // ALL raw clock values seen on this row, left-to-right (chronological) — NOT pre-grouped into
    // shifts. A normal day is [clock_in, clock_out] (length 2); a split day/night shift is
    // [in1, out1, in2, out2] (length 4); asking the model to enumerate every value it sees rather
    // than decide up front "this is N shifts" turned out far more reliable — it kept collapsing
    // 4-value rows down to 2 when asked to pre-group them into shift objects. Shift-pairing
    // happens downstream in server.ts once the value count is known.
    times: number[] | null;
    // Some source pages (a real-world upload batch turned out to include many of these — see
    // lib/ocr.ts's PageDataModel) record only a total number of hours worked per day, with no
    // clock in/out times anywhere on the page. hoursWorked/otHours are the alternative to `times`
    // for that case — always null together with times being populated, never both at once (times
    // takes priority whenever clock times are genuinely present, per the scan prompt).
    hoursWorked: number | null;
    otHours: number | null;
    // True only when the page explicitly states no meal break was taken this date (see
    // server.ts's buildPrompt) — distinct from simply not knowing, which is false/null and lets
    // the caseworker's declared standard break apply downstream as usual (lib/xlsx.ts's
    // buildReviewRows). Only meaningful alongside `times`; null/ignored on a rest day or
    // hours-only row where there's no break to speak of either way.
    noBreak: boolean | null;
    // The day's own printed cumulative break duration, in hours, if the source page states one
    // directly — some timesheets print a start time, an end time, and a separate THIRD column that
    // is a break total rather than a third clock time (distinct from a genuine split-shift day,
    // which is encoded as 4+ values in `times` instead). null in the overwhelming majority of cases
    // (nothing of the kind printed), which lets the caseworker's declared standard break apply
    // downstream as usual (lib/xlsx.ts's buildReviewRows). Only meaningful alongside `times` of
    // length 2 (a single shift); ignored on a rest day, an hours-only row, or a genuine multi-shift
    // day (that one's break is the observed gap between shifts, computed downstream, not this field).
    breakHours: number | null;
    guessed: boolean | null;
    rest_day: boolean | null;
    notes: string | null;
    // Where on the page image this date's row/cell was read from, as fractions (0-1) of the
    // image's width/height — lets the review UI draw a highlight box over the source image on
    // hover. null if the model didn't return a usable box; this is best-effort, not pixel-exact.
    // Trusted as-is from the model's JSON, same as every other field on this type (no separate
    // coercion step exists for timesheet rows, unlike e.g. lib/payslips.ts).
    bbox: { x: number; y: number; w: number; h: number } | null;
};

// A clock time is stored as a bare HHMM integer (e.g. 800 = 8:00am). The minutes component
// (the value mod 100) must be 00-59 — anything else (e.g. 1074, which would mean "10:74") is not
// a different opinion about what the digits say, it's a value that cannot represent any real
// clock time at all. Treating it as a normal vote lets it "disagree" with a genuinely correct
// reading from another attempt and drop an otherwise-recoverable day. 2400 is allowed as the
// documented sentinel for a shift ending exactly at midnight.
/**
 * Checks whether a bare HHMM integer can represent a real clock time (minutes 00-59, hours 0-23,
 * or the documented `2400` midnight sentinel) — used to exclude unreadable values from voting
 * rather than letting them "disagree" with a genuinely correct reading.
 *
 * @param t - The clock time as a bare HHMM integer, e.g. `800` for 8:00am.
 * @returns Whether `t` could represent a real clock time.
 */
// Both the per-row transcription prompt (lib/timesheetPrompt.ts) and the agentic system prompt
// (lib/ocr/agentLoop.ts) document 2400 as the ONE sentinel for "shift ends exactly at midnight" —
// but observed live, independent attempts don't always follow it consistently: the exact same
// visual "8am to 12am" shift came back as times [800, 2400] from one attempt and [800, 0] from
// another, in the same reconciliation. Both encode the identical real-world reading; without this,
// reconcileAttempts' exact-value voting below sees "2400" and "0" as a genuine disagreement and
// drops an otherwise-unanimous day (confirmed live: this is what was silently dropping 3 March
// 2026 on sample-data/137X/137X_Timesheets.pdf — the model read it correctly every time, reconcile
// just couldn't see that). Only the LAST value in a times array is normalized — a 0 earlier in the
// array (e.g. a shift literally starting at midnight) is a different, much rarer claim that isn't
// safe to blanket-rewrite the same way.
/**
 * Normalizes a trailing `0` (shift-end midnight, a value some attempts report instead of the
 * documented `2400` sentinel) to `2400`, so two attempts' otherwise-identical readings of a
 * midnight-ending shift compare equal during reconciliation instead of "disagreeing."
 *
 * @param times - The raw times array from one attempt's reading of a date.
 * @returns The same array with a trailing `0` rewritten to `2400`, or unchanged otherwise.
 */
function normalizeMidnightEnd(times: number[] | null): number[] | null {
    if (!times || times.length === 0) return times;
    const last = times[times.length - 1];
    if (last !== 0) return times;
    return [...times.slice(0, -1), 2400];
}

export function isPlausibleTime(t: number): boolean {
    // Despite the `number` type, a times array's elements aren't guaranteed to actually be numbers
    // at runtime — the model's JSON output is trusted as-is. A stray `null` (observed live: the
    // agentic loop reading an overnight end-time it couldn't decide how to encode, e.g. "8:00am to
    // 4:00am" -> [800, null] instead of [800, 400]) would otherwise silently pass as "plausible":
    // JS coerces `null < 0` to `0 < 0` (false) and `null % 100` to `0`, so the checks below would
    // treat it as a valid midnight-ish time instead of catching it as unreadable. That let a
    // half-invalid time pair win unanimous/majority voting and get written through with a literal
    // `null` clockOut, silently lost further downstream instead of being excluded from voting here
    // like any other implausible value.
    if (typeof t !== "number" || !Number.isFinite(t)) return false;
    if (t < 0) return false;
    if (t === 2400) return true;
    const minutes = t % 100;
    const hours = Math.floor(t / 100);
    // Real failure mode: a source timestamp with seconds (e.g. "19:50:07" from a phone app's
    // punch-log screen) getting mashed into one bare number instead of the colon just being
    // dropped — 195007 passes a minutes-only check (07 < 60) despite being nonsense. Hours must
    // be a real hour-of-day.
    return minutes < 60 && hours < 24;
}

// Same "unreadable value, not a competing opinion" reasoning as isPlausibleTime, applied to the
// hours_total data model: no one works 24+ hours in a single calendar day, so a value at or above
// that is a misread digit, not a genuine disagreement for reconciliation to weigh. otHours is
// legitimately 0 on a no-overtime day, so zero is only rejected for hoursWorked itself (a day with
// a genuine 0 hoursWorked reading should have come through as a rest day instead, not this field).
/**
 * Checks whether an hours-worked/OT-hours value is plausible for a single calendar day (under 24,
 * and — unless `allowZero` — above 0).
 *
 * @param h - The hours value to check.
 * @param allowZero - `true` for otHours (legitimately 0 on a no-overtime day); `false` for
 * hoursWorked (a genuine 0 should have come through as a rest day instead).
 * @returns Whether `h` is a plausible single-day hours value.
 */
export function isPlausibleHours(h: number, allowZero: boolean): boolean {
    // Same runtime-type trust-boundary issue as isPlausibleTime above — a null/non-number here
    // would otherwise coerce (`null >= 0` -> `0 >= 0` -> true) and silently pass as plausible.
    if (typeof h !== "number" || !Number.isFinite(h)) return false;
    return allowZero ? h >= 0 && h < 24 : h > 0 && h < 24;
}

// Even at temperature 0 with a fixed seed, a single scan of a dense handwritten page isn't
// reliably complete — the model can genuinely miss/skip rows differently between identical
// requests (seed isn't strictly honored by every backend, and long dense generations can drift).
// So a page gets scanned multiple times independently (with varied temperature — see
// server.ts's SCAN_TEMPERATURES), and this unions their coverage: a day missed by one attempt
// but caught by another still makes it in.
//
// Reconciliation is strict, not best-effort: a day only makes it into the result if the
// attempts that mentioned it agree on the exact same reading — no majority-vote or "most
// complete reading wins" fallback. A wrong entry the user has to notice and manually remove on a
// wage claim is worse than a gap they're explicitly warned about and can fill in themselves.
//
// requireFullParticipation controls what "agree" means:
// - true (default): every attempt passed in must mention the day, and all of them must agree.
//   Used within a single band's own temperature-varied attempts, which all look at the exact
//   same image — if even one attempt hallucinates a day the others never mention at all, that's
//   a real disagreement about the same source material, and the day is dropped.
// - false: a day is fine to accept from a SUBSET of attempts (e.g. only one band mentioning it),
//   as long as none of the attempts that DID mention it conflict with each other. Used when
//   merging multiple bands' already-reconciled results — bands see genuinely different (only
//   partially overlapping) crops by design, so one band having no opinion on a day the other
//   band's row sits entirely outside its crop for isn't disagreement, it's expected non-coverage.
/**
 * Reconciles multiple independent scan attempts of the same page (or band) into one agreed-upon
 * entry per day — strict unanimity by default, with a majority fallback for clock times, and an
 * explicit "dropped, not guessed" warning for anything that couldn't be resolved either way.
 *
 * @param attempts - One `ParsedEntry[]` per independent scan attempt of the same source material.
 * @param source - Page/band identifier, used to tag any warnings produced.
 * @param requireFullParticipation - `true` (default) requires every attempt to mention a day and
 * all of them to agree — for reconciling attempts that all saw the exact same image. `false`
 * allows agreement from a subset of attempts — for merging already-reconciled results across bands
 * that only partially overlap.
 * @param year - Used only to build the `date` field on warnings (for downstream deduping); never
 * needed for the reconciliation logic itself.
 * @param orderMatters - `true` (default) treats `[2200, 600]` and `[600, 2200]` as different (real)
 * readings, since a table row's left-to-right order is meaningful (an overnight shift must not be
 * reordered). Pass `false` only for punch-log pages, where each punch is independently timestamped
 * and reading order carries no real signal.
 * @returns The reconciled entries (one per agreed-upon day) and any warnings for days that
 * couldn't be resolved.
 */
export function reconcileAttempts(
    attempts: ParsedEntry[][],
    source: string,
    requireFullParticipation = true,
    // Only used to build the `date` field on warnings (so the UI/server can dedupe against a
    // later generic "no data for this day" warning about the same date) — reconciliation itself
    // never needs the year, since day/month alone is enough to group attempts.
    year?: number,
    // A table row's left-to-right value order is semantically meaningful (an overnight shift like
    // [2200, 600] must NOT be reordered — reversing it would silently claim a 6am-10pm shift
    // instead of the real 10pm-6am one), so by default two attempts reporting the same values in
    // different order genuinely disagree. A punch-log page (lib/ocr.ts's PageDataModel
    // "punch_log" — a phone app's chronological list of individual timestamped events, not a
    // table) has no such row order to preserve: each punch is independently timestamped by the
    // app itself, so the model reconstructing which came first from page-reading order is prone
    // to getting it backwards, and "same two values, different order" there is the SAME reading,
    // not a conflicting one. Pass false only for pages classified as punch-log.
    orderMatters = true
): { entries: ParsedEntry[]; warnings: FillWarning[] } {
    const warnings: FillWarning[] = [];
    const dayKeys = new Set<string>();
    for (const attempt of attempts) {
        for (const e of attempt) {
            if (e.day !== null && e.month !== null) dayKeys.add(`${e.month}-${e.day}`);
        }
    }

    const entries: ParsedEntry[] = [];

    for (const key of dayKeys) {
        const [month, day] = key.split("-").map(Number);

        const timesVotes: number[][] = [];
        // Parallel to timesVotes (same index) — carried through to the final entry so the review
        // UI can highlight roughly where this date's reading came from on the source page. Not
        // itself part of agreement/voting (two attempts can agree on the times while estimating
        // slightly different boxes) — just picked from whichever attempt's reading won.
        const timesBboxVotes: (ParsedEntry["bbox"])[] = [];
        // hoursWorked is always paired with whatever otHours the same attempt reported (or null),
        // kept together so "8h+2 OT" and "8h+0 OT" from different attempts are correctly treated
        // as disagreeing readings rather than silently averaged/merged.
        const hoursVotes: { hoursWorked: number; otHours: number | null; bbox: ParsedEntry["bbox"] }[] = [];
        let restVotes = 0;
        // Notes from attempts that voted rest_day — carries e.g. "MC"/"AL"/"-" (the literal
        // leave-type mark buildPrompt asks the model to transcribe) through to the final merged
        // entry, which the allAgreeOnRest branch below used to discard entirely.
        const restNotes: (string | null)[] = [];
        // Parallel to restVotes — same best-effort bbox carry-through as timesBboxVotes above.
        const restBboxVotes: (ParsedEntry["bbox"])[] = [];
        // Parallel to timesVotes (pushed together below, same index) — whether that specific
        // attempt's reading of this day said no break was taken. Requiring EVERY attempt that
        // agreed on the times to also agree noBreak is true (see the unanimous branch below) means
        // one attempt missing/not noticing the "no lunch" text just falls back to false (the safe
        // default), rather than a single attempt's noBreak claim overriding the others.
        const noBreakVotes: boolean[] = [];
        // Parallel to timesVotes (same index) — this day's printed break-duration figure, if any
        // attempt reported one (see ParsedEntry.breakHours' own comment). Only trusted in the
        // unanimous branch below when every attempt that agreed on times ALSO reported the exact
        // same figure — one attempt missing/misreading it just falls back to null (the caseworker's
        // declared standard break applies downstream), same reasoning as noBreakVotes above.
        const breakHoursVotes: (number | null)[] = [];
        // Parallel to timesVotes (same index) — a SEPARATELY stated overtime figure riding along
        // with a clock-time reading (e.g. a timesheet that prints a start/end pair AND its own
        // "OT: 2h" column) — previously read by nothing in this branch at all, silently discarded
        // even when every attempt agreed on it. Same unanimity bar as breakHoursVotes below: one
        // attempt missing it (null) or reporting a different figure than the others falls back to
        // null rather than a single attempt's figure winning by default.
        const otHoursVotes: (number | null)[] = [];
        let attemptsThatMentionedDay = 0;
        let implausibleCount = 0;
        const implausibleValues: number[] = [];
        // An attempt that produced a row for this date but with NO determinable signal at all
        // (times=null, hoursWorked=null, rest_day=false — a genuine non-answer, not a value this
        // function can vote on) — same "didn't produce a usable reading" treatment as an implausible
        // value, not counted as participation. Previously this silently counted toward
        // attemptsThatMentionedDay via a catch-all branch below, which could make 2 attempts that
        // fully agreed on real times fail BOTH the unanimous AND majority paths (both require every
        // counted participant to have actually voted times) purely because a third attempt
        // contributed nothing — and the final warning-reasons check didn't cover this exact
        // combination either, so the whole day vanished with zero trace, not even a warning.
        let noSignalCount = 0;
        // Independent of every vote above — an attempt can disagree on times/hours/rest for this
        // day and still have correctly read the same printed year (or vice versa), so this isn't
        // gated behind the unanimous/majority/implausible branches below at all; it just tracks
        // every non-null year any attempt reported for this specific day, resolved by simple
        // majority (ties keep the first value seen) once the loop finishes. null (the common case —
        // nothing prints a year here) if no attempt reported one.
        const yearVotes: number[] = [];

        for (const attempt of attempts) {
            // A punch-log-style page (a phone app's chronological list of individual clock
            // in/out events, rather than a day-per-row table) can legitimately produce MULTIPLE
            // objects for the same calendar date within one attempt — one per punch. The prompt
            // asks the model to merge these itself, but this is a safety net for when it doesn't:
            // combine every matching object's times into one array, sorted chronologically
            // (ascending) since separate punch entries carry no other ordering signal, unlike a
            // single table row's left-to-right reading order (which IS preserved as-is, matters
            // for legitimate overnight-spanning shifts, and is never reordered here).
            const matches = attempt.filter(e => e.day === day && e.month === month);
            if (matches.length === 0) continue;
            const rawRowForDay: ParsedEntry =
                matches.length === 1
                    ? matches[0]
                    : {
                          day,
                          month,
                          year: matches.find(m => m.year !== null)?.year ?? null,
                          times: matches.some(m => m.times && m.times.length > 0)
                              ? matches.flatMap(m => m.times ?? []).sort((a, b) => a - b)
                              : null,
                          hoursWorked: matches.find(m => m.hoursWorked !== null)?.hoursWorked ?? null,
                          otHours: matches.find(m => m.otHours !== null)?.otHours ?? null,
                          noBreak: matches.every(m => m.noBreak === true),
                          breakHours: matches.find(m => m.breakHours !== null)?.breakHours ?? null,
                          guessed: matches.some(m => m.guessed === true),
                          rest_day: matches.every(m => m.rest_day === true),
                          notes: matches.map(m => m.notes).filter(Boolean).join("; ") || null,
                          bbox: matches.find(m => m.bbox)?.bbox ?? null,
                      };
            const rowForDay: ParsedEntry = { ...rawRowForDay, times: normalizeMidnightEnd(rawRowForDay.times) };
            if (rowForDay.year !== null) yearVotes.push(rowForDay.year);

            if (rowForDay.times && rowForDay.times.length > 0) {
                const bad = rowForDay.times.filter(t => !isPlausibleTime(t));
                if (bad.length > 0) {
                    // An impossible clock time (e.g. 1074 = "10:74") isn't a competing opinion
                    // about the digits, it's an unreadable value — exclude this attempt from
                    // voting on this day entirely rather than letting it "disagree" with a
                    // genuinely correct reading from another attempt.
                    implausibleCount++;
                    implausibleValues.push(...bad);
                    continue;
                }
                attemptsThatMentionedDay++;
                timesVotes.push(rowForDay.times);
                timesBboxVotes.push(rowForDay.bbox);
                noBreakVotes.push(rowForDay.noBreak === true);
                breakHoursVotes.push(rowForDay.breakHours);
                otHoursVotes.push(rowForDay.otHours);
            } else if (rowForDay.rest_day === true) {
                attemptsThatMentionedDay++;
                restVotes++;
                restNotes.push(rowForDay.notes);
                restBboxVotes.push(rowForDay.bbox);
            } else if (rowForDay.hoursWorked !== null && rowForDay.hoursWorked !== undefined) {
                // hours_total data model (lib/ocr.ts's PageDataModel) — same "unreadable value,
                // not a real reading" exclusion as an implausible clock time above.
                const otOk = rowForDay.otHours === null || rowForDay.otHours === undefined || isPlausibleHours(rowForDay.otHours, true);
                if (!isPlausibleHours(rowForDay.hoursWorked, false) || !otOk) {
                    implausibleCount++;
                    implausibleValues.push(rowForDay.hoursWorked, ...(rowForDay.otHours ? [rowForDay.otHours] : []));
                    continue;
                }
                attemptsThatMentionedDay++;
                hoursVotes.push({ hoursWorked: rowForDay.hoursWorked, otHours: rowForDay.otHours ?? null, bbox: rowForDay.bbox });
            } else {
                noSignalCount++;
            }
        }

        const distinctTimeSignatures = new Set(
            timesVotes.map(t => (orderMatters ? t : [...t].sort((a, b) => a - b)).join(","))
        );
        const distinctHoursSignatures = new Set(hoursVotes.map(v => `${v.hoursWorked}|${v.otHours ?? ""}`));

        // Resolved once per day-key, attached to this date's entry below regardless of which
        // times/hours/rest branch ends up populating it — a plain majority vote (ties keep
        // whichever value was seen first), not gated behind the unanimous/implausible machinery
        // above, since year agreement is an entirely separate question from what the day's work
        // record itself says.
        let resolvedYear: number | null = null;
        if (yearVotes.length > 0) {
            const counts = new Map<number, number>();
            for (const y of yearVotes) counts.set(y, (counts.get(y) ?? 0) + 1);
            let bestCount = 0;
            for (const [y, c] of counts) {
                if (c > bestCount) {
                    bestCount = c;
                    resolvedYear = y;
                }
            }
        }

        // 2-of-3 style majority fallback for `times` specifically, used only when strict unanimity
        // (below) fails. A single dissenting attempt among an otherwise-agreeing group is common
        // with ambiguous handwriting (e.g. a 6 vs 9, or a 7pm vs 8pm clock-out) — dropping the whole
        // day in that case throws away 2 independent, agreeing reads over one outlier. Requires a
        // STRICT majority (more than half of the times votes), not just a plurality, so a 3-way
        // split (1-1-1) still can't "win" by having merely the largest of three equal groups — and
        // still requires every attempt that mentioned the day to have voted on times specifically
        // (no mixing with rest/hours votes), same as the unanimous case. Always ships flagged
        // (guessed: true) rather than as a clean confirmed read — see buildReviewRows/warnings below.
        let majorityTimes: { times: number[]; agreeCount: number; totalCount: number; noBreak: boolean; bbox: ParsedEntry["bbox"] } | null = null;
        if (timesVotes.length > 0 && timesVotes.length === attemptsThatMentionedDay && distinctTimeSignatures.size > 1) {
            const groups = new Map<string, { times: number[]; count: number; noBreakVotesInGroup: boolean[]; bbox: ParsedEntry["bbox"] }>();
            timesVotes.forEach((t, idx) => {
                const sig = (orderMatters ? t : [...t].sort((a, b) => a - b)).join(",");
                const group = groups.get(sig) ?? { times: t, count: 0, noBreakVotesInGroup: [], bbox: null };
                group.count++;
                group.noBreakVotesInGroup.push(noBreakVotes[idx]);
                if (!group.bbox) group.bbox = timesBboxVotes[idx];
                groups.set(sig, group);
            });
            let best: { times: number[]; count: number; noBreakVotesInGroup: boolean[]; bbox: ParsedEntry["bbox"] } | null = null;
            for (const g of groups.values()) {
                if (!best || g.count > best.count) best = g;
            }
            if (best && best.count > timesVotes.length / 2) {
                majorityTimes = {
                    times: best.times,
                    agreeCount: best.count,
                    totalCount: timesVotes.length,
                    noBreak: best.noBreakVotesInGroup.every(v => v === true),
                    bbox: best.bbox,
                };
            }
        }
        // "every attempt that mentioned this day" must ALL agree on the SAME data model (times-only,
        // rest-only, or hours-only) for any of these to count as agreement — otherwise a mix of
        // "2 said times, 1 said rest day" could slip through just because the 2 times-votes matched
        // each other, ignoring that a third attempt disagreed about the day's nature entirely.
        const allAgreeOnTimes = timesVotes.length > 0 && timesVotes.length === attemptsThatMentionedDay && distinctTimeSignatures.size === 1;
        const allAgreeOnRest = restVotes > 0 && restVotes === attemptsThatMentionedDay;
        const allAgreeOnHours = hoursVotes.length > 0 && hoursVotes.length === attemptsThatMentionedDay && distinctHoursSignatures.size === 1;
        // Attempts that produced an impossible value for this day are excluded from the
        // participation total too — they didn't produce a usable reading, so they shouldn't
        // count against "did everyone weigh in". Still requires at least 2 valid attempts to
        // agree (not just 1) so a day isn't accepted off a single surviving attempt when the
        // other two were both unreadable — that's too little redundancy to trust unguessed.
        const effectiveTotal = attempts.length - implausibleCount - noSignalCount;
        const fullyParticipated = !requireFullParticipation || attemptsThatMentionedDay === effectiveTotal;
        const sufficientRedundancy = !requireFullParticipation || attemptsThatMentionedDay >= 2;
        const unanimous = fullyParticipated && sufficientRedundancy && (allAgreeOnTimes || allAgreeOnRest || allAgreeOnHours);

        if (unanimous && allAgreeOnTimes) {
            // When order doesn't matter, timesVotes[0] itself might happen to be in the "wrong"
            // (page-reading) order even though it agrees with the others post-sort — output the
            // canonical ascending order rather than whichever attempt happened to be first.
            const outputTimes = orderMatters ? timesVotes[0] : [...timesVotes[0]].sort((a, b) => a - b);
            // Only true if EVERY attempt that agreed on the times also independently noticed the
            // "no break" text — one attempt not mentioning it falls back to false (the caseworker's
            // declared standard break applies downstream) rather than a single attempt's claim
            // zeroing out the break for everyone.
            const outputNoBreak = noBreakVotes.length > 0 && noBreakVotes.every(v => v === true);
            // Same unanimity bar as noBreak above, adapted for a number instead of a boolean: every
            // attempt that agreed on times must have reported the exact SAME breakHours figure, not
            // just "some non-null value", for it to be trusted — one attempt missing it (null) or
            // reading a different number than the others falls back to null (standard break applies
            // downstream) rather than a single attempt's figure winning by default.
            const outputBreakHours = breakHoursVotes.length > 0 && breakHoursVotes.every(v => v !== null && v === breakHoursVotes[0]) ? breakHoursVotes[0] : null;
            // Same unanimity bar as outputBreakHours above — a separately-stated OT figure is only
            // trusted when every attempt that agreed on the clock times ALSO reported the exact same
            // otHours value, and that value is itself a plausible hours figure (same isPlausibleHours
            // check the hours-only branch already applies to its own otHours).
            const outputOtHours = otHoursVotes.length > 0 && otHoursVotes.every(v => v !== null && v === otHoursVotes[0]) && isPlausibleHours(otHoursVotes[0]!, true) ? otHoursVotes[0] : null;
            entries.push({ day, month, year: resolvedYear, times: outputTimes, hoursWorked: null, otHours: outputOtHours, noBreak: outputNoBreak, breakHours: outputBreakHours, guessed: false, rest_day: false, notes: null, bbox: timesBboxVotes.find(Boolean) ?? null });
        } else if (unanimous && allAgreeOnRest) {
            // Attempts don't have to agree on the exact wording (one might transcribe "MC", another
            // "M/C") to still unanimously agree it's a leave-type rest day — take whichever non-null
            // note the first attempt that had one wrote, rather than requiring textual unanimity.
            entries.push({ day, month, year: resolvedYear, times: null, hoursWorked: null, otHours: null, noBreak: null, breakHours: null, guessed: false, rest_day: true, notes: restNotes.find(Boolean) ?? null, bbox: restBboxVotes.find(Boolean) ?? null });
        } else if (unanimous && allAgreeOnHours) {
            entries.push({ day, month, year: resolvedYear, times: null, hoursWorked: hoursVotes[0].hoursWorked, otHours: hoursVotes[0].otHours, noBreak: null, breakHours: null, guessed: false, rest_day: false, notes: null, bbox: hoursVotes.find(v => v.bbox)?.bbox ?? null });
        } else if (fullyParticipated && sufficientRedundancy && majorityTimes) {
            entries.push({
                day,
                month,
                year: resolvedYear,
                times: majorityTimes.times,
                hoursWorked: null,
                otHours: null,
                noBreak: majorityTimes.noBreak,
                // Not majority-voted the same way times/noBreak are here — this whole branch is
                // already a flagged, not-unanimous guess asking for a manual verify, so breakHours
                // just falls back to null (the caseworker's declared standard break applies) rather
                // than adding another layer of best-effort voting to an already-uncertain day.
                breakHours: null,
                bbox: majorityTimes.bbox,
                guessed: true,
                rest_day: false,
                notes: `majority reading (${majorityTimes.agreeCount}/${majorityTimes.totalCount} attempts agreed on ${majorityTimes.times.join(",")}) — not unanimous, please verify against the source PDF`,
            });
        } else if (attemptsThatMentionedDay > 0 || implausibleCount > 0 || noSignalCount > 0) {
            // Something was reported, but attempts couldn't agree on a reading — previously dropped
            // entirely (a blank gap on the claim). Per explicit product decision: a blank cell is
            // worse than a clearly-flagged guess, so this now defaults to a standard 08:00-17:00 shift
            // instead of being left out. The entry's own `notes` carries the exact reason reconciliation
            // couldn't do better, same as the majority-vote guess branch above, so the caseworker still
            // sees it needs a closer look — it just isn't silently missing anymore.
            const reasons: string[] = [];
            if (requireFullParticipation && attemptsThatMentionedDay < effectiveTotal) {
                reasons.push(`only ${attemptsThatMentionedDay}/${effectiveTotal} valid attempts reported anything for this day`);
            }
            if (requireFullParticipation && !sufficientRedundancy && attemptsThatMentionedDay > 0) {
                reasons.push(`only 1 valid attempt remained after discarding unreadable values, not enough redundancy to trust unguessed`);
            }
            if (distinctTimeSignatures.size > 1) {
                reasons.push(`conflicting time readings (${[...distinctTimeSignatures].join(" vs ")})`);
            }
            if (distinctHoursSignatures.size > 1) {
                reasons.push(`conflicting hours-worked readings (${[...distinctHoursSignatures].join(" vs ")})`);
            }
            if ((timesVotes.length > 0 ? 1 : 0) + (restVotes > 0 ? 1 : 0) + (hoursVotes.length > 0 ? 1 : 0) > 1) {
                reasons.push(`attempts disagreed on the data model itself (some saw clock times, some a rest day, some only total hours)`);
            }
            if (implausibleCount > 0) {
                reasons.push(`${implausibleCount} attempt(s) reported an impossible clock time or hours value (${implausibleValues.join(", ")}) and were excluded from voting`);
            }
            if (noSignalCount > 0) {
                reasons.push(`${noSignalCount} attempt(s) reported this date but with no determinable clock-time, hours, or rest-day value — excluded from voting`);
            }
            if (reasons.length === 0) continue; // e.g. lenient mode, single non-conflicting mention already accepted above
            entries.push({
                day,
                month,
                year: resolvedYear,
                times: [800, 1700],
                hoursWorked: null,
                otHours: null,
                noBreak: null,
                breakHours: null,
                bbox: null,
                guessed: true,
                rest_day: false,
                notes: `could not reconcile this date across scan attempts (${reasons.join("; ")}) — defaulted to 08:00–17:00, please verify against the source PDF directly`,
            });
        }
        // else: no attempt produced usable data for this day — left out entirely, surfaces later
        // via server.ts's coverage check.
    }

    return { entries, warnings };
}

// A worker-roster page (lib/ocr/pageScan.ts's PageDataModel "worker_roster") is the inverse shape
// of a normal timesheet page: ONE shared date, MANY named workers as rows. reconcileAttempts above
// is keyed by day/month across a single worker's own rows — that key doesn't apply here, since
// every row on a roster page shares the same date and differs by WHICH WORKER it belongs to. This
// is a separate, smaller reconciliation: per attempt, find the target worker's row (lib/workerMatch.ts),
// then reconcile just that row's own fields across the attempts that found it confidently.
export type RosterRow = {
    workerName: string | null;
    workerIc: string | null;
    actualTimeIn: number | null; // bare HHMM, same convention as ParsedEntry.times
    actualTimeOut: number | null;
    mealBreakHours: number | null;
    struckThrough: boolean; // a row crossed out on the source document — excluded from matching entirely
    notes: string | null;
};

export type RosterPageAttempt = {
    day: number | null;
    month: number | null;
    workers: RosterRow[];
};

export type RosterReconciledEntry = {
    day: number;
    month: number;
    actualTimeIn: number | null;
    actualTimeOut: number | null;
    mealBreakHours: number | null;
    guessed: boolean;
    matchConfidence: WorkerMatchConfidence;
    matchedRowIndex: number; // index into the returned allRows — which table row was auto-selected
    notes: string | null;
};

/**
 * Reconciles multiple independent scan attempts of the same worker-roster page into one entry for
 * the target worker — first resolving the page's shared date by majority vote, then finding the
 * target worker's row within each attempt (via {@link matchWorker}), then reconciling that row's
 * actual time in/out and meal break across the attempts that found it with high confidence.
 *
 * @param attempts - One parsed roster-page reading per independent scan attempt.
 * @param source - Page identifier, used to tag any warnings produced.
 * @param targetName - The IPA's extracted worker name to match against.
 * @param targetFin - The IPA's extracted (possibly masked) FIN, or `null`.
 * @param year - Used only to build a `date` field on warnings, once the page's day/month are known.
 * @returns The page's resolved shared date (`null` only if no attempt could determine it at all —
 * kept separate from `entry` so a caller can still build a full date for a manually-picked row even
 * when no worker was confidently auto-matched), the reconciled entry for the target worker (`null`
 * if the date couldn't be resolved, or no attempt confidently matched the worker), every
 * non-struck-through row seen across attempts (deduped by worker name, for a manual "pick a
 * different row" fallback), and any warnings produced.
 */
export function reconcileRosterAttempts(
    attempts: RosterPageAttempt[],
    source: string,
    targetName: string | null,
    targetFin: string | null,
    year?: number
): { date: { day: number; month: number } | null; entry: RosterReconciledEntry | null; allRows: RosterRow[]; warnings: FillWarning[] } {
    const warnings: FillWarning[] = [];

    // ---- resolve the page's shared date via majority vote across attempts ----
    const dateVotes = new Map<string, number>();
    for (const a of attempts) {
        if (a.day === null || a.month === null) continue;
        const key = `${a.month}-${a.day}`;
        dateVotes.set(key, (dateVotes.get(key) ?? 0) + 1);
    }
    let bestDateKey: string | null = null;
    let bestDateCount = 0;
    for (const [key, count] of dateVotes) {
        if (count > bestDateCount) {
            bestDateKey = key;
            bestDateCount = count;
        }
    }
    if (bestDateKey === null) {
        warnings.push({
            source,
            reason: "worker-roster page: no scan attempt could determine this page's shared date (no legible date header) — page skipped, please check the source PDF directly",
            category: "system",
        });
        return { date: null, entry: null, allRows: [], warnings };
    }
    const [month, day] = bestDateKey.split("-").map(Number);
    const dateStr = year ? `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` : undefined;

    // ---- per attempt: find that attempt's best candidate row for the target worker ----
    // Every attempt's match is kept (not just "high") so a repetition-based corroboration pass
    // below has something to work with — only a true "none" (score under even the low bar) is
    // noise-filtered out immediately.
    const perAttemptMatches: { row: RosterRow; confidence: WorkerMatchConfidence; nameKey: string }[] = [];
    const seenNames = new Set<string>();
    const allRows: RosterRow[] = [];
    for (const a of attempts) {
        const usableRows = a.workers.filter(w => !w.struckThrough);
        for (const row of usableRows) {
            const key = (row.workerName ?? "").trim().toLowerCase();
            if (key && !seenNames.has(key)) {
                seenNames.add(key);
                allRows.push(row);
            }
        }
        const candidates: RosterCandidate[] = usableRows.map(w => ({ workerName: w.workerName, workerIc: w.workerIc }));
        const match = matchWorker(candidates, targetName, targetFin);
        if (match && match.confidence !== "none") {
            const row = usableRows[match.index];
            perAttemptMatches.push({ row, confidence: match.confidence, nameKey: (row.workerName ?? "").trim().toLowerCase() });
        }
    }
    // allRows is deduped by normalized name (built above) — this finds a matched vote's row by that
    // same key, so the caller (public/index.html) can highlight which table row was auto-selected.
    function indexInAllRows(row: RosterRow): number {
        const key = (row.workerName ?? "").trim().toLowerCase();
        return allRows.findIndex(r => (r.workerName ?? "").trim().toLowerCase() === key);
    }

    // A single attempt scoring "high" alone is trusted immediately, same as before. If none did,
    // fall back to corroboration: a "low"-scoring row that at least 2 independent attempts landed
    // on anyway is itself strong evidence (the same principle matchWorker's own FIN-corroboration
    // branch already uses — a weak signal backed by a second, independent one is trustworthy even
    // though neither alone would be) — this is what actually recovers the "same name misread the
    // same way on every attempt" case that a bare threshold change can't distinguish from "one
    // attempt randomly guessed low."
    let votes: { row: RosterRow; confidence: WorkerMatchConfidence }[] = perAttemptMatches.filter(m => m.confidence === "high");
    if (votes.length === 0) {
        const countsByName = new Map<string, number>();
        for (const m of perAttemptMatches) countsByName.set(m.nameKey, (countsByName.get(m.nameKey) ?? 0) + 1);
        const corroborated = perAttemptMatches.filter(m => (countsByName.get(m.nameKey) ?? 0) >= 2);
        if (corroborated.length > 0) votes = corroborated.map(m => ({ row: m.row, confidence: "low" as WorkerMatchConfidence }));
    }

    if (votes.length === 0) {
        warnings.push({
            source,
            reason: "worker-roster page: no scan attempt confidently matched the target worker by name/IC (even with cross-attempt corroboration) — please pick the correct row manually from this page",
            category: "flagged_review",
            date: dateStr,
        });
        return { date: { day, month }, entry: null, allRows, warnings };
    }

    // ---- reconcile the voting attempts' actual time in/out (unanimity, then majority fallback) ----
    const timeSignatures = new Map<string, number>();
    for (const v of votes) {
        timeSignatures.set(`${v.row.actualTimeIn}|${v.row.actualTimeOut}`, (timeSignatures.get(`${v.row.actualTimeIn}|${v.row.actualTimeOut}`) ?? 0) + 1);
    }
    let bestTimeSig: string | null = null;
    let bestTimeCount = 0;
    for (const [sig, count] of timeSignatures) {
        if (count > bestTimeCount) {
            bestTimeSig = sig;
            bestTimeCount = count;
        }
    }
    const unanimous = bestTimeSig !== null && bestTimeCount === votes.length;
    const majority = bestTimeSig !== null && bestTimeCount > votes.length / 2;

    if (!unanimous && !majority) {
        // Previously left actualTimeIn/Out null here (a blank gap on the claim) — per explicit
        // product decision, defaults to a standard 08:00-17:00 shift instead, same as the
        // non-roster reconcileAttempts fallback above. The entry's own `notes` still flags it for
        // a closer look; no separate warning needed since the row itself is no longer blank.
        return {
            date: { day, month },
            entry: {
                day,
                month,
                actualTimeIn: 800,
                actualTimeOut: 1700,
                mealBreakHours: null,
                guessed: true,
                matchConfidence: votes[0].confidence,
                matchedRowIndex: indexInAllRows(votes[0].row),
                notes: "target worker identified, but actual time in/out could not be reconciled across scan attempts — defaulted to 08:00–17:00, please verify against the source page",
            },
            allRows,
            warnings,
        };
    }

    const winningVotes = votes.filter(v => `${v.row.actualTimeIn}|${v.row.actualTimeOut}` === bestTimeSig);
    const [timeInStr, timeOutStr] = bestTimeSig!.split("|");
    const actualTimeIn = timeInStr === "null" ? null : Number(timeInStr);
    const actualTimeOut = timeOutStr === "null" ? null : Number(timeOutStr);

    // Meal break: majority among the winning (time-agreeing) votes only — no separate redundancy
    // requirement, since it's a much lower-stakes field than the actual clock times themselves.
    const breakVotes = new Map<string, number>();
    for (const v of winningVotes) {
        breakVotes.set(String(v.row.mealBreakHours), (breakVotes.get(String(v.row.mealBreakHours)) ?? 0) + 1);
    }
    let bestBreakKey: string | null = null;
    let bestBreakCount = 0;
    for (const [key, count] of breakVotes) {
        if (count > bestBreakCount) {
            bestBreakKey = key;
            bestBreakCount = count;
        }
    }
    const mealBreakHours = bestBreakKey && bestBreakKey !== "null" ? Number(bestBreakKey) : null;

    // Same "at least 2 agreeing attempts" trust bar as reconcileAttempts's sufficientRedundancy —
    // a single confident-match attempt (however unanimous with itself) still needs a human glance.
    const guessed = !unanimous || winningVotes.length < 2;
    const notesParts: string[] = [];
    if (!unanimous) notesParts.push(`majority reading (${bestTimeCount}/${votes.length} confident attempts agreed)`);
    if (winningVotes.length < 2) notesParts.push("only one scan attempt confidently matched this worker — please verify");
    for (const v of winningVotes) if (v.row.notes && !notesParts.includes(v.row.notes)) notesParts.push(v.row.notes);

    return {
        date: { day, month },
        entry: {
            day,
            month,
            actualTimeIn,
            actualTimeOut,
            mealBreakHours,
            guessed,
            matchConfidence: winningVotes[0].confidence,
            matchedRowIndex: indexInAllRows(winningVotes[0].row),
            notes: notesParts.length > 0 ? notesParts.join("; ") : null,
        },
        allRows,
        warnings,
    };
}

// A duty-roster GRID page (the shape the agent loop calls "many_workers_many_dates", e.g. a weekly
// schedule for a whole team) is the combination of both shapes above: many named workers as rows
// (like reconcileRosterAttempts), each with their OWN multi-date record (like reconcileAttempts).
// Rather than inventing a third voting algorithm, this reconciler only adds the genuinely new
// piece — finding which row belongs to the target worker, reusing matchWorker exactly like the
// roster reconciler — then hands that worker's per-attempt date-cells straight to the existing
// reconcileAttempts for the actual day-level unanimity/majority voting. No new plausibility checks
// or vote-counting logic is written here at all.
export type GridRow = {
    workerName: string | null;
    workerIc: string | null;
    cells: {
        day: number;
        month: number;
        // See ParsedEntry.year's own comment — a grid page's columns are exactly the case that
        // motivated adding this field (a column header printing a full date including year).
        year: number | null;
        times: number[] | null;
        hoursWorked: number | null;
        otHours: number | null;
        // See ParsedEntry.breakHours' own comment.
        breakHours: number | null;
        rest_day: boolean | null;
        notes: string | null;
        bbox: { x: number; y: number; w: number; h: number } | null;
    }[];
};

export type GridPageAttempt = {
    workers: GridRow[];
};

/**
 * Reconciles multiple independent scan attempts of the same duty-roster grid page (many workers ×
 * many dates) into one worker's `ParsedEntry[]` — finding the target worker's row within each
 * attempt (via {@link matchWorker}), then reconciling that row's date-cells across attempts using
 * the same day-level voting {@link reconcileAttempts} already applies to a normal single-worker page.
 *
 * @param attempts - One parsed grid-page reading per independent scan attempt.
 * @param source - Page identifier, used to tag any warnings produced.
 * @param targetName - The IPA's extracted worker name to match against.
 * @param targetFin - The IPA's extracted (possibly masked) FIN, or `null`.
 * @param year - Forwarded to `reconcileAttempts` for its warnings' `date` field.
 * @returns The target worker's reconciled per-date entries, any warnings, the overall match
 * confidence, and every worker name seen across attempts (for a manual "pick a different row"
 * fallback, same purpose as `reconcileRosterAttempts`'s `allRows`).
 */
export function reconcileGridAttempts(
    attempts: GridPageAttempt[],
    source: string,
    targetName: string | null,
    targetFin: string | null,
    year?: number
): { entries: ParsedEntry[]; warnings: FillWarning[]; matchConfidence: WorkerMatchConfidence; allWorkerNames: string[]; matchedRowIndex: number | null } {
    const allWorkerNames: string[] = [];
    const seenNames = new Set<string>();
    for (const a of attempts) {
        for (const w of a.workers) {
            const key = (w.workerName ?? "").trim().toLowerCase();
            if (key && !seenNames.has(key)) {
                seenNames.add(key);
                allWorkerNames.push(w.workerName!);
            }
        }
    }

    // ---- per attempt: find that attempt's best candidate row for the target worker ----
    // Same corroboration approach as reconcileRosterAttempts above: a single "high" match alone
    // is trusted immediately; failing that, a "low" match that at least 2 independent attempts
    // landed on the same name for is accepted too — a grid page's miss costs a whole week of
    // dates at once (every date column on the page), so recovering this case matters more here
    // than on a single-date roster page.
    const perAttemptMatches: { row: GridRow; confidence: WorkerMatchConfidence; nameKey: string }[] = [];
    for (const a of attempts) {
        const candidates: RosterCandidate[] = a.workers.map(w => ({ workerName: w.workerName, workerIc: w.workerIc }));
        const match = matchWorker(candidates, targetName, targetFin);
        if (match && match.confidence !== "none") {
            const row = a.workers[match.index];
            perAttemptMatches.push({ row, confidence: match.confidence, nameKey: (row.workerName ?? "").trim().toLowerCase() });
        }
    }

    let matchedRows: { row: GridRow; confidence: WorkerMatchConfidence }[] = perAttemptMatches.filter(m => m.confidence === "high");
    if (matchedRows.length === 0) {
        const countsByName = new Map<string, number>();
        for (const m of perAttemptMatches) countsByName.set(m.nameKey, (countsByName.get(m.nameKey) ?? 0) + 1);
        const corroborated = perAttemptMatches.filter(m => (countsByName.get(m.nameKey) ?? 0) >= 2);
        if (corroborated.length > 0) matchedRows = corroborated.map(m => ({ row: m.row, confidence: "low" as WorkerMatchConfidence }));
    }

    if (matchedRows.length === 0) {
        return {
            entries: [],
            warnings: [
                {
                    source,
                    reason: "duty-roster grid page: no scan attempt confidently matched the target worker by name/IC (even with cross-attempt corroboration) — please check this page manually",
                    category: "flagged_review",
                },
            ],
            matchConfidence: "none",
            allWorkerNames,
            matchedRowIndex: null,
        };
    }

    // ---- flatten each matched row's date-cells into the same ParsedEntry[] shape a normal
    // single-worker page produces, then reuse reconcileAttempts wholesale for day-level voting ----
    const perAttemptEntries: ParsedEntry[][] = matchedRows.map(({ row }) =>
        row.cells.map(c => ({
            day: c.day,
            month: c.month,
            year: c.year,
            times: c.times,
            hoursWorked: c.hoursWorked,
            otHours: c.otHours,
            noBreak: null,
            breakHours: c.breakHours,
            guessed: null,
            rest_day: c.rest_day,
            notes: c.notes,
            bbox: c.bbox,
        }))
    );

    const { entries, warnings } = reconcileAttempts(perAttemptEntries, source, true, year, true);

    // allWorkerNames is deduped by normalized name (built above) — find the matched worker's row
    // by that same key, so the caller (public/index.html) can highlight it, same pattern as
    // reconcileRosterAttempts's indexInAllRows.
    const matchedNameKey = (matchedRows[0].row.workerName ?? "").trim().toLowerCase();
    const matchedRowIndex = allWorkerNames.findIndex(n => (n ?? "").trim().toLowerCase() === matchedNameKey);

    return { entries, warnings, matchConfidence: matchedRows[0].confidence, allWorkerNames, matchedRowIndex: matchedRowIndex === -1 ? null : matchedRowIndex };
}
