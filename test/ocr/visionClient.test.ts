import { describe, expect, it } from "vitest";
import { extractJsonBlock, combineHints } from "../../lib/ocr/visionClient";

describe("extractJsonBlock", () => {
    it("strips a ```json fenced block", () => {
        const text = "```json\n[{\"day\":1}]\n```";
        expect(extractJsonBlock(text)).toBe('[{"day":1}]');
    });

    it("strips a fenced block with no language tag", () => {
        const text = "```\n{\"a\":1}\n```";
        expect(extractJsonBlock(text)).toBe('{"a":1}');
    });

    it("slices from the first [ to the last ] when the reply is an unfenced array with surrounding prose", () => {
        const text = 'Sure, here you go: [{"day":1},{"day":2}] hope that helps!';
        expect(extractJsonBlock(text)).toBe('[{"day":1},{"day":2}]');
    });

    it("slices from the first { to the last } when the reply is an unfenced object with surrounding prose", () => {
        const text = '> {"worker": "Ali", "salary": 1200} <- extracted';
        expect(extractJsonBlock(text)).toBe('{"worker": "Ali", "salary": 1200}');
    });

    it("prefers the object when it opens before an array nested inside it", () => {
        const text = '{"fixedMonthlyAllowances": [], "basicSalary": 1200}';
        expect(extractJsonBlock(text)).toBe(text);
    });

    it("prefers the array when the reply's top-level shape is genuinely an array", () => {
        const text = '[{"times": [800, 1700]}, {"times": [900, 1800]}]';
        expect(extractJsonBlock(text)).toBe(text);
    });

    it("returns the text unchanged when no bracket can be found at all", () => {
        const text = "I could not read this page.";
        expect(extractJsonBlock(text)).toBe(text);
    });
});

describe("combineHints", () => {
    it("combines both when global and per-file hints are both set", () => {
        const result = combineHints("rest day is Sunday", "column 2 is a scheduled end, not the real clock-out");
        expect(result).toContain("GENERAL note for this whole claim");
        expect(result).toContain("rest day is Sunday");
        expect(result).toContain("FILE-SPECIFIC note for THIS exact document only");
        expect(result).toContain("column 2 is a scheduled end, not the real clock-out");
    });

    it("returns only the global hint when no per-file hint is set", () => {
        const result = combineHints("rest day is Sunday", undefined);
        expect(result).toContain("GENERAL note for this whole claim");
        expect(result).toContain("rest day is Sunday");
        expect(result).not.toContain("FILE-SPECIFIC");
    });

    it("returns only the per-file hint when no global hint is set", () => {
        const result = combineHints(undefined, "handwritten in Bengali");
        expect(result).not.toContain("GENERAL");
        expect(result).toContain("FILE-SPECIFIC note for THIS exact document only");
        expect(result).toContain("handwritten in Bengali");
    });

    it("returns undefined when neither hint is set", () => {
        expect(combineHints(undefined, undefined)).toBeUndefined();
    });

    it("appends the blank-row safeguard whenever either hint is given, to stop a vivid example from being over-generalized to genuinely blank rows", () => {
        expect(combineHints("rest day is Sunday", undefined)).toContain("genuinely blank");
        expect(combineHints(undefined, "handwritten in Bengali")).toContain("genuinely blank");
    });

    it("treats a blank/whitespace-only hint the same as unset", () => {
        expect(combineHints("   ", "")).toBeUndefined();
        expect(combineHints("real note", "   ")).not.toContain("FILE-SPECIFIC");
    });
});
