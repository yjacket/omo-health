import "./helpers/tmp-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AUDITOR_STEPS, AUDIT_KINDS, EVIDENCE, auditorChain, auditorStep, chooseAuditor, estimateAuditUsd, reserveCheck } from "../src/audit/auditor-spec.mjs";
import { buildBundle } from "../src/budget/audit.mjs";
import { DEFAULT_CONFIG } from "../src/config.mjs";
import { auditDocument, resolveAuditModel } from "../src/judge/audit.mjs";
import { resolvePaths } from "../src/paths.mjs";
import { tmpDir } from "./helpers/fixtures.mjs";

function lanes(t, categories, providers) {
	const root = tmpDir("omoh-auditor-spec-");
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health"), OMO_HEALTH_OMO_HOME: path.join(root, "omo") });
	fs.mkdirSync(path.dirname(paths.omoJsonc), { recursive: true });
	fs.writeFileSync(paths.omoJsonc, JSON.stringify({ "[native]": { categories: Object.fromEntries(Object.entries(categories).map(([lane, models]) => [lane, { models }])) } }));
	fs.mkdirSync(path.dirname(paths.authFile), { recursive: true });
	fs.writeFileSync(paths.authFile, JSON.stringify(Object.fromEntries(providers.map((p) => [p, { type: "oauth" }]))));
	return paths;
}

test("each ladder step has its effort, stance and evidence scope; step 3 reads step 2's evidence", () => {
	assert.deepEqual(AUDITOR_STEPS.map((s) => [s.step, s.effort, s.stance]), [[1, "medium", "neutral"], [2, "high", "skeptical"], [3, "xhigh", "opposing"]]);
	assert.deepEqual(AUDITOR_STEPS[0].scope, [EVIDENCE.MAIN, EVIDENCE.REVIEWS, EVIDENCE.CRITERIA]);
	assert.deepEqual(AUDITOR_STEPS[1].scope, [...AUDITOR_STEPS[0].scope, EVIDENCE.CHILDREN, EVIDENCE.PR]);
	assert.deepEqual(AUDITOR_STEPS[2].scope, AUDITOR_STEPS[1].scope);
	assert.deepEqual([0, 1, 2, 3, 4, null].map((tier) => auditorStep(tier).step), [1, 1, 2, 3, 3, 1], "a rule audit below the first tier is step 1");
	// The prompt files are read: each stance names itself first.
	assert.deepEqual(AUDITOR_STEPS.map((s) => s.prompt.split("\n")[0]), ["Stance for this review: neutral.", "Stance for this review: skeptical.", "Stance for this review: opposing."]);
});

test("the bundle carries the step's stance and only the step's evidence", () => {
	const input = {
		userRequests: [{ text: "show the token usage per session and keep it on screen only" }],
		criteria: { total: 2, evidenced: 0, items: [{ id: "C001", scenario: "show the token usage per session and keep it", status: "pending" }, { id: "C002", scenario: "a reviewer approval receipt exists", status: "pending" }] },
		delivered: { prUrl: "https://github.com/o/r/pull/21" },
		children: [{ createdMs: Date.UTC(2026, 10, 30), category: "quick", summary: "rerun QA", status: "completed", result: `green ${"x".repeat(380)} sk-ant-abcdefgh12345678` }],
		prChecks: [{ ms: Date.UTC(2026, 10, 30), text: "test\tpass\t1m" }],
	};
	const [one, two, three] = [1, 2, 3].map((tier) => buildBundle({ ...input, step: auditorStep(tier) }));
	assert.ok(one.includes("Stance for this review: neutral.") && two.includes("Stance for this review: skeptical.") && three.includes("Stance for this review: opposing."));
	for (const bundle of [one, two, three]) assert.ok(bundle.includes("## Acceptance criteria"));
	assert.ok(!one.includes("## Subagent tasks") && !one.includes("pull/21") && !one.includes("test\tpass"), "step 1 has no subagent or PR/CI evidence");
	for (const bundle of [two, three]) for (const part of ["## Subagent tasks", "rerun QA", "result: green", "## Pull request and CI", "pull/21", "test\tpass\t1m"]) assert.ok(bundle.includes(part), `missing ${part}`);
	assert.ok(!two.includes("sk-ant-abcd"), "a secret cut at the result's length limit is redacted first");
	assert.match(one, /"id": "C001",[\s\S]*?"origin": "owner"/);
	assert.match(one, /"id": "C002",[\s\S]*?"origin": "agent"/);
});

test("the chain is audit.lanes in order, once per model; a model that is not usable or fails the check falls through", (t) => {
	const paths = lanes(t, { ultrabrain: ["a-sub/top:max", "b-sub/top"], architect: ["b-sub/top", "c-sub/arch:high"], "deep-high": ["d-sub/deep"] }, []);
	const config = { audit: { lanes: ["ultrabrain", "architect", "deep-high"] } };
	const chain = auditorChain(paths, config);
	assert.deepEqual(chain.map((c) => `${c.lane}:${c.model}`), ["ultrabrain:a-sub/top:max", "ultrabrain:b-sub/top", "architect:c-sub/arch:high", "deep-high:d-sub/deep"]);
	const step = auditorStep(2);
	const pick = (usable, check) => chooseAuditor({ chain, step, usable, check });
	assert.deepEqual(pick(() => true), { model: "a-sub/top:high", lane: "ultrabrain", step: 2, over: [] }, "the step effort replaces the lane's level");
	assert.equal(pick((m) => !m.startsWith("a-sub/")).model, "b-sub/top:high", "the first model's provider is logged out");
	const checked = pick(() => true, (m) => ({ fits: !m.startsWith("a-sub/"), reason: "over-reserve" }));
	assert.equal(checked.model, "b-sub/top:high");
	assert.deepEqual(checked.over.map((o) => o.model), ["a-sub/top:high"]);
	const none = pick(() => true, () => ({ fits: false, reason: "over-reserve" }));
	assert.equal(none.model, null, "every usable model over: the caller calls the owner");
	assert.equal(none.over.length, 4);
	assert.equal(pick(() => false), null, "no usable model at all");
	assert.equal(chooseAuditor({ chain, step, effort: "lane" }).model, "a-sub/top:max", "effort lane keeps the lane's own level");
});

test("the reserve check: the estimate must fit above the owner reserve in every window of the model's account", () => {
	const cfg = { reservePercent: 10, auditReservePercent: 2 };
	const state = (usedPercent, extra = {}) => ({ account: "anthropic-subscription/default", windowId: "claude:7d", scope: null, usedPercent, committedPercent: 0, calibrationHigh: 0.5, state: "ok", ...extra });
	const model = "anthropic-subscription/claude-fable-5-2:high";
	assert.equal(reserveCheck({ states: [state(80)], model, estimateUsd: 10, cfg }).fits, true, "5% estimate under 10% headroom");
	const over = reserveCheck({ states: [state(86)], model, estimateUsd: 10, cfg });
	assert.equal(over.fits, false, "5% estimate over 4% headroom");
	assert.deepEqual([over.windows[0].estimatePercent, over.windows[0].headroomPercent], [5, 4]);
	assert.equal(reserveCheck({ states: [state(20, { state: "short" })], model, estimateUsd: 1, cfg }).fits, false, "a short window never fits");
	assert.equal(reserveCheck({ states: [state(91, { calibrationHigh: null })], model, estimateUsd: 1, cfg }).fits, false, "uncalibrated and already past the line");
	assert.equal(reserveCheck({ states: [state(50, { calibrationHigh: null })], model, estimateUsd: 1, cfg }).fits, true, "uncalibrated below the line");
	assert.equal(reserveCheck({ states: [state(99, { account: "chatgpt-subscription/default" })], model, estimateUsd: 1, cfg }).fits, true, "another account's window is not drawn on");
	const medium = "anthropic-subscription/claude-fable-5-2:medium";
	assert.equal(estimateAuditUsd({ model, history: [{ model: medium, costUsd: 2 }, { model, costUsd: 6 }, { model, costUsd: 8 }, { model: "x/y", costUsd: 100 }], cfg: { audit: { estimateUsd: 5 } } }), 7, "median of the same model's reported costs at the same level");
	assert.equal(estimateAuditUsd({ model, history: [{ model: medium, costUsd: 1 }], cfg: { audit: { estimateUsd: 5 } } }), 5, "a cheap step-1 run never sets a higher step's estimate");
	assert.equal(estimateAuditUsd({ model, history: [], cfg: DEFAULT_CONFIG.budget }), DEFAULT_CONFIG.budget.audit.estimateUsd);
});

test("all four audits use the one definition: the three budget audits by ladder step with the reserve check, the owner's audit by the same chain and step-1 stance", (t) => {
	assert.deepEqual(Object.keys(AUDIT_KINDS), ["budget-ladder", "session-day", "change-review", "owner-request"]);
	for (const kind of ["budget-ladder", "session-day", "change-review"]) assert.deepEqual({ ...AUDIT_KINDS[kind] }, { step: "ladder", effort: "step", reserveCheck: true }, kind);
	assert.deepEqual({ ...AUDIT_KINDS["owner-request"] }, { step: 1, effort: "lane", reserveCheck: false });
	// The owner's audit walks the same audit.lanes chain: a logged-out first model falls through to the next lane.
	const paths = lanes(t, { ultrabrain: ["openai/gpt-review:high"], architect: ["google/gemini-review"] }, ["google"]);
	const choice = resolveAuditModel(paths, { audit: { lanes: ["ultrabrain", "architect"] }, analyst: { lane: "deep-low" } }, { sessionModels: ["anthropic/claude-x"], sessionModelsKnown: true });
	assert.deepEqual(choice, { model: "google/gemini-review", lane: "architect", independence: "family" });
	assert.ok(auditDocument({ omo_health_record: { findings: [] }, tokens: {} }).includes(AUDITOR_STEPS[0].prompt), "the owner's audit reads the step-1 stance");
});
