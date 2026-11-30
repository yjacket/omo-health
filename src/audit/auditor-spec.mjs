// The auditor definition (#45): one place for what every audit omo-health runs is. Each ladder step has a thinking
// effort, a stance prompt (src/audit/prompts) and an evidence scope; the model comes from the `audit.lanes` category
// chain (ultrabrain -> architect -> deep-high by default), and before an automatic audit starts its estimated cost is
// checked against the reserve each window keeps for audits. The four audits (budget ladder, session-day usage, change
// review, the owner-requested top-model audit) read this definition and nothing else. An audit is an opinion only:
// nothing here stops, approves or changes anything. Pure except for reading the prompt files and omo's lane config.
import fs from "node:fs";
import { accountOf, windowApplies } from "../budget/accounts.mjs";
import { laneConfigModels, providerOfModel } from "../judge/lane.mjs";

const prompt = (name) => fs.readFileSync(new URL(`./prompts/${name}`, import.meta.url), "utf8").trim();

/** Evidence parts omo-health collects for the auditor; the auditor itself runs without tools. */
export const EVIDENCE = Object.freeze({
	MAIN: "main-session-summary",
	REVIEWS: "review-history",
	CRITERIA: "criteria-with-origin",
	CHILDREN: "child-task-summaries",
	PR: "pr-and-ci",
});

const STEP_1_SCOPE = Object.freeze([EVIDENCE.MAIN, EVIDENCE.REVIEWS, EVIDENCE.CRITERIA]);
const STEP_2_SCOPE = Object.freeze([...STEP_1_SCOPE, EVIDENCE.CHILDREN, EVIDENCE.PR]);

/**
 * The ladder steps (owner decisions in #45): effort one notch below the old high/xhigh/max, a stance that turns more
 * adversarial each step, and evidence that widens at step 2. Step 3 reads step 2's evidence with the opposing stance.
 */
export const AUDITOR_STEPS = Object.freeze([
	Object.freeze({ step: 1, effort: "medium", stance: "neutral", scope: STEP_1_SCOPE, prompt: prompt("step-1-neutral.md") }),
	Object.freeze({ step: 2, effort: "high", stance: "skeptical", scope: STEP_2_SCOPE, prompt: prompt("step-2-skeptical.md") }),
	Object.freeze({ step: 3, effort: "xhigh", stance: "opposing", scope: STEP_2_SCOPE, prompt: prompt("step-3-opposing.md") }),
]);

/**
 * How each audit uses the definition. The three automatic budget audits take the current ladder step (step 1 below the
 * first tier) and pass the reserve check. The owner-requested audit is a neutral look the owner already chose to pay
 * for: no reserve check, and its model keeps the thinking level the owner set on the lane.
 */
export const AUDIT_KINDS = Object.freeze({
	"budget-ladder": Object.freeze({ step: "ladder", effort: "step", reserveCheck: true }),
	"session-day": Object.freeze({ step: "ladder", effort: "step", reserveCheck: true }),
	"change-review": Object.freeze({ step: "ladder", effort: "step", reserveCheck: true }),
	"owner-request": Object.freeze({ step: 1, effort: "lane", reserveCheck: false }),
});

/** Cost of one audit when no earlier audit of the same model reported its cost. */
export const DEFAULT_ESTIMATE_USD = 5;
/** Earlier audits of the same model whose reported cost the estimate takes the median of. */
const ESTIMATE_HISTORY = 10;
const EFFORT_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;

const finite = (value) => typeof value === "number" && Number.isFinite(value);

/** The step definition of a ladder tier, clamped to 1..3 (a rule audit below the first tier is step 1). */
export function auditorStep(tier) {
	const n = finite(tier) ? Math.trunc(tier) : 1;
	return AUDITOR_STEPS[Math.max(1, Math.min(n, AUDITOR_STEPS.length)) - 1];
}

/** `provider/model[:level]` without its thinking level. */
export function modelBase(model) {
	return String(model ?? "").replace(EFFORT_SUFFIX, "");
}

/** The model at the given thinking level, replacing any level the lane entry carried. */
export function withEffort(model, effort) {
	return `${modelBase(model)}:${effort}`;
}

/** Every model of the `audit.lanes` chain in order, once each, with the lane it came from. */
export function auditorChain(paths, config) {
	const seen = new Set();
	const chain = [];
	for (const lane of Array.isArray(config?.audit?.lanes) ? config.audit.lanes : []) {
		for (const model of laneConfigModels(paths, lane)) {
			if (seen.has(model)) continue;
			seen.add(model);
			chain.push({ model, lane });
		}
	}
	return chain;
}

/**
 * Median reported cost of the last earlier audits of the same model at the same thinking level (a cheap step-1 run never
 * sets the estimate of a step-3 one), else `budget.audit.estimateUsd`.
 */
export function estimateAuditUsd({ model, history = [], cfg } = {}) {
	const costs = history.filter((audit) => audit && finite(audit.costUsd) && audit.model === model).slice(-ESTIMATE_HISTORY).map((audit) => audit.costUsd).sort((a, b) => a - b);
	if (costs.length > 0) {
		const mid = Math.floor(costs.length / 2);
		return costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2;
	}
	return finite(cfg?.audit?.estimateUsd) ? cfg.audit.estimateUsd : DEFAULT_ESTIMATE_USD;
}

/**
 * Does one audit on `model` fit the windows it would draw on? Each window of the model's account keeps
 * `budget.reservePercent` free for the owner; the audit may use what is left above that, which includes the
 * `budget.auditReservePercent` share every window keeps for audits. A window that is already short, or whose used +
 * committed + estimated percent would pass 100 - reservePercent, does not fit. A window with no calibration has no
 * percent for the estimate: it fits unless it is short or already past the line.
 */
export function reserveCheck({ states = [], model, estimateUsd, cfg } = {}) {
	const account = accountOf(providerOfModel(model), cfg?.providerAliases);
	const reservePercent = finite(cfg?.reservePercent) ? cfg.reservePercent : 0;
	const windows = [];
	for (const state of Array.isArray(states) ? states : []) {
		if (!state || !account || state.account !== account) continue;
		if (!windowApplies({ id: state.windowId, scope: state.scope }, modelBase(model))) continue;
		const used = finite(state.usedPercent) ? state.usedPercent : null;
		const headroomPercent = used === null ? null : 100 - reservePercent - used - (finite(state.committedPercent) ? state.committedPercent : 0);
		const estimatePercent = finite(state.calibrationHigh) && finite(estimateUsd) ? estimateUsd * state.calibrationHigh : null;
		const over = state.state === "short" || (headroomPercent !== null && (headroomPercent <= 0 || (estimatePercent !== null && estimatePercent > headroomPercent)));
		windows.push({ account: state.account, windowId: state.windowId, usedPercent: used, headroomPercent, estimatePercent, over });
	}
	return { fits: windows.every((w) => !w.over), estimateUsd: finite(estimateUsd) ? estimateUsd : null, windows };
}

/**
 * Walk the chain for one audit: a model whose provider is not logged in is skipped, a model that fails the check
 * (reserve, short account) falls through to the next one. Returns the first model that fits (at the step's effort,
 * or the lane's own level for `effort: "lane"`), `{ model: null, over }` when every usable model failed the check (the
 * owner is called instead of auditing), or null when no model is usable at all.
 */
export function chooseAuditor({ chain = [], step, effort = "step", usable = () => true, check = null } = {}) {
	const over = [];
	for (const { model: entry, lane } of chain) {
		if (!usable(entry)) continue;
		const model = effort === "lane" ? entry : withEffort(entry, step.effort);
		const verdict = check ? check(model) : { fits: true };
		if (verdict.fits) return { model, lane, step: step.step, over };
		over.push({ model, lane, ...verdict });
	}
	return over.length > 0 ? { model: null, lane: null, step: step.step, over } : null;
}
