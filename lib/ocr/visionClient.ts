import { OpenRouter } from "@openrouter/sdk";
import { traceable } from "langsmith/traceable";
import { logVisionEvent } from "../visionDebugLog";

// The default model every call uses unless a caller explicitly overrides it (see the `model`
// param on sendVisionRequest/scanPageImage/extractPageContext/verifyDatesOnPage). IPA extraction
// (lib/ipa.ts) and bank statement extraction (lib/bankstatement.ts) never override, so they always
// use this; server.ts's timesheet pipeline also uses this directly now (see timesheetModel there).
// xiaomi/mimo-v2.5 (the prior default) was pulled from OpenRouter entirely on 2026-11-25 ("no
// provider serves this model anymore") — every vision call failed, zero entries across every
// document type, with zero cost logged (the call errors before any tokens are billed). v2.5 had
// previously been preferred over xiaomi/mimo-v2.6-flash after v2.6-flash returned empty/wrong rows
// on sample-data/338M/338M_Timecards.pdf (a hard passbook-style sheet with ambiguous Qty/Amount
// columns) — but with v2.5 now gone outright, that comparison is moot. Spot-checked v2.6-flash
// against v2.6-pro on 3 pages of a real payslip upload (~/Downloads/page-0.pdf, pages 1/5/8): both
// models returned identical month/OT-hours/OT-pay, and agreed with each other on a totalPay figure
// that differs from v2.5's own historical read on one page (v2.5 grabbed "Total Payment", the
// pre-deduction gross figure; both v2.6 models picked "Nett Payment" instead — the prompt in
// lib/payslips.ts was ambiguous on which one totalPay should be at the time; it's since been made
// explicit that totalPay means the pre-deduction gross figure, so v2.5's read there was the one
// actually wanted). v2.6-pro cost ~18x more per page ($0.012-0.014 vs $0.00076) for no accuracy
// gain on that sample, so
// v2.6-flash is the new default — re-litigate if it turns out to repeat v2.6-flash's old
// empty-array failure mode on a harder/full-document sample.
export const PRIMARY_VISION_MODEL = "xiaomi/mimo-v2.6-flash";
// Escalation target when every agreeing PRIMARY_VISION_MODEL attempt returns zero rows (see
// lib/jobs/timesheetJob.ts's agentic one_worker_many_dates/one_date_many_workers/
// many_workers_many_dates branches). Briefly xiaomi/mimo-v2.6-pro (same mimo family as the 2026-11-25
// primary swap above, so an escalation was at least a genuinely different model class) — but never
// re-validated against the actual empty-array case this tier exists for, and notably more expensive
// per token ($0.435/$0.87 per M) than qwen3-vl-235b below for no demonstrated accuracy benefit.
// Reverted to qwen/qwen3-vl-235b-a22b-instruct on 2026-11-27 — this is the model that was ORIGINALLY
// validated here against PRIMARY_VISION_MODEL's (then xiaomi/mimo-v2.5's) empty-array bail-out on
// sample-data/137X/137X_Timesheets.pdf p1 (61 dense handwritten clock-time rows across 4
// side-by-side monthly sub-tables): v2.5 $0.0063/0 rows vs qwen3-vl-235b $0.0163/62 rows, matching a
// manual read of the page. Also cheaper overall than mimo-v2.6-pro ($0.21/$1.90 per M vs
// $0.435/$0.87) for this task — OCR calls are image-token-dominated on the input side, where
// qwen3-vl-235b is the cheaper of the two.
export const FALLBACK_VISION_MODEL = "qwen/qwen3-vl-235b-a22b-instruct";

// Used only by translateTierCondition (lib/tierCondition.ts) — a tiny, non-vision, low-stakes
// text task (turning one sentence like "time beyond 5pm" into an expression), so it deliberately
// does NOT reuse PRIMARY_VISION_MODEL — that's priced/selected for dense handwritten-page OCR,
// massive overkill (and cost) for one short line of text. Not yet validated against this exact
// task the way PRIMARY_VISION_MODEL/FALLBACK_VISION_MODEL were (see their own comments) — swap if
// it turns out to mis-translate often or a cheaper/faster option emerges.
export const CHEAP_TEXT_MODEL = "openai/gpt-4o-mini";

let client: OpenRouter | null = null;

/**
 * Lazily creates (and caches) the shared OpenRouter client.
 *
 * @returns The OpenRouter client.
 * @throws If `OPENROUTER_API_KEY` isn't set.
 */
function getClient(): OpenRouter {
    if (!client) {
        if (!process.env.OPENROUTER_API_KEY) {
            throw new Error("OPENROUTER_API_KEY is not set. Add it to .env.");
        }
        client = new OpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });
    }
    return client;
}

/** Checks whether a caught error represents an HTTP 429 (rate limited) response. */
function isRateLimited(err: any): boolean {
    const code = err?.error?.code ?? err?.statusCode ?? err?.status;
    return code === 429;
}

/** Resolves after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// A malformed/truncated upstream response can make the OpenRouter SDK throw from deep inside its
// own internals (confirmed live: a JSON.parse failure inside the SDK's matchFunc/chatSend),
// detached from the promise this function returns — that promise then never resolves or rejects
// on its own, hanging forever. Previously this raced the send() call against a plain timeout
// promise — but racing doesn't cancel the underlying HTTP request, it just stops THIS call from
// blocking whatever awaited it. The abandoned request kept running on OpenRouter's side (the SDK's
// own unhandled rejection, already logged and swallowed by server.ts's process-level handler,
// still fires later) and — critically — can still complete and get billed there, even though we
// retried with a brand-new request and never read the abandoned one's usage.cost. That silently
// dropped real spend out of every job's reported cost total (confirmed: a scan whose on-screen
// total was $0.0626 actually billed ~$0.25 on OpenRouter — the gap tracks with timeout/retry
// volume). Aborting the request via AbortController instead actually tears down the in-flight
// fetch on timeout, so it can't keep running (and billing) after we've given up on it.
//
// A timeout here is retried (bounded, see MAX_ATTEMPTS below), unlike the original no-retry
// design. Reasoning: a pending request can be in one of two states we can't tell apart while
// waiting — genuinely slow (big image, long prompt, provider under load; would eventually
// succeed) or the SDK bug above (would NEVER resolve, confirmed live via an unhandled-rejection
// that fired minutes after we'd already given up). Since a real, confirmed-possible permanent
// hang exists, removing the timeout entirely isn't safe — but since a slow-but-good response is
// also plausible, treating every timeout as a final failure with zero retry throws away exactly
// the case where trying again would have worked. A fresh attempt (no backoff delay — unlike the
// 429 case, there's no rate limit to wait out) gives that case a real second chance while still
// bounding total wait to MAX_ATTEMPTS x REQUEST_TIMEOUT_MS in the worst case.
class TimeoutError extends Error {}

const REQUEST_TIMEOUT_MS = 90_000;

// Shared by sendVisionRequest and sendVisionRequestWithTools — same rate-limit/timeout retry
// behavior (see the comment above TimeoutError for why timeouts are retried, not just rate
// limits), extracted so the agent loop's tool-calling path doesn't duplicate this logic. Takes an
// already-fully-built chatRequest body and just owns the retry/timeout/signal mechanics around the
// network call.
/**
 * Sends one already-built chat request to OpenRouter, retrying on rate limiting (with backoff)
 * and on a hung/timed-out request (no backoff).
 *
 * @param chatRequest - The fully-built OpenRouter chat request body.
 * @param signal - Optional abort signal; an in-flight request is cancelled if this fires.
 * @returns The raw OpenRouter response.
 */
async function sendChatRequestWithRetry(chatRequest: any, signal?: AbortSignal): Promise<any> {
    const MAX_ATTEMPTS = 3;
    const model: string = chatRequest.model ?? "unknown";
    // OpenRouter load-balances a single model id across several hosting providers by default —
    // confirmed via logs/vision-debug.log that most calls land around a 14s median but a handful
    // spike past 200s, the classic symptom of occasionally landing on a slower backend behind the
    // same model name. "sort: latency" disables that load balancing and always prefers whichever
    // provider has been fastest, trading a little routing diversity for fewer of those outliers.
    // Only set if the caller didn't already specify provider preferences.
    if (!chatRequest.provider) chatRequest.provider = { sort: "latency" };
    // Cheap proxy for request size (dominated by the base64 image) — avoids walking the message
    // array just to measure it on every single attempt.
    const requestBytes = JSON.stringify(chatRequest).length;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        // One AbortController per attempt, wired to BOTH the caller's own cancellation signal
        // (e.g. a job stop) and our own timeout — either reason actually aborts the in-flight
        // fetch now, instead of just abandoning a promise and letting the request run to
        // completion (and get billed) unseen.
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort(signal!.reason);
        if (signal) {
            if (signal.aborted) controller.abort(signal.reason);
            else signal.addEventListener("abort", onExternalAbort);
        }
        const timeoutId = setTimeout(
            () => controller.abort(new TimeoutError(`OpenRouter request timed out after ${REQUEST_TIMEOUT_MS}ms`)),
            REQUEST_TIMEOUT_MS
        );
        const startedAt = Date.now();
        logVisionEvent({ type: "attempt_start", model, attempt, requestBytes });
        try {
            const response = await getClient().chat.send({ chatRequest }, { signal: controller.signal });
            logVisionEvent({
                type: "attempt_success",
                model,
                attempt,
                elapsedMs: Date.now() - startedAt,
                cost: (response as any)?.usage?.cost ?? 0,
                truncated: (response as any)?.choices?.[0]?.finishReason === "length",
            });
            return response;
        } catch (err) {
            const elapsedMs = Date.now() - startedAt;
            if (isRateLimited(err) && attempt < MAX_ATTEMPTS) {
                logVisionEvent({ type: "attempt_rate_limited", model, attempt, elapsedMs, willRetry: true });
                await sleep(1000 * 2 ** (attempt - 1)); // 1s, 2s backoff
                continue;
            }
            // Only our own timeout abort gets retried — an externally-aborted request (job
            // stopped by the caller) falls through to the throw below instead, same as before.
            if (controller.signal.aborted && controller.signal.reason instanceof TimeoutError) {
                const willRetry = attempt < MAX_ATTEMPTS;
                logVisionEvent({ type: "attempt_timeout", model, attempt, elapsedMs, willRetry });
                if (willRetry) continue; // no backoff — a hung/slow request just needs a fresh attempt, not a wait
            } else if (controller.signal.aborted) {
                logVisionEvent({ type: "attempt_aborted_external", model, attempt, elapsedMs });
            } else {
                logVisionEvent({ type: "attempt_error", model, attempt, elapsedMs, message: err instanceof Error ? err.message : String(err) });
            }
            throw err;
        } finally {
            clearTimeout(timeoutId);
            signal?.removeEventListener("abort", onExternalAbort);
        }
    }
    throw new Error("unreachable"); // satisfies TS control-flow analysis
}

// Send a single page image + prompt to Qwen2.5-VL via OpenRouter, return raw model text.
// A dense timesheet page (e.g. 24+ rows) can produce a long JSON response — without an
// explicit maxTokens the provider default can cut it off mid-array, silently dropping the
// tail rows. We set a generous cap and flag it if the model still hit that limit.
//
// temperature/seed are caller-supplied rather than hardcoded: transcription is mostly
// deterministic work, but temperature=0 across every reconciliation attempt (lib/reconcile.ts)
// means a systematic model bias — e.g. lazily repeating a previous row's value on a dense,
// visually-repetitive table instead of re-reading each row — gets reproduced identically on
// every attempt, giving reconciliation's disagreement-detection nothing to catch. Varying
// temperature/seed across attempts (server.ts) gives each pass a real chance to diverge when
// the model's reading is actually uncertain.
// Wrapped in LangSmith's traceable() so every vision-model call in the app — page context reads,
// per-attempt scans, date verification, IPA extraction, bank statement extraction — shows up as a
// traced run (prompt/response/latency/cost) without each call site needing its own tracing code,
// since they all funnel through this one function. No-ops with zero behavior change if
// LANGSMITH_API_KEY/LANGSMITH_TRACING aren't set (see LangSmith SDK docs) — safe to leave wrapped
// even when tracing isn't configured, e.g. in this repo's default local dev setup.
/**
 * Sends one page image + prompt to the vision model via OpenRouter and returns its raw text reply.
 * Retries on rate limiting (with backoff) and on a hung/timed-out request (no backoff).
 *
 * @param base64Image - The page image, base64-encoded (no data URL prefix).
 * @param prompt - The text prompt to send alongside the image.
 * @param temperature - Model sampling temperature.
 * @param seed - Model sampling seed.
 * @param maxTokens - Max output tokens; a response that hits this cap comes back `truncated: true`.
 * @param model - Which model to call; defaults to {@link PRIMARY_VISION_MODEL}.
 * @param signal - Optional abort signal (e.g. a job cancellation); cuts off an in-flight call.
 * @returns The model's raw reply text, whether it was truncated, and this call's cost in USD.
 */
export const sendVisionRequest = traceable(
    async function sendVisionRequest(
        base64Image: string,
        prompt: string,
        temperature: number,
        seed: number,
        maxTokens: number,
        model: string = PRIMARY_VISION_MODEL,
        signal?: AbortSignal
    ): Promise<{ content: string; truncated: boolean; cost: number }> {
        const response = await sendChatRequestWithRetry(
            {
                // Asks OpenRouter to report the actual USD cost of this specific call back in
                // the response (response.usage.cost) rather than us estimating it from
                // published per-token pricing — exact and correct even if a request happens to
                // route to a different-priced provider/quantization tier than expected.
                usage: { include: true },
                // reasoning: effort "none" is kept as a harmless no-op for non-reasoning
                // models (confirmed via a live call on qwen3-vl-32b-instruct — response comes
                // back with reasoning: null, doesn't error) so callers don't need to
                // special-case it per model, including FALLBACK_VISION_MODEL.
                reasoning: { effort: "none" },
                model,
                maxTokens,
                temperature,
                seed,
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: prompt },
                            {
                                type: "image_url",
                                imageUrl: {
                                    url: `data:image/png;base64,${base64Image}`,
                                },
                            },
                        ],
                    },
                ],
            },
            signal
        );

        const choice = (response as any).choices[0];
        return {
            // Some models/providers (seen with xiaomi/mimo-v2.5, not with the earlier
            // qwen/gemini setup) can return message.content as null — e.g. a moderation/
            // content-filter response, or an empty completion — despite this function's return
            // type promising a plain string. Every caller downstream (extractJsonBlock, JSON.parse,
            // .trim() in extractPageContext's fallback path) assumes a real string; coercing null
            // to "" here means those calls fail through their EXISTING "couldn't parse" handling
            // instead of throwing a raw TypeError that skips a page with a confusing crash message.
            content: choice.message.content ?? "",
            truncated: choice.finishReason === "length",
            cost: (response as any).usage?.cost ?? 0,
        };
    },
    {
        name: "sendVisionRequest",
        run_type: "llm",
        // The raw base64 PNG is often 1-3MB of text — logging it in full would bloat every trace
        // and isn't readable in the LangSmith UI anyway. Swap it for its length so a trace still
        // shows "an image was sent" and roughly how large, without the actual payload. Multiple
        // positional args (not a single object) means the traced shape is { args: [...] }, per
        // langsmith's ProcessInputs typing — index 0 is base64Image.
        processInputs: ({ args }) => {
            const [base64Image, prompt, temperature, seed, maxTokens, model] = args;
            return {
                args: [`<image, ${base64Image?.length ?? 0} base64 chars>`, prompt, temperature, seed, maxTokens, model],
            };
        },
    }
);

// Plain text-only sibling to sendVisionRequest — no image_url content block, for tasks that have
// nothing to do with reading a page image (currently just translateTierCondition). Kept separate
// rather than making base64Image optional on sendVisionRequest itself, so every existing
// image-reading call site's shape stays untouched.
/**
 * Sends a plain text-only prompt to a model via OpenRouter (no image). Retries on rate limiting
 * (with backoff) and on a hung/timed-out request (no backoff), same as {@link sendVisionRequest}.
 *
 * @param prompt - The text prompt.
 * @param temperature - Model sampling temperature.
 * @param maxTokens - Max output tokens.
 * @param model - Which model to call.
 * @returns The model's raw reply text and this call's cost in USD.
 */
export const sendTextRequest = traceable(
    async function sendTextRequest(
        prompt: string,
        temperature: number,
        maxTokens: number,
        model: string
    ): Promise<{ content: string; cost: number }> {
        const response = await sendChatRequestWithRetry({
            usage: { include: true },
            reasoning: { effort: "none" },
            model,
            maxTokens,
            temperature,
            seed: 42,
            messages: [{ role: "user", content: prompt }],
        });
        const choice = (response as any).choices[0];
        return {
            content: choice.message.content ?? "",
            cost: (response as any).usage?.cost ?? 0,
        };
    },
    { name: "sendTextRequest", run_type: "llm" }
);

// Multi-turn, tool-calling sibling to sendVisionRequest — used by the agent loop
// (lib/ocr/agentLoop.ts) for page-shape discovery, where the model drives its own exploration
// (crop closer, ask who the target worker is, describe what it found) across several turns before
// settling on an answer, instead of answering a single fixed prompt in one shot. Deliberately a
// separate function rather than an overload on sendVisionRequest: every existing caller
// (extractIpaFields, scanPageImage, extractPageContext, verifyDatesOnPage, bank/medical
// extraction) keeps using the single-shot path completely unchanged.
export type VisionTool = {
    name: string;
    description: string;
    parameters: Record<string, unknown>; // JSON Schema
};

export type VisionToolCall = { id: string; name: string; arguments: unknown }; // arguments already JSON-parsed

export type VisionMessage =
    | { role: "user"; content: Array<{ type: "text"; text: string } | { type: "image_url"; imageUrl: { url: string } }> }
    | { role: "assistant"; content: string | null; toolCalls?: VisionToolCall[] }
    | { role: "tool"; toolCallId: string; content: Array<{ type: "text"; text: string } | { type: "image_url"; imageUrl: { url: string } }> };

/**
 * Sends one turn of a multi-turn, tool-calling conversation to the vision model via OpenRouter.
 * Same retry/timeout behavior as {@link sendVisionRequest} (shared via `sendChatRequestWithRetry`).
 *
 * @param messages - The full conversation so far (the agent loop's own accumulated state).
 * @param tools - The tool catalog available to the model this turn.
 * @param temperature - Model sampling temperature.
 * @param seed - Model sampling seed.
 * @param maxTokens - Max output tokens; a response that hits this cap comes back `truncated: true`.
 * @param model - Which model to call; defaults to {@link PRIMARY_VISION_MODEL}.
 * @param signal - Optional abort signal (e.g. a job cancellation); cuts off an in-flight call.
 * @param toolChoice - `"auto"` (default) lets the model also answer in prose; `"required"` forces
 * a tool call every turn — useful if a particular model tends to narrate instead of calling tools.
 * @returns The model's raw reply text (if any), any tool calls it made, whether it was truncated,
 * and this call's cost in USD.
 */
// VisionMessage keeps a friendly shape for agentLoop.ts (toolCalls as flat {id,name,arguments},
// content nullable) — this converts to the wire format the SDK's request schema actually validates
// against: an assistant message's content must be a string (never null — an empty string, not
// null, for a tool-calls-only turn) or array, and each toolCall must be the full
// {id, type:"function", function:{name, arguments: <JSON string>}} shape, not the flattened form
// this app parses responses INTO. Confirmed live: sending the flattened/nullable shape straight
// through fails the SDK's own zod validation on the second turn of any tool-calling conversation
// (every role alternative in the union rejects it, surfacing as a wall of "invalid_union" errors).
function toWireMessage(m: VisionMessage): any {
    if (m.role === "assistant") {
        return {
            role: "assistant",
            content: m.content ?? "",
            ...(m.toolCalls && m.toolCalls.length > 0
                ? { toolCalls: m.toolCalls.map(tc => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } })) }
                : {}),
        };
    }
    if (m.role === "tool") {
        return { role: "tool", toolCallId: m.toolCallId, content: m.content };
    }
    return { role: "user", content: m.content };
}

// Wrapped in LangSmith's traceable() same as sendVisionRequest/sendTextRequest above — this is the
// ACTUAL per-row scanning call for the agentic discovery path (lib/ocr/agentLoop.ts's runAgentLoop),
// which is this app's default mode (USE_AGENTIC_DISCOVERY, lib/jobs/shared.ts). Left unwrapped for a
// while after the other two were added, which meant every "what did the model actually see/read"
// LangSmith check only ever surfaced extractPageContext's page-classification call (a much shorter,
// hint-free prompt) — never the real scan, including whatever interpretationHint/perFileHints text
// it was actually given, making a leaked-hint theory impossible to confirm or rule out from traces
// alone.
export const sendVisionRequestWithTools = traceable(
    async function sendVisionRequestWithTools(
    messages: VisionMessage[],
    tools: VisionTool[],
    temperature: number,
    seed: number,
    maxTokens: number,
    model: string = PRIMARY_VISION_MODEL,
    signal?: AbortSignal,
    toolChoice: "auto" | "required" = "auto"
): Promise<{ content: string; toolCalls: VisionToolCall[]; truncated: boolean; cost: number }> {
    const response = await sendChatRequestWithRetry(
        {
            usage: { include: true },
            reasoning: { effort: "none" },
            model,
            maxTokens,
            temperature,
            seed,
            messages: messages.map(toWireMessage),
            tools: tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
            toolChoice,
        },
        signal
    );

    const choice = (response as any).choices[0];
    const rawToolCalls: any[] = choice.message.toolCalls ?? [];
    const toolCalls: VisionToolCall[] = rawToolCalls.map(tc => {
        let args: unknown = {};
        try {
            args = JSON.parse(tc.function.arguments);
        } catch {
            // Malformed tool-call arguments are surfaced as an empty object rather than thrown —
            // the agent loop's own per-tool validation (e.g. emitRows's shapeFamily check) is
            // better positioned to turn "arguments didn't parse" into a retry-prompting tool-result
            // than this low-level function guessing at recovery.
        }
        return { id: tc.id, name: tc.function.name, arguments: args };
    });

    return {
        content: choice.message.content ?? "",
        toolCalls,
        truncated: choice.finishReason === "length",
        cost: (response as any).usage?.cost ?? 0,
    };
    }
);

// Model replies are usually markdown-fenced (```json ... ```) but sometimes prefix/suffix the
// JSON with stray characters or prose (e.g. a leading ">"). Strip fences if present, otherwise
// fall back to slicing from the first "[" to the last "]" (array responses) or "{" to "}" (object
// responses, e.g. extractPageContext's classification reply) so junk around the JSON is dropped.
/**
 * Extracts the JSON payload from a model's raw reply text, stripping markdown fences or
 * surrounding prose if present.
 *
 * @param text - The model's raw reply.
 * @returns The extracted JSON substring (still needs `JSON.parse`), or `text` unchanged if no
 * JSON-like bracket could be found at all.
 */
export function extractJsonBlock(text: string): string {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fenced) return fenced[1];

    const arrStart = text.indexOf("[");
    const objStart = text.indexOf("{");
    // Whichever bracket the reply's JSON actually opens with FIRST tells us its true top-level
    // shape — an object reply (e.g. lib/ipa.ts's IpaFields) can itself contain array-valued
    // fields (fixedMonthlyAllowances/fixedMonthlyDeductions), so unconditionally preferring
    // "first [ ... last ]" here would slice out just one of those nested arrays (e.g. an empty
    // "[]") instead of the whole object — JSON.parse happily parses that short valid array on
    // its own, then errors on every character of the real object that follows it.
    const useArray = arrStart !== -1 && (objStart === -1 || arrStart < objStart);
    if (useArray) {
        const arrEnd = text.lastIndexOf("]");
        if (arrEnd > arrStart) return text.slice(arrStart, arrEnd + 1);
    }
    const objEnd = text.lastIndexOf("}");
    if (objStart !== -1 && objEnd !== -1 && objEnd > objStart) {
        return text.slice(objStart, objEnd + 1);
    }
    return text;
}

/**
 * Appends a caseworker-supplied rescan hint to a single-shot extraction prompt (bank statement,
 * medical bill, medical certificate, payslip, IPA letter) — the same "tell the model what to look
 * out for before it reads again" idea as lib/ocr/agentLoop.ts's `interpretationHint`, just for the
 * simpler single-call prompts rather than the agentic loop.
 *
 * @param prompt - The base extraction prompt.
 * @param hint - Free text the caseworker typed before clicking Rescan; omitted/blank leaves the
 * prompt unchanged.
 */
export function withRescanHint(prompt: string, hint?: string): string {
    if (!hint || !hint.trim()) return prompt;
    return `${prompt}\n\nIMPORTANT — before rescanning, a caseworker reviewing this page left the following note on what to look out for: "${hint.trim()}". Apply this when reading the page.`;
}

// Combines the one claim-wide "Reading notes for this scan" textarea (public/index.html's
// scanHint — applies identically to every file in the batch) with a note attached to one SPECIFIC
// uploaded file (public/index.html's per-file note inputs, rendered next to each filename once
// selected). Needed because a single global note describing per-file differences (e.g. "file A
// uses column convention X, file B uses Y") doesn't actually work — the model never sees filenames
// at all, only raw image pixels, so it has no way to know which section of a filename-sectioned
// note applies to the page it's currently looking at. Labeled distinctly (GENERAL vs
// FILE-SPECIFIC) so the model doesn't conflate a claim-wide convention with a one-document quirk.
/**
 * Combines a claim-wide global reading note with a note specific to one uploaded file, labeling
 * each distinctly so the model doesn't conflate the two. Returns `undefined` if neither is set.
 *
 * @param globalHint - The claim-wide "Reading notes for this scan" text, if any.
 * @param perFileHint - A note attached to this specific file only, if any.
 */
export function combineHints(globalHint?: string, perFileHint?: string): string | undefined {
    const parts = [
        globalHint && globalHint.trim() ? `GENERAL note for this whole claim: "${globalHint.trim()}"` : null,
        perFileHint && perFileHint.trim() ? `FILE-SPECIFIC note for THIS exact document only: "${perFileHint.trim()}"` : null,
    ].filter((p): p is string => p !== null);
    if (parts.length === 0) return undefined;
    // A concrete worked example in a caseworker's note (e.g. "row '8, 17, 3' means clock-in 0800,
    // normal end 1700+3h=2000") is exactly the kind of vivid, specific instruction that can make a
    // model over-generalize it into "this is the worker's pattern for every day" — observed live:
    // a note describing how to read THIS card's populated rows got applied to genuinely blank rows
    // too, inventing a full day's times for a date the source document shows nothing at all for.
    // Restated here, every time any note is given, specifically BECAUSE a note's own vivid example
    // tends to crowd out the base prompt's general "don't invent data for a blank row" rule — this
    // isn't optional context, it overrides anything the note above might seem to imply otherwise.
    parts.push(
        'This note explains how to READ a row that has something written on it — it does NOT mean every date follows the same pattern. A date with nothing written on it (no numbers in any column) is still genuinely blank: report it as blank/omitted exactly as the base instructions say, never apply this note\'s convention or formula to invent values for it.'
    );
    return parts.join("\n\n");
}
