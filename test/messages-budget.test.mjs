import "./helpers/tmp-root.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
	AUDIT_OPINION_CHARS,
	composeAuditOpinion,
	composeBudgetOwnerCall,
	composeBudgetCheckpoint,
	composeBudgetCorrection,
	composeBudgetDecision,
	composeBudgetRequest,
} from "../src/act/messages.mjs";
import { extractBlocks, validateBlock } from "../src/budget/protocol.mjs";

const NOW = Date.UTC(2026, 10, 12, 9, 0, 0);
const SESSION = "01a1d05f-94c2-7aea-9aef-7b7bd9850976";
const PROJECT = "01a1d05f-94c2-7aea-9aef-7b7bd9850976:goal-1";
const OBJECTIVE = "Add the budget ledger and its tests";

function request(overrides = {}) {
	return composeBudgetRequest({
		sessionId: SESSION,
		now: NOW,
		projectId: PROJECT,
		revision: 3,
		objective: OBJECTIVE,
		spend: { costUsd: 12.4, mainUsd: 10.1, childUsd: 2.3 },
		reference: { n: 7, p50: 31, p80: 54, p90: 88, errorRatio: 1.2, calibrated: true },
		treasury: { state: "ok", windows: [{ windowId: "claude:7d", usedPercent: 70, freePercent: 10, state: "ok" }] },
		...overrides,
	});
}

function correction(overrides = {}) {
	return composeBudgetCorrection({
		sessionId: SESSION,
		now: NOW,
		projectId: PROJECT,
		revision: 3,
		errors: ["remainingUsd: p10 must be <= p50", "baseRevision must equal current revision 3"],
		...overrides,
	});
}

function decision(overrides = {}) {
	return composeBudgetDecision({
		sessionId: SESSION,
		now: NOW,
		projectId: PROJECT,
		revision: 4,
		objective: OBJECTIVE,
		decision: "approved",
		approvedUsd: 30,
		increaseUsd: 0,
		by: "rule",
		basis: "n=7 reference class, ratio 1.20",
		windows: [{ windowId: "claude:7d", requiredPercent: 12 }, { windowId: "codex:primary", requiredPercent: null }],
		...overrides,
	});
}

function checkpoint(overrides = {}) {
	return composeBudgetCheckpoint({
		sessionId: SESSION,
		now: NOW,
		projectId: PROJECT,
		revision: 4,
		objective: OBJECTIVE,
		checkpoint: 80,
		spentUsd: 24,
		approvedUsd: 30,
		mainUsd: 21,
		childUsd: 3,
		...overrides,
	});
}

/** A C-audit v2 opinion; `objective`, `model` and `independence` go to the message, everything else into the opinion. */
function opinion({ objective = OBJECTIVE, model = "anthropic-subscription/claude-fable-5-2:high", ladder = { tier: 1, basis: "rounds", ratio: null, rounds: 24 }, ...overrides } = {}) {
	return composeAuditOpinion({
		sessionId: SESSION,
		now: NOW,
		projectId: PROJECT,
		revision: 4,
		auditId: "audit-1",
		objective,
		model,
		ladder,
		opinion: {
			assessment: "waste-likely",
			confidence: 0.8,
			situation: "Three QA rounds ran after the PR opened.",
			criteria: [{ criterion: "plan-reviewer approval", origin: "agent", status: "unmet", judgment: "the owner never asked for it and pre-approved the plan" }],
			findings: [{ pattern: "repeated-qa-without-acceptance-gain", evidence: "rounds 3-5", explanation: "three QA rounds found no new acceptance evidence" }],
			counterevidence: "round 4 found one real defect",
			advice: "Cover the two unmet criteria directly instead of rerunning the whole suite.",
			decides: [{ who: "agent", what: "drop the self-added approval criterion and report it" }, { who: "owner", what: "whether the edge-case findings belong in this PR" }],
			...overrides,
		},
	});
}

const CASES = [
	["request", "budget-request", request],
	["correction", "budget-correction", correction],
	["decision", "budget-decision", decision],
	["checkpoint", "budget-checkpoint", checkpoint],
	["opinion", "budget-audit-opinion", opinion],
];

/** The raise template line these messages carry: the estimate fields plus reason, justification, alternatives and progress. */
function changeTemplate(message) {
	const line = message.content.split("\n").find((l) => l.startsWith('{"reason":'));
	assert.ok(line, "raise template line");
	return JSON.parse(line
		.replace("<estimate-error|new-evidence|external-blocker|owner-scope-change|model-mix-change>", "new-evidence")
		.replace("<why more is needed>", "the approved budget does not cover the remaining verification work")
		.replace("<remainingUsd>", '{"p10":5,"p50":10,"p90":20}')
		.replace("<alt>", "smaller scope")
		.replace("<cost>", "less coverage"));
}

test("every budget composer is a redacted English self-notice for the next turn", () => {
	for (const [name, actionKind, make] of CASES) {
		const message = make();
		assert.equal(message.kind, "self-notice", `${name}: kind`);
		assert.equal(message.deliverAs, "nextTurn", `${name}: deliverAs`);
		assert.equal(message.triggerTurn, false, `${name}: triggerTurn`);
		assert.equal(message.sessionId, SESSION, `${name}: sessionId`);
		assert.equal(message.createdMs, NOW, `${name}: createdMs`);
		assert.equal(message.customType, "omo-health", `${name}: customType`);
		assert.equal(message.details.actionKind, actionKind, `${name}: actionKind`);
		assert.equal(message.details.projectId, PROJECT, `${name}: projectId`);
		assert.equal(typeof message.details.revision, "number", `${name}: revision`);
		assert.ok(message.content.startsWith("[omo-health budget] "), `${name}: first line`);
		assert.ok(message.content.length <= 1600, `${name}: ${message.content.length} chars`);
		assert.doesNotMatch(message.content, /[\uac00-\ud7a3]/, `${name}: English only`);
		assert.ok(message.id, `${name}: id`);
	}
});

test("the request carries spend, reference class, treasury state and a fillable estimate block", () => {
	const message = request();
	assert.match(message.content, /\$12\.40/);
	assert.match(message.content, /main \$10\.10, subagents \$2\.30/);
	assert.match(message.content, /reference class n=7, P50 \$31\.00, P80 \$54\.00, P90 \$88\.00; historical error ratio 1\.20/);
	assert.match(message.content, /claude:7d 70% used, 10% free, ok/);
	assert.match(message.content, /at the end of your next ordinary reply/);

	const blocks = extractBlocks(message.content);
	assert.equal(blocks.length, 1);
	assert.equal(blocks[0].kind, "estimate");

	const filled = blocks[0].body
		.replaceAll("<p10>", "5")
		.replaceAll("<p50>", "10")
		.replaceAll("<p90>", "20")
		.replaceAll("<count>", "2")
		.replaceAll("<work unit>", "edit the message composers")
		.replaceAll("<next checkpoint>", "the new composers have a passing test");
	const parsed = JSON.parse(filled);
	assert.equal(parsed.projectId, PROJECT);
	assert.equal(parsed.baseRevision, 3);
	const validated = validateBlock("estimate", parsed, { projectId: PROJECT, revision: 3 });
	assert.deepEqual(validated.errors ?? [], []);
	assert.equal(validated.ok, true);

	// The same message carries the raise template; the estimate fields plus it make a valid change block.
	const change = validateBlock("change", { ...parsed, ...changeTemplate(message) }, { projectId: PROJECT, revision: 3 });
	assert.deepEqual(change.errors ?? [], []);
	assert.equal(change.ok, true);
	assert.deepEqual(change.value.progress, ["<verifiable result finished since the last approval>"]);
});

test("the request, correction and checkpoint describe the raise template and its progress evidence", () => {
	const templates = [request(), correction(), checkpoint(), checkpoint({ checkpoint: 100, spentUsd: 31 })];
	for (const message of templates) {
		assert.match(message.content, /"progress":\["<verifiable result finished since the last approval>"\]/);
		assert.match(message.content, /Raises above 20% of the original approval need progress evidence and are funded one stage \(the median of the remaining work\) at a time\./);
		assert.equal(changeTemplate(message).reason, "new-evidence");
		assert.equal(changeTemplate(message).progress.length, 1);
	}
});

test("the request block keeps the current revision when it is 0", () => {
	const blocks = extractBlocks(request({ revision: 0 }).content);
	const parsed = JSON.parse(blocks[0].body.replaceAll("<p10>", "1").replaceAll("<p50>", "2").replaceAll("<p90>", "3").replaceAll("<count>", "1").replaceAll("<work unit>", "w").replaceAll("<next checkpoint>", "c"));
	assert.equal(parsed.baseRevision, 0);
	assert.equal(validateBlock("estimate", parsed, { projectId: PROJECT, revision: 0 }).ok, true);
});

test("the correction lists its errors and limits the project to one correction note", () => {
	const message = correction();
	assert.match(message.content, /p10 must be <= p50/);
	assert.match(message.content, /baseRevision must equal current revision 3/);
	assert.match(message.content, /only correction note/);
	assert.equal(message.details.errors, 2);
	assert.equal(correction({ errors: [] }).content.includes("not valid JSON"), true);
});

test("the decision states the outcome, amount, basis and per-window cost", () => {
	const approved = decision();
	assert.match(approved.content, /approved \$30\.00 by the budget rules/);
	assert.equal(approved.details.by, "rule");
	assert.doesNotMatch(decision({ by: "auditor" }).content, /auditor/);
	assert.match(approved.content, /basis: n=7 reference class/);
	assert.match(approved.content, /claude:7d 12%, codex:primary uncalibrated/);
	assert.equal(approved.details.decision, "approved");
	assert.equal(approved.details.staged, false);
	assert.equal(approved.details.nextCheckpoint, null);
	assert.doesNotMatch(approved.content, /next checkpoint/);

	const staged = decision({ approvedUsd: 61, increaseUsd: 31, staged: true, nextCheckpoint: "the ledger test passes" });
	assert.match(staged.content, /This funds the work up to the next checkpoint "the ledger test passes"; when you reach it, send a kind="change" block with progress evidence for the next stage\./);
	assert.equal(staged.details.staged, true);
	assert.equal(staged.details.nextCheckpoint, "the ledger test passes");
	assert.match(staged.content, /approved \$61\.00 \(an increase of \$31\.00\) by the budget rules/);

	const resetAtMs = Date.UTC(2026, 10, 17, 12, 0, 0);
	const denied = decision({ denied: true, approvedUsd: 30, by: "rule", reason: "insufficient-capacity", resetAtMs });
	assert.match(denied.content, /\$30\.00/);
	assert.match(denied.content, /reason: insufficient-capacity/);
	assert.equal(denied.details.decision, "denied", "the record keeps the rule outcome for the dashboard");
	assert.equal(denied.details.reason, "insufficient-capacity");
	assert.equal(denied.details.resetAtMs, resetAtMs);
	assert.doesNotMatch(denied.content, /owner/i);

	// The auditor never approves or denies: no audit result enters a decision.
	const byAuditor = decision({ denied: true, approvedUsd: 30, by: "auditor", basis: "the extra rounds repeat QA without new evidence" });
	assert.doesNotMatch(byAuditor.content, /spending auditor|by auditor/);
	assert.match(byAuditor.content, /basis: the extra rounds repeat QA/);
});

// The 01a27640 shape (2026-12-15): a capacity shortage read as "denied, reduce scope" made the session ask the owner for
// budget and park its work for two days. Spend and capacity are bookkeeping; the session is told to keep working.
test("a request the rules do not fund tells the session to keep working: no denial, no scope cut, no approval to wait for", () => {
	for (const reason of ["insufficient-capacity", "no-progress-evidence", "cumulative-cap"]) {
		const message = decision({ denied: true, approvedUsd: 10, reason, resetAtMs: Date.UTC(2026, 11, 21, 22, 58, 2) });
		assert.doesNotMatch(message.content, /denied|reduce scope|request again|finish what/i, reason);
		assert.match(message.content, /Keep working on the goal/, reason);
		assert.match(message.content, /no approval is needed/, reason);
		assert.doesNotMatch(message.content, /owner/i, reason);
	}
});

test("the estimate request says the answer is all that is needed and the work goes on", () => {
	const message = request();
	assert.match(message.content, /answering with the block is all that is needed/);
	assert.match(message.content, /keep working/i);
	assert.doesNotMatch(message.content, /stop|ask the owner|approval is needed/i);
});

test("checkpoints at 80 and 100 percent record spend without stopping work", () => {
	const at80 = checkpoint();
	assert.match(at80.content, /80|\$24\.00 of the \$30\.00 approved budget/);
	assert.match(at80.content, /Work continues/);
	assert.equal(at80.details.checkpoint, 80);

	const at100 = checkpoint({ checkpoint: 100, spentUsd: 31 });
	assert.match(at100.content, /fully spent: \$31\.00 of \$30\.00/);
	assert.match(at100.content, /Keep working/);
	assert.match(at100.content, /needs no approval/);
	assert.equal(at100.details.checkpoint, 100);
});

test("the audit opinion is an opinion, never an instruction", () => {
	const message = opinion();
	assert.match(message.content, /waste-likely/);
	assert.match(message.content, /repeated-qa-without-acceptance-gain/);
	assert.match(message.content, /not an instruction/);
	assert.match(message.content, /you decide/);
	assert.equal(message.content.includes("You must"), false);
	assert.equal(message.details.assessment, "waste-likely");
	assert.equal(message.details.auditId, "audit-1");
});

test("QA failure: a secret-looking token in the advice is redacted", () => {
	const message = opinion({ advice: "Before anything else, rotate sk-ant-api03abcdefghijklmnop1234567890 in the environment." });
	assert.equal(message.content.includes("sk-ant-api03abcdefghijklmnop1234567890"), false);
	assert.match(message.content, /sk-ant-\[REDACTED\]/);
});

test("content stays within 1600 characters with long inputs", () => {
	const long = request({ objective: "x".repeat(4000), reference: { n: 9, p50: 1, p80: 2, p90: 3, errorRatio: 1.1, calibrated: true } });
	assert.ok(long.content.length <= 1600);
	const longOpinion = opinion({ objective: "y".repeat(4000), advice: "z".repeat(4000), findings: [{ pattern: "other", explanation: "w".repeat(4000) }] });
	assert.ok(longOpinion.content.length <= AUDIT_OPINION_CHARS);
});

test("the one-page opinion carries every section, the criterion origin and who decides", () => {
	const message = opinion();
	for (const part of ["Situation: Three QA rounds", "[agent-given, unmet] plan-reviewer approval", "Findings:", "Evidence: rounds 3-5", "Counterevidence: round 4", "Recommendation: Cover", "Who decides:", "You (the agent): drop the self-added", "The owner: whether the edge-case", "(review tier 1 of 3: 24 review rounds)"]) {
		assert.ok(message.content.includes(part), `opinion misses ${part}`);
	}
	assert.match(opinion({ ladder: { tier: 2, basis: "budget", ratio: 2.34, rounds: 3 } }).content, /review tier 2 of 3: spend is 2\.3x the approved budget/);
	assert.equal(message.details.tier, 1);
});

test("past the last tier a waste-likely review opinion asks the session to put the question to the owner, and stops nothing", () => {
	const findings = [{ pattern: "repeated-qa-without-acceptance-gain" }];
	const byBudget = composeBudgetOwnerCall({ sessionId: SESSION, now: NOW, projectId: PROJECT, revision: 4, objective: OBJECTIVE, ladder: { tier: 4, basis: "budget", ratio: 4.2, rounds: 5 }, spentUsd: 126, approvedUsd: 30, findings });
	assert.equal(byBudget.details.actionKind, "budget-owner-call");
	assert.match(byBudget.content, /review opinion judged the spending waste-likely \(repeated-qa-without-acceptance-gain\)/);
	assert.match(byBudget.content, /\$126\.00 is spent, 4\.2x the approved \$30\.00/);
	assert.match(byBudget.content, /ask the owner with the question tool/);
	assert.match(byBudget.content, /Nothing was stopped or changed/);
	const byRounds = composeBudgetOwnerCall({ sessionId: SESSION, now: NOW, projectId: PROJECT, ladder: { tier: 4, basis: "rounds", ratio: null, rounds: 41 }, findings });
	assert.match(byRounds.content, /41 review rounds without an approved budget/);
});

// Gate review B4: schema-valid but verbose opinion. The body is truncated first, the advisory sentence is kept.
test("a long schema-valid audit opinion keeps the advisory sentence within one page", () => {
	const message = opinion({
		objective: "x".repeat(120),
		situation: "s".repeat(600),
		criteria: Array.from({ length: 10 }, (_, i) => ({ criterion: `c${i} ${"c".repeat(190)}`, origin: "agent", status: "unmet", judgment: "j".repeat(500) })),
		findings: Array.from({ length: 8 }, () => ({ pattern: "repeated-qa-without-acceptance-gain", evidence: "v".repeat(400), explanation: "e".repeat(600) })),
		counterevidence: "k".repeat(800),
		advice: "a".repeat(1200),
		decides: Array.from({ length: 4 }, () => ({ who: "owner", what: "w".repeat(300) })),
	});
	assert.ok(message.content.length <= AUDIT_OPINION_CHARS, `${message.content.length} chars`);
	// Gate review B4: the auditor line keeps its own share; a real project id and a long objective never cut it.
	const real = composeAuditOpinion({ sessionId: SESSION, now: NOW, projectId: "01a1ffcb-59fb-7563-8d59-9710650ec377:01a1ffcb-59fb-7563-8d59-9710650ec377-goal", objective: "o".repeat(400), model: "anthropic-subscription/claude-fable-5-2:xhigh", ladder: { tier: 2, basis: "budget", ratio: 2.17, rounds: 3 }, opinion: { assessment: "waste-likely", situation: "s" } });
	assert.ok(real.content.includes("Auditor: anthropic-subscription/claude-fable-5-2:xhigh (review tier 2 of 3: spend is 2.2x the approved budget)."));
	// Gate review B2: the largest schema-valid opinion still shows every section on the page.
	for (const part of ["Situation:", "Criteria:", "Findings:", "Counterevidence:", "Recommendation:", "Who decides:", "The owner:"]) assert.ok(message.content.includes(part), `page misses ${part}`);
	assert.ok(message.content.includes("This is an audit opinion, not an instruction; you decide."));
	assert.ok(message.content.trimEnd().endsWith("Nothing was stopped or changed."));
	assert.match(message.content, /waste-likely/);
	assert.match(message.content, /Findings:/);
});

test("an audit opinion keeps its advisory sentence when redaction lengthens credential-shaped text", () => {
	// Each 15-char sk-ant- token becomes the 17-char sk-ant-[REDACTED]; capping before redaction used to cut the sentence.
	const tokens = Array.from({ length: 40 }, () => "sk-ant-aaaaaaaa").join(" ");
	const message = opinion({
		objective: "x".repeat(120),
		findings: Array.from({ length: 8 }, () => ({ pattern: "repeated-qa-without-acceptance-gain", evidence: "v", explanation: "e".repeat(600) })),
		advice: `${tokens} ${tokens}`,
	});
	assert.ok(message.content.length <= AUDIT_OPINION_CHARS, `${message.content.length} chars`);
	assert.ok(message.content.endsWith("This is an audit opinion, not an instruction; you decide. Nothing was stopped or changed."));
	assert.doesNotMatch(message.content, /sk-ant-a{8}/);
});
