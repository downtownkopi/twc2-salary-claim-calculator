import { describe, expect, it } from "vitest";
import { coerceTableAnchor, bboxFromAnchor } from "../../lib/ocr/agentLoop";

describe("coerceTableAnchor", () => {
    const valid = {
        points: [
            { day: 1, y: 0.1 },
            { day: 16, y: 0.5 },
            { day: 31, y: 0.9 },
        ],
        left: 0.2,
        right: 0.8,
    };

    it("accepts a well-formed anchor and sorts points by day", () => {
        const shuffled = { ...valid, points: [valid.points[2], valid.points[0], valid.points[1]] };
        expect(coerceTableAnchor(shuffled)).toEqual(valid);
    });

    it("rejects fewer than 2 distinct days", () => {
        expect(coerceTableAnchor({ ...valid, points: [{ day: 5, y: 0.5 }] })).toBeNull();
        expect(coerceTableAnchor({ ...valid, points: [{ day: 5, y: 0.5 }, { day: 5, y: 0.6 }] })).toBeNull();
    });

    it("drops individual malformed points but keeps the valid ones", () => {
        const withJunk = { ...valid, points: [...valid.points, { day: 99, y: 0.5 }, { day: 5 }] };
        expect(coerceTableAnchor(withJunk)).toEqual(valid);
    });

    it("rejects an out-of-range left/right", () => {
        expect(coerceTableAnchor({ ...valid, left: -0.1 })).toBeNull();
        expect(coerceTableAnchor({ ...valid, right: 0.2, left: 0.3 })).toBeNull();
    });

    it("rejects null/non-object input", () => {
        expect(coerceTableAnchor(null)).toBeNull();
        expect(coerceTableAnchor("nope")).toBeNull();
    });

    it("rejects when points isn't an array", () => {
        expect(coerceTableAnchor({ ...valid, points: "nope" })).toBeNull();
    });
});

describe("bboxFromAnchor", () => {
    const anchor = coerceTableAnchor({
        points: [
            { day: 1, y: 0.1 },
            { day: 16, y: 0.5 },
            { day: 31, y: 0.9 },
        ],
        left: 0.2,
        right: 0.8,
    })!;

    it("interpolates the calibration rows back to their own y", () => {
        expect(bboxFromAnchor(anchor, 1).y + bboxFromAnchor(anchor, 1).h / 2).toBeCloseTo(0.1, 5);
        expect(bboxFromAnchor(anchor, 16).y + bboxFromAnchor(anchor, 16).h / 2).toBeCloseTo(0.5, 5);
        expect(bboxFromAnchor(anchor, 31).y + bboxFromAnchor(anchor, 31).h / 2).toBeCloseTo(0.9, 5);
    });

    it("stays within the bracketing segment instead of drifting off a single global line", () => {
        // A day between two middle calibration points (16 and 31) interpolates off THAT segment,
        // not off day 1's — this is the fix for the reported "day 27 lands on day 29" drift when
        // only 2 (first/last) points were used.
        const box = bboxFromAnchor(anchor, 23);
        const expectedY = 0.5 + ((23 - 16) / (31 - 16)) * (0.9 - 0.5);
        expect(box.y + box.h / 2).toBeCloseTo(expectedY, 5);
    });

    it("uses the anchor's left/right as the box's x/w", () => {
        const box = bboxFromAnchor(anchor, 10);
        expect(box.x).toBeCloseTo(0.2, 5);
        expect(box.w).toBeCloseTo(0.6, 5);
    });

    it("never reports a height above the shared MAX_BBOX_HEIGHT_FRACTION cap, even for widely-spaced rows", () => {
        const wideAnchor = coerceTableAnchor({ points: [{ day: 1, y: 0 }, { day: 3, y: 1 }], left: 0, right: 1 })!;
        const box = bboxFromAnchor(wideAnchor, 2);
        expect(box.h).toBeLessThanOrEqual(0.12);
    });

    it("extrapolates off the nearest edge segment for a day outside every calibration point", () => {
        const box = bboxFromAnchor(anchor, 29);
        // Should use the 16->31 segment, not clamp to day 31's own y.
        const expectedY = 0.5 + ((29 - 16) / (31 - 16)) * (0.9 - 0.5);
        expect(box.y + box.h / 2).toBeCloseTo(expectedY, 5);
    });
});
