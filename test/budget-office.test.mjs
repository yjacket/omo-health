import "./helpers/tmp-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { sessionRequestsKey } from "../src/budget/ingest.mjs";
import { createBudgetOffice } from "../src/budget/office.mjs";
import { detect as detectBudget } from "../src/detect/budget.mjs";
import { createBudgetStore } from "../src/budget/store.mjs";
import { DEFAULT_CONFIG } from "../src/config.mjs";
import { openDb } from "../src/db/db.mjs";
import { resolvePaths } from "../src/paths.mjs";
import { createFakeClock } from "../src/util/time.mjs";
import { createFakeRunner } from "./fakes/runner.mjs";
import { appendJsonl, E, iso, tmpDir, writeJsonl, writeTask } from "./helpers/fixtures.mjs";

const T0 = Date.UTC(2026, 10, 10, 6, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const SID = "main-0001";

const usage = (cost) => ({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: cost } });
const spendEntry = (ms, cost, extra = {}) => E.assistant({ ms, usage: usage(cost), text: "working", ...extra });

function estimateBlock({ projectId, revision, requestId = "est-1", p10 = 2, p50 = 5, p90 = 10 }) {
	const body = {
		v: 1,
		requestId,
		projectId,
		baseRevision: revision,
		remainingUsd: { p10, p50, p90 },
		workClass: "implementation",
		basis: { workUnits: [{ description: "remaining office wiring", count: 3 }], assumptions: [] },
		nextCheckpoint: "tests green",
	};
	return `Progress noted.\n<omo-budget kind="estimate">\n${JSON.stringify(body)}\n</omo-budget>`;
}

function changeBlock({ projectId, revision, requestId = "chg-1", p10 = 10, p50 = 20, p90 = 30, progress = ["wired the second integration adapter"] }) {
	const body = {
		v: 1,
		requestId,
		projectId,
		baseRevision: revision,
		remainingUsd: { p10, p50, p90 },
		workClass: "implementation",
		basis: { workUnits: [{ description: "extra integration work", count: 2 }], assumptions: ["same model mix"] },
		nextCheckpoint: "integration done",
		progress,
		reason: "new-evidence",
		justification: "The integration surfaced two failure paths the first estimate did not cover at all.",
		alternatives: [{ description: "ship without the retry path", remainingUsd: { p10: 5, p50: 8, p90: 12 }, tradeoff: "retry gap" }],
	};
	return `Need more budget.\n<omo-budget kind="change">\n${JSON.stringify(body)}\n</omo-budget>`;
}

function setup(t, { sid = SID } = {}) {
	const root = tmpDir("omoh-office-");
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health"), OMO_HEALTH_OMO_HOME: path.join(root, "omo") });
	const cwd = path.join(root, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	// The auditor chain (audit.lanes: ultrabrain -> architect -> deep-high) as omo.jsonc lists it.
	fs.mkdirSync(path.dirname(paths.omoJsonc), { recursive: true });
	fs.writeFileSync(paths.omoJsonc, JSON.stringify({ "[native]": { categories: { ultrabrain: { models: ["anthropic-subscription/claude-fable-5-2:max"] }, architect: { models: ["chatgpt-subscription/gpt-6.2-astra"] } } } }));
	const dir = path.join(paths.sessionsDir, "--proj--");
	const file = path.join(dir, `2026-11-10T00-00-00-000Z_${sid}.jsonl`);
	const db = openDb({ file: ":memory:" });
	t.after(() => db.close());
	const clock = createFakeClock(T0);
	const config = structuredClone(DEFAULT_CONFIG);
	// Room for one staged large raise on top of the original approval (the default 100% cap is exercised by
	// test/budget-projects.test.mjs); this test is about who decides, not about the cap.
	config.budget.maxChangePercent = 300;
	const ctx = {
		root,
		paths,
		cwd,
		dir,
		file,
		db,
		clock,
		config,
		sid,
		store: createBudgetStore(db),
		writeGoal(goal) {
			const goalDir = path.join(dir, "extensions", "goal");
			fs.mkdirSync(goalDir, { recursive: true });
			fs.writeFileSync(path.join(goalDir, `${sid}.json`), JSON.stringify({ version: 1, goal: { status: "active", ...goal } }));
		},
		// The auditor is the first logged-in model of the audit.lanes chain: Fable from ultrabrain.
		office({ runner = createFakeRunner(), loggedIn = ["anthropic-subscription"] } = {}) {
			runner.jobDir = (jobId) => path.join(paths.health.jobsDir, jobId);
			return createBudgetOffice({ paths, db, clock, config, runner, loggedInProviders: () => new Set(loggedIn) });
		},
		rows: () => db.prepare("SELECT * FROM usage_events ORDER BY ms, id").all(),
		kinds: (messages) => messages.map((m) => m.details.actionKind),
	};
	return ctx;
}

const secs = (ms) => Math.trunc(ms / 1000);

test("(a) usage rows land on the goal project; a child task transcript is charged to its root's project", (t) => {
	const c = setup(t);
	c.writeGoal({ id: "g1", objective: "build the office", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - HOUR), spendEntry(T0 - 30 * MIN, 1)]);
	writeTask(c.cwd, { task_id: "t1", status: "completed", root_session_id: c.sid, parent_session_id: c.sid, child_session_id: "child-1", created_at: iso(T0 - 20 * MIN) }, [
		E.header("child-1", c.cwd, T0 - 20 * MIN),
		spendEntry(T0 - 10 * MIN, 2),
	]);
	c.office().tick({ shadow: false });
	const rows = c.rows();
	assert.equal(rows.length, 2);
	assert.deepEqual(rows.map((r) => [r.session_id, r.root_session_id, r.project_id, r.source]), [
		[c.sid, c.sid, `${c.sid}:g1`, "main"],
		["child-1", c.sid, `${c.sid}:g1`, "child"],
	]);
	const spend = c.store.spend({ projectId: `${c.sid}:g1` });
	assert.equal(spend.mainUsd, 1);
	assert.equal(spend.childUsd, 2);
});

test("(b) the second tick reads only the appended lines (stored offset)", (t) => {
	const c = setup(t);
	c.writeGoal({ id: "g1", objective: "offsets", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - HOUR), spendEntry(T0 - 30 * MIN, 1, { id: "aaaa0001" })]);
	const office = c.office();
	office.tick({});
	assert.equal(c.rows().length, 1);
	assert.equal(c.store.getOffset(c.file).offset, fs.statSync(c.file).size);
	// Rewrite the already-read line in place (same file, same size, different entry id): a re-read from 0 would add a row.
	fs.writeFileSync(c.file, fs.readFileSync(c.file, "utf8").replace("aaaa0001", "bbbb0002"));
	appendJsonl(c.file, [spendEntry(T0 - 20 * MIN, 0.5, { id: "cccc0003" })]);
	c.clock.advance(MIN);
	office.tick({});
	assert.deepEqual(c.rows().map((r) => r.id), [`${c.sid}:aaaa0001`, `${c.sid}:cccc0003`]);
	assert.equal(c.store.getOffset(c.file).offset, fs.statSync(c.file).size);
});

test("(c)-(f), (h): request at $10, estimate -> decision, 100% checkpoint, staged rule raise + independent audit, restart re-sends nothing", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "deliver the office", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 2 * HOUR), spendEntry(T0 - HOUR, 9.99)]);
	const job = { status: "running" };
	const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
	const office = c.office({ runner });
	const step = (entries) => {
		if (entries) appendJsonl(c.file, entries);
		c.clock.advance(MIN);
		const out = office.tick({ shadow: false });
		// The engine reports delivery after each tick; without it the durable outbox keeps the message pending.
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		return out;
	};

	assert.deepEqual(c.kinds(office.tick({}).messages), [], "$9.99 is below the estimate threshold");
	// (c) crossing $10 sends exactly one request, to the root session.
	let out = step([spendEntry(T0 - 50 * MIN, 0.02)]);
	assert.deepEqual(c.kinds(out.messages), ["budget-request"]);
	assert.equal(out.messages[0].sessionId, c.sid);
	assert.equal(out.messages[0].kind, "self-notice");
	assert.deepEqual(c.kinds(step().messages), []);

	// (d) the estimate block in the next reply is approved: revision 1.
	out = step([E.assistant({ ms: T0 - 40 * MIN, usage: usage(0), text: estimateBlock({ projectId: pid, revision: 0 }) })]);
	assert.deepEqual(c.kinds(out.messages), ["budget-decision"]);
	assert.equal(out.messages[0].details.decision, "approved");
	let project = c.store.getProject(pid);
	assert.equal(project.revision, 1);
	assert.equal(project.status, "approved");
	const approved = project.data.approvals[0].approvedUsd;
	assert.ok(Math.abs(approved - (10.01 + 8)) < 1e-9, `approved ${approved}`);

	// (e) spend past 100% -> one checkpoint (100 only), never repeated.
	out = step([spendEntry(T0 - 30 * MIN, 9)]);
	assert.deepEqual(c.kinds(out.messages), ["budget-checkpoint"]);
	assert.equal(out.messages[0].details.checkpoint, 100);
	assert.deepEqual(c.kinds(step().messages), []);

	// (f) a large change with progress is approved staged by rule in the same tick; the change review audit
	// starts independently and can never alter the decision.
	out = step([E.assistant({ ms: T0 - 20 * MIN, usage: usage(0), text: changeBlock({ projectId: pid, revision: 1 }) })]);
	assert.deepEqual(c.kinds(out.messages), ["budget-decision"]);
	assert.equal(out.messages[0].details.decision, "approved");
	assert.equal(out.messages[0].details.by, "rule");
	assert.equal(out.messages[0].details.staged, true);
	assert.equal(out.messages[0].details.nextCheckpoint, "integration done");
	assert.match(out.messages[0].content, /funds the work up to the next checkpoint "integration done"/);
	assert.equal(runner.starts.length, 1, "one audit runs");
	assert.equal(runner.starts[0].kind, "budget-audit");
	assert.ok(runner.starts[0].args.includes("--no-tools"));
	const auditId = runner.starts[0].jobId;
	project = c.store.getProject(pid);
	// Spend had already passed 1x when the change came in, so the one audit running is the tier-1 ladder audit.
	assert.deepEqual([project.data.audits.at(-1).tier, project.data.audits.at(-1).triggers], [1, ["ladder-budget"]]);
	assert.equal(project.status, "approved");
	assert.equal(project.data.pending, null);
	assert.equal(project.revision, 2);
	assert.equal(project.data.approvals.at(-1).staged, true);
	assert.equal(project.data.approvals.at(-1).nextCheckpoint, "integration done");
	const approvedAfterChange = project.data.approvals.at(-1).approvedUsd;
	// The adjusted p50 already includes the 19.01 spent: the stage funds 19.01 + 20 up to the next checkpoint.
	assert.ok(Math.abs(approvedAfterChange - 39.01) < 1e-9, `staged ${approvedAfterChange}`);
	assert.deepEqual(out.snapshot.projects.find((p) => p.id === pid).stage, { nextCheckpoint: "integration done" });

	const opinion = {
		v: 2,
		auditId,
		projectId: pid,
		assessment: "waste-likely",
		confidence: 0.8,
		criteriaStatus: "unknown",
		situation: "Rounds 3-9 reran the same QA pass after the integration was done.",
		criteria: [],
		counterevidence: "",
		decides: [{ who: "agent", what: "Whether to stop the full QA reruns." }],
		findings: [{ pattern: "repeated-qa-without-acceptance-gain", evidence: "rounds 3-9 rerun the same QA", explanation: "no new acceptance evidence was produced" }],
		advice: "Stop rerunning the full QA pass; verify only the two new failure paths.",
		allocationOpinion: { assessment: "revise", reason: "a cheaper path keeps every criterion" },
	};
	Object.assign(job, {
		status: "done",
		stdout: `${JSON.stringify({ type: "message_end", message: { role: "assistant", model: "gpt-6-astra", content: [{ type: "text", text: JSON.stringify(opinion) }], usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.4 } } } })}\n`,
	});
	out = step();
	assert.deepEqual(c.kinds(out.messages), ["budget-audit-opinion"], "the opinion is delivered, no decision follows");
	assert.match(out.messages[0].content, /not an instruction/);
	project = c.store.getProject(pid);
	assert.equal(project.status, "approved");
	assert.equal(project.data.approvals.at(-1).approvedUsd, approvedAfterChange, "an opinion never changes the approved budget");
	assert.equal(project.revision, 2, "an opinion never bumps the revision");
	assert.equal(runner.starts.length, 1, "no second audit while the caps hold");
	assert.equal(c.store.spend({ projectId: pid }).auditUsd, 0.4, "the audit's own cost is ledgered as audit usage");
	assert.equal(out.snapshot.owner, undefined, "there is no owner queue in the snapshot");
	assert.equal(out.snapshot.audits[0].assessment, "waste-likely");
	assert.deepEqual(out.snapshot.projects.find((p) => p.id === pid).stage, { nextCheckpoint: "integration done" });

	// A leftover decide file from an older dashboard has no effect and is deleted.
	fs.mkdirSync(c.paths.health.budgetCommandsDir, { recursive: true });
	const leftover = path.join(c.paths.health.budgetCommandsDir, `${c.clock.now()}-olddec.json`);
	fs.writeFileSync(leftover, JSON.stringify({ kind: "decide", projectId: pid, requestId: "chg-1", approve: true }));
	out = step();
	assert.deepEqual(c.kinds(out.messages), []);
	assert.equal(fs.existsSync(leftover), false, "the retired decide file is removed");
	assert.equal(c.store.getProject(pid).status, "approved");

	// (h) restart: a new office on the same db re-sends nothing and starts no audit.
	const restarted = c.office({ runner: createFakeRunner() });
	c.clock.advance(MIN);
	assert.deepEqual(restarted.tick({}).messages, []);
	c.clock.advance(MIN);
	assert.deepEqual(restarted.tick({}).messages, []);
});

test("(g) shadow: no messages, no audits, project state unchanged, snapshot written", (t) => {
	const c = setup(t);
	c.writeGoal({ id: "g1", objective: "shadow goal", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - HOUR), spendEntry(T0 - 30 * MIN, 12)]);
	const runner = createFakeRunner();
	const out = c.office({ runner }).tick({ shadow: true });
	assert.deepEqual(out.messages, []);
	assert.equal(runner.starts.length, 0);
	const snapshot = JSON.parse(fs.readFileSync(c.paths.health.budgetSnapshotFile, "utf8"));
	assert.equal(snapshot.v, 1);
	assert.equal(snapshot.projects[0].id, `${c.sid}:g1`);
	assert.equal(snapshot.projects[0].spentUsd, 12);
	assert.equal(c.store.getProject(`${c.sid}:g1`).status, "tracking", "a shadow tick persists no lifecycle change");
	assert.ok(out.events.some((e) => e.kind === "would-action" && e.data.actionKind === "budget-request"));
});

test("(i) a failed poll with a fresh updatedAt adds no quota sample and shows the window as unknown", (t) => {
	const c = setup(t);
	fs.mkdirSync(path.dirname(c.paths.subscriptionUsageFile), { recursive: true });
	fs.writeFileSync(c.paths.subscriptionUsageFile, JSON.stringify({
		accounts: {
			"anthropic-subscription/default": {
				plan: "max",
				updatedAt: T0,
				nextAt: T0 + MIN,
				error: "http-500",
				windows: [{ id: "claude:7d", label: "7d", windowMinutes: 10080, usedPercent: 40, resetsAt: iso(T0 + 48 * HOUR) }],
			},
		},
	}));
	const out = c.office().tick({});
	assert.equal(c.db.prepare("SELECT COUNT(*) AS n FROM quota_samples").get().n, 0);
	const w = out.snapshot.treasury.windows[0];
	assert.equal(w.state, "unknown");
	assert.equal(w.stale, true);
	assert.equal(w.error, "http-500");
	assert.equal(w.usedPercent, 40, "the stale reading is still shown");
	assert.equal(out.snapshot.treasury.state, "unknown");
});

test("(j) a child keeps charging the goal that spawned it after a replacement, also after a restart re-read from offset 0", (t) => {
	const c = setup(t);
	const A = `${c.sid}:gA`;
	const B = `${c.sid}:gB`;
	const t0 = T0 - 2 * HOUR;
	const t1 = T0 - HOUR;
	const t2 = T0 - 30 * MIN;
	c.writeGoal({ id: "gA", objective: "goal A", createdAt: secs(t0 - HOUR), updatedAt: secs(t0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, t0 - HOUR), spendEntry(t0 - 10 * MIN, 1)]);
	const childFile = writeTask(c.cwd, { task_id: "tA", status: "running", root_session_id: c.sid, parent_session_id: c.sid, child_session_id: "child-a", created_at: iso(t0) }, [
		E.header("child-a", c.cwd, t0),
		spendEntry(t0 + 5 * MIN, 2),
	]);
	c.clock.set(t0 + MIN);
	c.office().tick({});
	assert.equal(c.store.spend({ projectId: A }).costUsd, 3);

	// t1: goal B replaces A (the goal file now holds only B). t2 > t1: the child records $5, main records $1.
	c.writeGoal({ id: "gB", objective: "goal B", createdAt: secs(t1), updatedAt: secs(t1) });
	appendJsonl(childFile, [spendEntry(t2, 5)]);
	appendJsonl(c.file, [spendEntry(t2, 1)]);
	c.clock.set(T0);
	const office = c.office();
	office.tick({});
	assert.equal(c.store.spend({ projectId: A }).costUsd, 8, "A gains the child's $5");
	assert.equal(c.store.spend({ projectId: B }).costUsd, 1, "B only has its own main-session spend");
	assert.equal(c.store.spend({ projectId: B }).childUsd, 0);
	const before = c.rows().map((r) => [r.id, r.project_id]);

	// Restart, re-ingesting everything from offset 0.
	c.db.exec("DELETE FROM ingest_offsets");
	c.clock.advance(MIN);
	c.office().tick({});
	assert.deepEqual(c.rows().map((r) => [r.id, r.project_id]), before, "same attribution, no duplicate rows");
	assert.equal(c.store.spend({ projectId: A }).costUsd, 8);
	assert.equal(c.store.spend({ projectId: B }).costUsd, 1);
});

test("an empty byModel takes the root session's latest model, so capacity is never checked against 0%", (t) => {
	const c = setup(t);
	// Only the capacity gate can deny for a window (off by default).
	c.config.budget.capacityGate = true;
	const pid = `${c.sid}:g1`;
	const account = "anthropic-subscription/default";
	const window = { id: "claude:7d", label: "7d", windowMinutes: 10080 };
	const resetsAtMs = T0 + 2 * HOUR;
	// A calibrated window: 12 readings 20 min apart, +3% each, with $1 of other-session spend in every interval => 3 %/USD.
	const samples = [];
	const calib = [];
	for (let i = 0; i < 12; i++) {
		const ms = T0 - (11 - i) * 20 * MIN;
		samples.push({ account, windowId: window.id, updatedMs: ms, usedPercent: 10 + 3 * i, resetsAtMs, windowMinutes: 10080 });
		if (i < 11) calib.push({ id: `calib:${i}`, ms: ms + MIN, sessionId: "calib", rootSessionId: "calib", source: "main", provider: "anthropic-subscription", model: "claude-opus-5-5", cost: 1, costStatus: "reported" });
	}
	c.store.insertQuotaSamples(samples);
	c.store.insertUsage(calib);
	fs.mkdirSync(path.dirname(c.paths.subscriptionUsageFile), { recursive: true });
	fs.writeFileSync(c.paths.subscriptionUsageFile, JSON.stringify({
		accounts: { [account]: { plan: "max", updatedAt: T0, nextAt: T0 + MIN, windows: [{ ...window, usedPercent: 43, resetsAt: iso(resetsAtMs) }] } },
	}));
	// The project's own usage has no reported cost: spend 0, byModel {}.
	const noCost = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 };
	c.writeGoal({ id: "g1", objective: "capacity", createdAt: secs(T0 - 3 * HOUR), updatedAt: secs(T0 - 3 * HOUR) });
	writeJsonl(c.file, [
		E.header(c.sid, c.cwd, T0 - 3 * HOUR),
		E.assistant({ ms: T0 - 2 * HOUR, usage: noCost, text: "step" }),
		E.assistant({ ms: T0 - HOUR, usage: noCost, text: estimateBlock({ projectId: pid, revision: 0 }) }),
	]);
	const out = c.office().tick({});
	const w = out.snapshot.treasury.windows[0];
	assert.equal(w.calibrated, true);
	assert.equal(w.state, "ok");
	assert.equal(c.store.spend({ projectId: pid }).costUsd, 0);
	// reserve $8 x share 1 x 3 %/USD = 24% of the window, over the 8.8% auto band: the treasury denies by rule
	// (an empty mix would have read 0% and approved, so the latest model really was used).
	assert.deepEqual(c.kinds(out.messages), ["budget-decision"]);
	assert.equal(out.messages[0].details.decision, "denied");
	assert.equal(out.messages[0].details.by, "rule");
	assert.equal(out.messages[0].details.reason, "insufficient-capacity");
	const project = c.store.getProject(pid);
	assert.equal(project.status, "requested");
	assert.equal(project.data.approvals.length, 0);
	assert.equal(project.data.pending, null);
	assert.equal(project.revision, 0);
	assert.equal(out.snapshot.owner, undefined, "there is no owner queue in the snapshot");
});

test("(qa) a replaced transcript (new file identity) is re-read from 0 without duplicating usage rows", (t) => {
	const c = setup(t);
	c.writeGoal({ id: "g1", objective: "identity", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - HOUR), spendEntry(T0 - 40 * MIN, 1, { id: "dddd0001" }), spendEntry(T0 - 30 * MIN, 2, { id: "dddd0002" })]);
	const office = c.office();
	office.tick({});
	const first = c.store.getOffset(c.file);
	assert.equal(c.rows().length, 2);
	// Replace the file: write a new file and rename it over the old one (new identity), with one extra line.
	const tmp = `${c.file}.new`;
	fs.copyFileSync(c.file, tmp);
	appendJsonl(tmp, [spendEntry(T0 - 20 * MIN, 4, { id: "dddd0003" })]);
	fs.renameSync(tmp, c.file);
	c.clock.advance(MIN);
	office.tick({});
	const second = c.store.getOffset(c.file);
	assert.notEqual(second.identity, first.identity);
	assert.equal(second.offset, fs.statSync(c.file).size);
	assert.deepEqual(c.rows().map((r) => r.id), [`${c.sid}:dddd0001`, `${c.sid}:dddd0002`, `${c.sid}:dddd0003`]);
	assert.equal(c.store.spend({ projectId: `${c.sid}:g1` }).costUsd, 7);
});

test("(k) a byte cap smaller than every line still reads whole lines and stores offsets on line boundaries", (t) => {
	const c = setup(t);
	c.config.budget.ingestBytesPerTick = 40;
	c.writeGoal({ id: "g1", objective: "long lines", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [
		E.header(c.sid, c.cwd, T0 - HOUR),
		spendEntry(T0 - 50 * MIN, 1, { id: "eeee0001" }),
		spendEntry(T0 - 40 * MIN, 2, { id: "eeee0002" }),
		spendEntry(T0 - 30 * MIN, 3, { id: "eeee0003" }),
	]);
	const raw = fs.readFileSync(c.file);
	const boundaries = new Set([0]);
	for (let i = 0; i < raw.length; i++) if (raw[i] === 0x0a) boundaries.add(i + 1);
	const lines = raw.toString("utf8").split("\n").filter(Boolean);
	assert.ok(lines.length === 4 && lines.every((line) => Buffer.byteLength(line) > 40), "every line is longer than the cap");
	const office = c.office();
	for (let run = 0; run < 10 && c.rows().length < 3; run++) {
		office.tick({});
		const offset = c.store.getOffset(c.file).offset;
		assert.ok(boundaries.has(offset), `run ${run + 1} stored offset ${offset} inside a line`);
		c.clock.advance(MIN);
	}
	assert.deepEqual(c.rows().map((r) => r.id), [`${c.sid}:eeee0001`, `${c.sid}:eeee0002`, `${c.sid}:eeee0003`]);
	assert.equal(c.store.getOffset(c.file).offset, raw.length);
});

test("(l) an unterminated line longer than the cap waits for its newline before it is consumed", (t) => {
	const c = setup(t);
	c.config.budget.ingestBytesPerTick = 40;
	c.writeGoal({ id: "g1", objective: "torn line", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - HOUR)]);
	const office = c.office();
	office.tick({});
	const afterHeader = c.store.getOffset(c.file).offset;
	assert.equal(afterHeader, fs.statSync(c.file).size);
	const line = JSON.stringify(spendEntry(T0 - 30 * MIN, 1, { id: "ffff0001" }));
	assert.ok(line.length > 40);
	fs.appendFileSync(c.file, line);
	c.clock.advance(MIN);
	office.tick({});
	assert.equal(c.rows().length, 0);
	assert.equal(c.store.getOffset(c.file).offset, afterHeader, "the offset never moves into the unfinished line");
	c.clock.advance(MIN);
	office.tick({});
	assert.equal(c.rows().length, 0);
	assert.equal(c.store.getOffset(c.file).offset, afterHeader);
	fs.appendFileSync(c.file, "\n");
	c.clock.advance(MIN);
	office.tick({});
	assert.deepEqual(c.rows().map((r) => r.id), [`${c.sid}:ffff0001`]);
	assert.equal(c.store.getOffset(c.file).offset, fs.statSync(c.file).size);
});


test("(m) a completed goal inside closeGrace starts no audit; an active goal does", (t) => {
	// After the last round (T0 - 10 h): main-session rounds after completion are new work and count for no project.
	const completedMs = T0 - 9 * HOUR;
	const transcript = (c) => {
		const entries = [E.header(c.sid, c.cwd, T0 - 20 * HOUR)];
		// 11 numbered rounds: past the ladder's first step (10) with no approved budget.
		for (let i = 1; i <= 11; i++) entries.push(E.assistant({ ms: T0 - (21 - i) * HOUR, text: `QA round ${i} finished`, usage: usage(40 / 7) }));
		return entries;
	};

	// A goal completed 9 h ago: still inside the 24 h closeGrace, 11 numbered rounds and $40 spent.
	const done = setup(t);
	const donePid = `${done.sid}:g1`;
	done.writeGoal({ id: "g1", objective: "finished work", status: "completed", completedAt: secs(completedMs), createdAt: secs(T0 - 22 * HOUR), updatedAt: secs(completedMs) });
	writeJsonl(done.file, transcript(done));
	const doneRunner = createFakeRunner();
	const doneOffice = done.office({ runner: doneRunner });
	for (let i = 0; i < 3; i++) {
		doneOffice.tick({ shadow: false });
		done.clock.advance(MIN);
	}
	assert.equal(doneRunner.starts.length, 0, "a completed goal's heavy trigger starts nothing");
	const doneEvents = done.store.events({ projectId: donePid, limit: 200 });
	assert.ok(doneEvents.some((e) => e.kind === "trigger" && e.data.kind === "rounds" && e.data.heavy === true), "the heavy trigger really fires");
	const skipped = doneEvents.filter((e) => e.kind === "audit-skipped");
	assert.equal(skipped.length, 1, "one skip event across three ticks");
	assert.equal(skipped[0].data.reason, "goal-not-active");

	// Same rounds and spend, but the goal is active: exactly one audit starts.
	const active = setup(t);
	active.writeGoal({ id: "g1", objective: "work in progress", createdAt: secs(T0 - 22 * HOUR), updatedAt: secs(T0 - 22 * HOUR) });
	writeJsonl(active.file, transcript(active));
	const activeRunner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const activeOffice = active.office({ runner: activeRunner });
	for (let i = 0; i < 3; i++) {
		activeOffice.tick({ shadow: false });
		active.clock.advance(MIN);
	}
	assert.equal(activeRunner.starts.length, 1, "the active goal gets one audit");
	assert.equal(activeRunner.starts[0].kind, "budget-audit");
	assert.equal(active.store.events({ projectId: `${active.sid}:g1`, limit: 100 }).filter((e) => e.kind === "audit-skipped").length, 0);
});

test("(o) a deleted goal file makes the project's goal missing: no later audit starts", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "vanishing goal", createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 14 * HOUR) });
	const entries = [E.header(c.sid, c.cwd, T0 - 20 * HOUR)];
	for (let i = 1; i <= 11; i++) entries.push(E.assistant({ ms: T0 - (21 - i) * HOUR, text: `QA round ${i} finished`, usage: usage(40 / 7) }));
	writeJsonl(c.file, entries);
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner });
	office.tick({ shadow: false });
	const startedBefore = c.store.events({ projectId: pid, limit: 200 }).filter((e) => e.kind === "audit-started").length;
	assert.equal(runner.starts.length, startedBefore);
	fs.rmSync(path.join(c.dir, "extensions", "goal", `${c.sid}.json`));
	let out = null;
	for (let i = 0; i < 3; i++) {
		c.clock.advance(MIN);
		out = office.tick({ shadow: false });
	}
	assert.equal(runner.starts.length, startedBefore, "no audit starts after the goal record disappears");
	assert.equal(c.store.events({ projectId: pid, limit: 200 }).filter((e) => e.kind === "audit-started").length, startedBefore);
	assert.equal(c.store.getProject(pid).data.goalStatus, "missing");
	assert.equal(out.events.filter((e) => e.projectId === pid && e.kind === "audit-started").length, 0);
});

test("(q) a session that left the backfill window is no longer in progress: no audit even with its goal file gone", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "aging goal", createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 14 * HOUR) });
	const entries = [E.header(c.sid, c.cwd, T0 - 20 * HOUR)];
	for (let i = 1; i <= 11; i++) entries.push(E.assistant({ ms: T0 - (21 - i) * HOUR, text: `QA round ${i} finished`, usage: usage(40 / 7) }));
	writeJsonl(c.file, entries);
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner });
	office.tick({ shadow: false });
	const startedBefore = runner.starts.length;
	// The transcript ages out of the backfill window and the goal file is removed: ingest no longer sees the session.
	const old = (T0 - (c.config.budget.backfillDays + 1) * 24 * HOUR) / 1000;
	fs.utimesSync(c.file, old, old);
	fs.rmSync(path.join(c.dir, "extensions", "goal", `${c.sid}.json`));
	for (let i = 0; i < 3; i++) {
		c.clock.advance(MIN);
		office.tick({ shadow: false });
	}
	assert.equal(runner.starts.length, startedBefore, "an unseen goal never opens an audit");
	const events = c.store.events({ projectId: pid, limit: 200 });
	assert.equal(events.filter((e) => e.kind === "audit-started").length, startedBefore);
});

test("(p) a cancelled goal's heavy trigger records one audit-skipped and starts no audit", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "cancelled work", status: "cancelled", completedAt: secs(T0 - 9 * HOUR), createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 9 * HOUR) });
	const entries = [E.header(c.sid, c.cwd, T0 - 20 * HOUR)];
	for (let i = 1; i <= 11; i++) entries.push(E.assistant({ ms: T0 - (21 - i) * HOUR, text: `QA round ${i} finished`, usage: usage(40 / 7) }));
	writeJsonl(c.file, entries);
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner });
	for (let i = 0; i < 3; i++) {
		office.tick({ shadow: false });
		c.clock.advance(MIN);
	}
	assert.equal(runner.starts.length, 0, "a cancelled goal gets no audit even though it closes in the trigger tick");
	const events = c.store.events({ projectId: pid, limit: 200 });
	const skipped = events.filter((e) => e.kind === "audit-skipped" && e.data.reason === "goal-not-active");
	assert.equal(skipped.length, 1, "one skip event across three ticks");
	assert.ok(events.some((e) => e.kind === "trigger" && e.data.kind === "rounds" && e.data.heavy === true), "the heavy trigger really fires");
	assert.equal(c.store.getProject(pid).status, "closed");
});

test("(r) a light rounds crossing keeps its first tick time in the snapshot", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "rounds in the snapshot", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	const entries = [E.header(c.sid, c.cwd, T0 - 2 * HOUR)];
	for (let i = 1; i <= 3; i++) entries.push(E.assistant({ ms: T0 - (4 - i) * 30 * MIN, usage: usage(1), text: `QA round ${i} finished` }));
	writeJsonl(c.file, entries);
	const office = c.office();
	const first = office.tick({}).snapshot.projects.find((p) => p.id === pid);
	const entry = first.triggers.find((t) => t.kind === "rounds");
	assert.equal(entry.heavy, false);
	assert.equal(entry.firstMs, T0);
	assert.equal(first.auditDeferred, null);
	c.clock.advance(MIN);
	const second = office.tick({}).snapshot.projects.find((p) => p.id === pid);
	assert.equal(second.triggers.find((t) => t.kind === "rounds").firstMs, T0, "the first sighting never moves");
});

test("(s) no logged-in model defers an audit visibly; a later audit clears the deferral", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "heavy rounds without a model", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	const entries = [E.header(c.sid, c.cwd, T0 - 2 * HOUR)];
	for (let i = 1; i <= 11; i++) entries.push(E.assistant({ ms: T0 - (12 - i) * 10 * MIN, usage: usage(2), text: `QA round ${i} finished` }));
	writeJsonl(c.file, entries);
	const loggedIn = [];
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner, loggedIn });
	office.tick({});
	c.clock.advance(MIN);
	let row = office.tick({}).snapshot.projects.find((p) => p.id === pid);
	const roundsTrigger = row.triggers.find((t) => t.kind === "rounds");
	assert.equal(roundsTrigger.heavy, true);
	assert.equal(roundsTrigger.firstMs, T0);
	assert.match(roundsTrigger.detail, /11 numbered rounds/);
	assert.deepEqual(row.auditDeferred, { ms: T0 + MIN, reason: "no-model" });
	assert.equal(c.store.getProject(pid).data.auditDeferredReason, "no-model");
	assert.equal(runner.starts.length, 0);
	loggedIn.push("anthropic-subscription");
	c.clock.advance(MIN);
	row = office.tick({}).snapshot.projects.find((p) => p.id === pid);
	assert.equal(runner.starts.length, 1, "the provider is available now");
	assert.equal(row.lastAudit.status, "running");
	assert.equal(row.auditDeferred, null, "a later audit clears the deferral");
});

test("(t) a large change with no capable model is still decided by rule and the audit is deferred (no-model)", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "no auditor available", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 2 * HOUR), spendEntry(T0 - HOUR, 12)]);
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner, loggedIn: [] });
	const step = (entries) => {
		if (entries) appendJsonl(c.file, entries);
		c.clock.advance(MIN);
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		return out;
	};

	let out = step();
	assert.deepEqual(c.kinds(out.messages), ["budget-request"]);
	out = step([E.assistant({ ms: T0 - 50 * MIN, usage: usage(0), text: estimateBlock({ projectId: pid, revision: 0 }) })]);
	assert.equal(out.messages[0].details.decision, "approved");

	out = step([E.assistant({ ms: T0 - 40 * MIN, usage: usage(0), text: changeBlock({ projectId: pid, revision: 1 }) })]);
	assert.deepEqual(c.kinds(out.messages), ["budget-decision"], "the raise is decided in this same tick");
	assert.equal(out.messages[0].details.decision, "approved");
	assert.equal(out.messages[0].details.by, "rule");
	assert.equal(out.messages[0].details.staged, true);
	assert.equal(out.messages[0].details.nextCheckpoint, "integration done");
	assert.equal(runner.starts.length, 0, "no audit runs without a capable model");
	const events = c.store.events({ projectId: pid, limit: 100 });
	assert.ok(events.some((e) => e.kind === "audit-deferred" && e.data.reason === "no-model"));
	assert.equal(events.filter((e) => e.kind === "audit-started").length, 0);
	const project = c.store.getProject(pid);
	assert.equal(project.status, "approved");
	assert.equal(project.data.pending, null);
	assert.equal(project.revision, 2);
	assert.equal(project.data.approvals.at(-1).staged, true);
	assert.ok(Math.abs(project.data.approvals.at(-1).approvedUsd - 32) < 1e-9, "the adjusted p50: 12 spent + 20 remaining median");
	assert.deepEqual(out.snapshot.projects.find((p) => p.id === pid).stage, { nextCheckpoint: "integration done" });
	assert.deepEqual(out.snapshot.projects.find((p) => p.id === pid).auditDeferred.reason, "no-model");
});

test("(n) the snapshot reports backfill progress until every byte of the window is read", (t) => {
	const c = setup(t);
	c.config.budget.ingestBytesPerTick = 1;
	c.writeGoal({ id: "g1", objective: "progress", createdAt: secs(T0 - HOUR), updatedAt: secs(T0 - HOUR) });
	writeJsonl(c.file, [
		E.header(c.sid, c.cwd, T0 - HOUR),
		spendEntry(T0 - 50 * MIN, 1, { id: "abab0001" }),
		spendEntry(T0 - 40 * MIN, 2, { id: "abab0002" }),
		spendEntry(T0 - 30 * MIN, 3, { id: "abab0003" }),
	]);
	const childFile = writeTask(c.cwd, { task_id: "t1", status: "completed", root_session_id: c.sid, parent_session_id: c.sid, child_session_id: "child-1", created_at: iso(T0 - 20 * MIN) }, [
		E.header("child-1", c.cwd, T0 - 20 * MIN),
		spendEntry(T0 - 10 * MIN, 1, { id: "abab0004" }),
	]);
	const total = fs.statSync(c.file).size + fs.statSync(childFile).size;
	const office = c.office();
	let out = office.tick({});
	assert.equal(out.snapshot.ingest.totalBytes, total);
	assert.equal(out.snapshot.ingest.files, 2);
	assert.ok(out.snapshot.ingest.pendingBytes > 0, "a 1-byte cap cannot finish the window in one tick");
	for (let i = 0; i < 40 && out.snapshot.ingest.pendingBytes > 0; i++) {
		c.clock.advance(MIN);
		out = office.tick({});
	}
	assert.equal(out.snapshot.ingest.pendingBytes, 0);
	assert.equal(out.snapshot.ingest.pendingFiles, 0);
	assert.equal(out.snapshot.ingest.totalBytes, total);
	assert.equal(out.snapshot.ingest.updatedMs, c.clock.now());
});

// The 01a1ffcb shape: the agent's own criterion (a reviewer approval) never passes and no budget was approved, so the
// review rounds climb the ladder; the bundle shows the auditor the request, the criterion, the verdicts and the PR.
function reviewLoop(c, { from = 19, count = 11 } = {}) {
	c.writeGoal({ id: "g1", objective: "criterion 1: a plan-reviewer unconditional approval receipt exists", createdAt: secs(T0 - 30 * HOUR), updatedAt: secs(T0 - 30 * HOUR) });
	const verdict = (ms, round) => ({
		type: "custom_message", customType: "omo-senpi:wake", id: `wake${round}`, timestamp: iso(ms),
		content: `task completion name:plan-review-r${round} id:st_${round} agent:plan-reviewer(chatgpt-subscription/gpt-6.2-astra) status:completed\nresult:"**[REJECT]** round ${round} edge case in the ledger"`,
		details: { producerDetails: [{ customType: "senpi-task.completion", details: [{ name: `plan-review-r${round}`, agent_type: "plan-reviewer", model: "chatgpt-subscription/gpt-6.2-astra", status: "completed" }] }] },
	});
	const spawn = (ms, round) => E.assistant({ ms, usage: usage(3), calls: [{ id: `call${round}`, name: "task", args: { subagent_type: "plan-reviewer", name: `plan-review-r${round}`, task_summary: `Plan review r${round}: ledger fixes` } }] });
	const entries = [
		E.header(c.sid, c.cwd, T0 - 30 * HOUR),
		E.user("세션별로 토큰사용량을 표시하자. plan approval 은 이 자리에서 모두 허가하니 더이상 질문하지 말고 바로 진행하라", T0 - 30 * HOUR),
		spendEntry(T0 - 29 * HOUR, 2),
		E.toolResult("pr", T0 - 28 * HOUR, { name: "eval", text: "pr 0 https://github.com/yjacket/omo-health/pull/21 | commits 44" }),
	];
	for (let i = 0; i < count; i++) entries.push(spawn(T0 - 27 * HOUR + i * 30 * MIN, from + i), verdict(T0 - 27 * HOUR + i * 30 * MIN + MIN, from + i));
	writeJsonl(c.file, entries);
}

function ticks(office, c, n = 3) {
	let out = null;
	for (let i = 0; i < n; i++) {
		out = office.tick({ shadow: false });
		c.clock.advance(MIN);
	}
	return out;
}

/** A schema-valid auditor answer for one audit (src/budget/audit.mjs validateOpinion): waste-likely or justified. */
function opinionResult(auditId, projectId, assessment) {
	const waste = assessment === "waste-likely";
	return { opinionText: JSON.stringify({
		v: 2, auditId, projectId, assessment, confidence: 0.8, criteriaStatus: "unknown",
		situation: waste ? "The review rounds reran the same pass without new acceptance evidence." : "Each round closed a defect the previous one found.",
		criteria: [], counterevidence: "", decides: [{ who: "agent", what: "Whether to keep the loop going." }],
		findings: waste ? [{ pattern: "repeated-qa-without-acceptance-gain", evidence: "41 review rounds", explanation: "no new acceptance evidence" }] : [],
		advice: waste ? "Stop rerunning the full review and take the open question to the owner." : "Keep going; the rounds are closing real defects in the ledger.",
		allocationOpinion: { assessment: waste ? "revise" : "support", reason: "judged from the recorded rounds" },
	}) };
}

/** 41 review rounds without a budget: the auditor looks, then answers `assessment`. Every message is acknowledged. */
function runaway(c, assessment) {
	reviewLoop(c, { count: 41 });
	const job = { status: "running" };
	const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
	const office = c.office({ runner });
	const outs = [];
	const tick = () => {
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		outs.push(out);
		c.clock.advance(MIN);
		return out;
	};
	tick();
	tick();
	const audit = c.store.getProject(`${c.sid}:g1`).data.audits?.at(-1);
	const beforeOpinion = outs.flatMap((o) => o.messages);
	if (audit) Object.assign(job, { status: "done", result: opinionResult(audit.auditId, `${c.sid}:g1`, assessment) });
	tick();
	tick();
	return { office, runner, outs, audit, beforeOpinion };
}

test("(r) past 10 review rounds without a budget, the first audit.lanes model audits once at step 1 (medium, neutral, step-1 evidence)", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	reviewLoop(c);
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	ticks(c.office({ runner, loggedIn: ["chatgpt-subscription", "anthropic-subscription"] }), c);
	assert.equal(runner.starts.length, 1, "one audit, not one per tick");
	const args = runner.starts[0].args;
	assert.equal(args[args.indexOf("--model") + 1], "anthropic-subscription/claude-fable-5-2:medium", "ultrabrain's model at step 1 effort, its lane level replaced");
	for (const flag of ["--no-tools", "--no-session"]) assert.ok(args.includes(flag), `the auditor stays tool-less (${flag})`);
	const audit = c.store.getProject(pid).data.audits.at(-1);
	assert.deepEqual([audit.tier, audit.ladder.basis, audit.digest], [1, "rounds", "no-model"]);
	const bundle = fs.readFileSync(args.find((a) => a.startsWith("@")).slice(1), "utf8");
	for (const part of ["plan approval 은 이 자리에서 모두 허가하니", "plan-reviewer unconditional approval receipt", "**[REJECT]** round 29 edge case", "11 reviewer spawns", "## Stance (review step 1 of 3)", "Stance for this review: neutral.", "## Ladder"]) {
		assert.ok(bundle.includes(part), `bundle misses ${part}`);
	}
	assert.ok(!bundle.includes("## Pull request and CI") && !bundle.includes("## Subagent tasks"), "step 1 reads no PR/CI or subagent evidence");
	assert.deepEqual(c.store.rounds(pid).map((r) => r.round), Array.from({ length: 11 }, (_, i) => 19 + i), "\"Plan review r19\" counts as round 19");
});

test("(r2) the quick lane summarizes the raw evidence first; the auditor reads the summary, not the raw verdicts", (t) => {
	const c = setup(t);
	reviewLoop(c);
	fs.mkdirSync(path.dirname(c.paths.authFile), { recursive: true });
	fs.writeFileSync(c.paths.authFile, JSON.stringify({ opengateway: { type: "api" }, "anthropic-subscription": { type: "oauth" } }));
	fs.writeFileSync(c.paths.omoJsonc, JSON.stringify({ "[native]": { categories: { quick: { models: ["opengateway/deepseek/deepseek-v4.1-flash:low"] }, ultrabrain: { models: ["anthropic-subscription/claude-fable-5-2"] } } } }));
	const runner = createFakeRunner({ outcomes: {
		"budget-digest": { status: "done", result: { opinionText: "DIGEST: 11 rejections, all ledger edge cases", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01 } } },
		"budget-audit": { status: "running" },
	} });
	const office = c.office({ runner });
	// Tick 1 registers the project; tick 2 opens the audit with its digest.
	ticks(office, c, 2);
	assert.deepEqual(runner.starts.map((s) => s.kind), ["budget-digest"], "the digest runs first");
	const digestArgs = runner.starts[0].args;
	assert.equal(digestArgs[digestArgs.indexOf("--model") + 1], "opengateway/deepseek/deepseek-v4.1-flash:low");
	assert.ok(digestArgs.includes("--no-tools"));
	assert.match(fs.readFileSync(digestArgs.find((a) => a.startsWith("@")).slice(1), "utf8"), /\*\*\[REJECT\]\*\* round 29/);
	ticks(office, c, 1);
	assert.deepEqual(runner.starts.map((s) => s.kind), ["budget-digest", "budget-audit"]);
	const bundle = fs.readFileSync(runner.starts[1].args.find((a) => a.startsWith("@")).slice(1), "utf8");
	assert.ok(bundle.includes("DIGEST: 11 rejections, all ledger edge cases"));
	assert.ok(!bundle.includes("## Reviewer runs"), "the raw verdicts stay with the digest");
	assert.ok(bundle.includes("plan approval 은 이 자리에서"), "owner requests stay verbatim");
	assert.equal(c.store.getProject(`${c.sid}:g1`).data.audits.at(-1).digest, "done");
	assert.equal(c.db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE source = 'audit'").get().n, 1, "the digest's own cost is on the ledger");
});

test("(r3) past 40 review rounds the auditor looks first; only its waste-likely opinion asks the session once to call the owner, and D26 raises a human-needed finding", (t) => {
	const c = setup(t);
	const { runner, outs, audit, beforeOpinion } = runaway(c, "waste-likely");
	assert.deepEqual(beforeOpinion.filter((m) => m.details.actionKind === "budget-owner-call"), [], "rounds alone call no one");
	assert.equal(runner.starts.length, 1, "the auditor looks once");
	assert.deepEqual([audit.tier, audit.step, audit.ladder.tier, audit.ladder.basis], [4, 3, 4, "rounds"], "past the last tier the tier-4 audit runs at the top effort");
	const calls = outs.flatMap((o) => o.messages).filter((m) => m.details.actionKind === "budget-owner-call");
	assert.equal(calls.length, 1, "one owner call");
	assert.match(calls[0].content, /ask the owner with the question tool/);
	assert.match(calls[0].content, /waste-likely \(repeated-qa-without-acceptance-gain\)/);
	assert.match(calls[0].content, /41 review rounds/);
	const row = outs.at(-1).snapshot.projects.find((p) => p.id === `${c.sid}:g1`);
	assert.equal(row.ownerCall.rounds, 41);
	assert.equal(detectBudget({ budget: outs.at(-1).snapshot }).filter((f) => f.kind === "owner-call").length, 1);
});

test("(r3b) past 40 review rounds a justified opinion calls no one: the loop is doing real work", (t) => {
	const c = setup(t);
	const { runner, outs } = runaway(c, "justified");
	assert.equal(runner.starts.length, 1);
	const kinds = outs.flatMap((o) => c.kinds(o.messages));
	assert.ok(kinds.includes("budget-audit-opinion"), "the opinion is delivered");
	assert.equal(kinds.includes("budget-owner-call"), false);
	assert.equal(outs.at(-1).snapshot.projects.find((p) => p.id === `${c.sid}:g1`).ownerCall, null);
	assert.deepEqual(detectBudget({ budget: outs.at(-1).snapshot }).filter((f) => f.kind === "owner-call"), []);
});

/** A review loop whose auditor answers each audit in turn; `grow(count)` rewrites the session with `count` rounds. */
function ladderRun(c) {
	const pid = `${c.sid}:g1`;
	const job = { status: "running" };
	const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
	const office = c.office({ runner });
	const messages = [];
	const tick = () => {
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		messages.push(...out.messages);
		c.clock.advance(MIN);
		return out;
	};
	const audits = () => c.store.getProject(pid).data.audits ?? [];
	const answer = (assessment) => {
		Object.assign(job, { status: "done", result: opinionResult(audits().at(-1).auditId, pid, assessment) });
		tick();
		tick();
		job.status = "running";
	};
	const ownerCalls = () => messages.filter((m) => m.details.actionKind === "budget-owner-call");
	return { pid, runner, tick, audits, answer, ownerCalls, grow: (count) => reviewLoop(c, { count }) };
}

// Review H1 on PR #61: a waste-likely opinion from tier 1 must not call the owner when the work later passes tier 4;
// only the tier-4 audit's own opinion may.
for (const assessment of ["waste-likely", "justified"]) {
	test(`(r8) an earlier tier's waste-likely opinion calls no one past tier 4; the tier-4 audit decides (${assessment})`, (t) => {
		const c = setup(t);
		reviewLoop(c);
		const run = ladderRun(c);
		run.tick();
		run.tick();
		assert.deepEqual(run.audits().map((a) => [a.tier, a.status]), [[1, "running"]], "11 rounds: the tier-1 look");
		run.answer("waste-likely");
		assert.equal(run.audits()[0].opinion.assessment, "waste-likely");
		run.grow(41);
		run.tick();
		run.tick();
		assert.deepEqual(run.ownerCalls(), [], "no owner call while the tier-4 audit has not answered");
		assert.deepEqual(run.audits().map((a) => [a.tier, a.status]), [[1, "done"], [4, "running"]], "41 rounds: the tier-4 look");
		run.answer(assessment);
		assert.equal(run.ownerCalls().length, assessment === "waste-likely" ? 1 : 0);
		assert.equal(run.runner.starts.length, 2);
	});
}

// Review M1 on PR #61: after a justified tier-4 opinion the ladder looks again once the work has doubled past it, so a
// runaway that starts later is still caught; short of that, nothing new starts.
test("(r9) past a justified tier-4 opinion the auditor looks again once the rounds double; that waste-likely opinion calls the owner", (t) => {
	const c = setup(t);
	reviewLoop(c, { count: 41 });
	const run = ladderRun(c);
	run.tick();
	run.tick();
	run.answer("justified");
	assert.deepEqual(run.audits().map((a) => [a.ladder.rounds, a.opinion?.assessment]), [[41, "justified"]]);
	run.grow(81);
	run.tick();
	run.tick();
	assert.equal(run.runner.starts.length, 1, "81 rounds is short of double the justified 41: no new look");
	run.grow(82);
	run.tick();
	assert.deepEqual(run.audits().map((a) => [a.ladder.rounds, a.status]), [[41, "done"], [82, "running"]], "82 rounds: the auditor looks again");
	assert.deepEqual(run.audits().map((a) => [a.tier, a.step]), [[4, 3], [4, 3]]);
	assert.deepEqual(run.ownerCalls(), []);
	run.answer("waste-likely");
	assert.equal(run.ownerCalls().length, 1, "the later waste-likely opinion calls the owner once");
	assert.match(run.ownerCalls()[0].content, /82 review rounds/);
	run.grow(170);
	run.tick();
	run.tick();
	assert.equal(run.runner.starts.length, 2, "once the owner is called the ladder stops looking");
});

// The 01a27640 shape (2026-12-15): long legitimate work far past its estimate. Spend alone stops nothing and calls no
// one; the auditor looks, and its justified opinion leaves the session working.
test("(r7) spend past 4x an approved estimate with a justified opinion: keep working, no owner call, no D26 owner-call", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "long legitimate work", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 2 * HOUR), spendEntry(T0 - HOUR, 9.99)]);
	const job = { status: "running" };
	const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
	const office = c.office({ runner });
	const outs = [];
	const step = (entries) => {
		if (entries) appendJsonl(c.file, entries);
		c.clock.advance(MIN);
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		outs.push(out);
		return out;
	};
	office.tick({ shadow: false });
	assert.deepEqual(c.kinds(step([spendEntry(T0 - 50 * MIN, 0.02)]).messages), ["budget-request"]);
	step([E.assistant({ ms: T0 - 40 * MIN, usage: usage(0), text: estimateBlock({ projectId: pid, revision: 0 }) })]);
	const approvedUsd = c.store.getProject(pid).data.approvals.at(-1).approvedUsd;
	step([spendEntry(T0 - 30 * MIN, 70)]);
	step();
	assert.ok(c.store.spend({ projectId: pid }).costUsd > 4 * approvedUsd, "spend is past the owner multiple");
	assert.equal(runner.starts.length, 1, "past 4x the auditor looks instead of calling the owner");
	const audit = c.store.getProject(pid).data.audits.at(-1);
	assert.deepEqual([audit.tier, audit.step, audit.ladder.basis], [4, 3, "budget"]);
	Object.assign(job, { status: "done", result: opinionResult(audit.auditId, pid, "justified") });
	step();
	step();
	const messages = outs.flatMap((o) => o.messages);
	assert.ok(c.kinds(messages).includes("budget-audit-opinion"));
	assert.equal(c.kinds(messages).includes("budget-owner-call"), false);
	const full = messages.find((m) => m.details.actionKind === "budget-checkpoint" && m.details.checkpoint === 100);
	assert.match(full.content, /Keep working/);
	for (const message of messages) assert.doesNotMatch(message.content, /reduce scope|narrow the goal|ask the owner|denied/i, message.details.actionKind);
	assert.equal(c.store.getProject(pid).data.ownerCall, undefined);
	assert.deepEqual(detectBudget({ budget: outs.at(-1).snapshot }).filter((f) => f.kind === "owner-call"), []);
});

test("(r4) a rule audit below 1x spends no tier: tier 1 still audits when spend passes the approved budget (gate review B1)", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	c.writeGoal({ id: "g1", objective: "approved work", createdAt: secs(T0 - 2 * HOUR), updatedAt: secs(T0 - 2 * HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 2 * HOUR), spendEntry(T0 - HOUR, 9.99)]);
	const job = { status: "running" };
	const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
	const office = c.office({ runner });
	const step = (entries) => {
		if (entries) appendJsonl(c.file, entries);
		c.clock.advance(MIN);
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		return out;
	};
	office.tick({ shadow: false });
	assert.deepEqual(c.kinds(step([spendEntry(T0 - 50 * MIN, 0.02)]).messages), ["budget-request"]);
	// $18.01 approved on the estimate; $10.01 spent, below 1x.
	step([E.assistant({ ms: T0 - 40 * MIN, usage: usage(0), text: estimateBlock({ projectId: pid, revision: 0 }) })]);
	// A large change below 1x is approved staged ($10.01 + $20 = $30.01) and opens the change-review rule audit.
	step([E.assistant({ ms: T0 - 30 * MIN, usage: usage(0), text: changeBlock({ projectId: pid, revision: 1 }) })]);
	let project = c.store.getProject(pid);
	assert.ok(Math.abs(project.data.approvals.at(-1).approvedUsd - 30.01) < 1e-9, `staged ${project.data.approvals.at(-1).approvedUsd}`);
	assert.equal(runner.starts.length, 1, "the change review runs");
	const rule = project.data.audits.at(-1);
	assert.deepEqual([rule.tier, rule.ladder.basis, rule.triggers], [null, "rule", ["change-review"]], "the office records the rule audit without a tier");
	assert.deepEqual([rule.kind, rule.step, rule.model], ["change-review", 1, "anthropic-subscription/claude-fable-5-2:medium"], "the change review reads the auditor definition: step 1 below 1x");
	Object.assign(job, {
		status: "done",
		stdout: `${JSON.stringify({ type: "message_end", message: { role: "assistant", model: "claude-fable-5-2", content: [{ type: "text", text: JSON.stringify({ v: 2, auditId: rule.auditId, projectId: pid, assessment: "waste-likely", confidence: 0.8, criteriaStatus: "unknown", situation: "Rounds reran the same QA pass.", criteria: [], counterevidence: "", decides: [{ who: "agent", what: "Whether to stop the reruns." }], findings: [{ pattern: "repeated-qa-without-acceptance-gain", evidence: "the same QA reran", explanation: "no new acceptance evidence" }], advice: "Stop rerunning the full QA pass; verify only the two new failure paths.", allocationOpinion: { assessment: "revise", reason: "a cheaper path keeps every criterion" } }) }], usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.4 } } } })}\n`,
	});
	assert.deepEqual(c.kinds(step().messages), ["budget-audit-opinion"]);
	assert.equal(c.store.getProject(pid).data.audits.at(-1).status, "done");
	// A day later spend passes the $30.01 approval: tier 1 is still unspent, so its audit opens.
	c.clock.advance(25 * HOUR);
	Object.assign(job, { status: "running" });
	step([spendEntry(T0 + 25 * HOUR, 25)]);
	assert.equal(runner.starts.length, 2, "passing 1x opens the tier-1 audit");
	project = c.store.getProject(pid);
	const audit = project.data.audits.at(-1);
	assert.deepEqual([audit.tier, audit.ladder.basis, audit.triggers], [1, "budget", ["ladder-budget"]]);
});

test("(r5) a ladder audit that ends without an opinion leaves its tier open: one retry per minGapMs, at most LADDER_ATTEMPTS attempts (#24)", (t) => {
	const LADDER_ATTEMPTS = 3; // src/budget/office.mjs
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	reviewLoop(c);
	// The day caps are not under test here: room for every attempt inside one rolling day.
	Object.assign(c.config.budget.audit, { perProjectDay: 10, perDay: 10 });
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "timeout", reason: "timeout" } } });
	const office = c.office({ runner });
	ticks(office, c, 4);
	assert.equal(runner.starts.length, 1, "the failed attempt is not retried before minGapMs");
	assert.equal(c.store.getProject(pid).data.audits.at(-1).status, "timeout");
	for (let attempt = 2; attempt <= LADDER_ATTEMPTS + 1; attempt++) {
		c.clock.advance(c.config.budget.audit.minGapMs);
		ticks(office, c, 2);
		assert.equal(runner.starts.length, Math.min(attempt, LADDER_ATTEMPTS), `after gap ${attempt - 1}`);
	}
	const audits = c.store.getProject(pid).data.audits;
	assert.deepEqual(audits.map((a) => [a.tier, a.status]), Array.from({ length: LADDER_ATTEMPTS }, () => [1, "timeout"]), "every attempt is the tier-1 ladder audit");
});

for (const kind of ["budget-ladder", "session-day"]) {
	test(`#51: a stale ${kind} opinion is recorded and a fresh audit waits for minGapMs`, (t) => {
		const c = setup(t);
		const pid = `${c.sid}:g1`;
		if (kind === "budget-ladder") reviewLoop(c);
		else {
			c.writeGoal({ id: "g1", objective: "long running lane", createdAt: secs(T0 - 20 * HOUR) });
			writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 20 * HOUR), spendEntry(T0 - 2 * HOUR, 150)]);
		}
		Object.assign(c.config.budget.audit, { minGapMs: 3 * HOUR, perProjectDay: 2, perDay: 2 });
		const job = { status: "running" };
		const runner = createFakeRunner({ outcomes: { "budget-audit": job } });
		const office = c.office({ runner });
		ticks(office, c, 2);
		const first = c.store.getProject(pid).data.audits[0];
		assert.equal(first.kind, kind);
		job.status = "done";
		job.result = { opinionText: JSON.stringify({
			v: 2, auditId: first.auditId, projectId: pid, assessment: "insufficient-evidence",
			confidence: 0.5, criteriaStatus: "unknown", situation: "The goal is still active.",
			criteria: [], counterevidence: "", decides: [{ who: "agent", what: "Which evidence to collect." }], findings: [],
			advice: "Collect current test results before drawing a conclusion about the remaining work.",
			allocationOpinion: { assessment: "revise", reason: "Wait for current results." },
		}) };
		const message = ticks(office, c, 1).messages.find((m) => m.details.actionKind === "budget-audit-opinion");
		assert.equal(message.details.auditId, first.auditId);
		office.delivered([{ messageId: message.id, delivered: true }]);
		const receipt = (result) => {
			fs.mkdirSync(c.paths.health.receiptsDir, { recursive: true });
			fs.writeFileSync(path.join(c.paths.health.receiptsDir, `${message.id}.json`), JSON.stringify({ id: message.id, result }));
		};
		const staleEvents = () => c.store.events({ projectId: pid }).filter((event) => event.kind === "message-expired");
		receipt("held");
		ticks(office, c, 1);
		assert.deepEqual(staleEvents(), []);
		c.clock.advance(message.details.expiresMs + 1 - c.clock.now());
		receipt("expired");
		const observed = ticks(office, c, 1);
		assert.deepEqual(staleEvents().map((e) => e.data), [{ messageId: message.id, actionKind: "budget-audit-opinion", reason: "stale" }]);
		assert.equal(observed.snapshot.projects.find((p) => p.id === pid).lastAudit.status, "undelivered");
		const data = c.store.getProject(pid).data;
		assert.equal(data.audits[0].status, "undelivered");
		assert.equal(data.sessionDayAuditMs, undefined);
		assert.deepEqual(data.handed, []);
		ticks(office, c, 1);
		assert.equal(runner.starts.length, 1, "an expired delivery does not bypass the retry gap");

		c.clock.advance(first.ms + c.config.budget.audit.minGapMs - c.clock.now());
		appendJsonl(c.file, [spendEntry(c.clock.now(), 5)]);
		job.status = "running";
		ticks(office, c, 1);
		assert.equal(runner.starts.length, 2);
		const replacement = c.store.getProject(pid).data.audits.at(-1);
		assert.notEqual(replacement.auditId, first.auditId);
		assert.deepEqual([replacement.kind, replacement.tier, replacement.spentUsd], [kind, first.tier, first.spentUsd + 5]);
		assert.equal(staleEvents().length, 1, "the receipt is consumed once");
	});
}

test("(r6) the owner call is answered once the session records the owner's answer to a question; other messages leave it open (#24)", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	const { office } = runaway(c, "waste-likely");
	const ownerCalls = (out) => detectBudget({ budget: out.snapshot }).filter((f) => f.kind === "owner-call");
	const question = (status, ms) => {
		const entry = E.toolResult("q1", ms, { name: "ask_user_question", text: "계속해" });
		entry.message.details = { status };
		return entry;
	};
	const first = ticks(office, c, 3);
	assert.equal(ownerCalls(first).length, 1);
	appendJsonl(c.file, [E.user("[LEAD] your work thread has had no update for 17 min.", c.clock.now()), question("timed_out", c.clock.now())]);
	const unanswered = ticks(office, c, 1);
	assert.equal(ownerCalls(unanswered).length, 1, "a timeout or a lead note is no owner answer");
	const answerMs = c.clock.now();
	appendJsonl(c.file, [question("answered", answerMs)]);
	const answered = ticks(office, c, 1);
	const row = answered.snapshot.projects.find((p) => p.id === pid);
	assert.deepEqual([row.ownerCall.answeredMs, row.ownerCall.answeredVia], [answerMs, "question-tool"]);
	assert.deepEqual(ownerCalls(answered), [], "D26 lets the call go");
	assert.equal(c.store.events({ limit: 50 }).filter((e) => e.kind === "owner-answered").length, 1);
});

test("(sd) a session tree past the investigate line gets one audit per 24 h and no finding; past the owner line D26 asks for a human (#33)", (t) => {
	// No subscription reading: the tree's total cost is held to the USD pair ($100 / $200, #40).
	const run = (spend) => {
		const c = setup(t);
		c.writeGoal({ id: "g1", objective: "long running lane", createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 20 * HOUR) });
		writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 20 * HOUR), spendEntry(T0 - 30 * HOUR, 500), spendEntry(T0 - 10 * HOUR, spend * 0.6), spendEntry(T0 - 2 * HOUR, spend * 0.4)]);
		const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
		const office = c.office({ runner });
		let snapshot;
		for (let i = 0; i < 3; i++) {
			snapshot = office.tick({ shadow: false }).snapshot;
			c.clock.advance(MIN);
		}
		return { c, runner, snapshot, events: c.store.events({ limit: 200 }) };
	};

	const investigate = run(150);
	const [tree] = investigate.snapshot.sessionDay.sessions;
	assert.deepEqual([tree.sessionId, tree.level, tree.basis.kind, Math.round(tree.totalUsd)], [SID, "investigate", "usd", 150], "only the last 24 h count: the $500 30 h ago does not");
	assert.equal(tree.projectId, `${SID}:g1`);
	assert.equal(investigate.runner.starts.length, 1, "one audit across three ticks");
	assert.equal(investigate.runner.starts[0].kind, "budget-audit");
	const audit = investigate.c.store.getProject(`${SID}:g1`).data.audits.at(-1);
	assert.deepEqual(audit.triggers, ["session-day"]);
	assert.equal(audit.tier, null, "a session-day audit spends no ladder tier");
	assert.deepEqual([audit.kind, audit.step, audit.lane], ["session-day", 1, "ultrabrain"], "the session-day audit reads the auditor definition");
	assert.equal(investigate.events.filter((e) => e.kind === "session-day").length, 1, "one session-day event per level per 24 h");
	assert.deepEqual(detectBudget({ budget: investigate.snapshot }).filter((f) => f.kind === "session-day"), [], "investigate raises no finding");
	assert.deepEqual(investigate.snapshot.treasury.windows, [], "no reading, no window rows");

	const owner = run(250);
	assert.equal(owner.snapshot.sessionDay.sessions[0].level, "owner");
	const findings = detectBudget({ budget: owner.snapshot }).filter((f) => f.kind === "session-day");
	assert.equal(findings.length, 1);
	assert.deepEqual([findings[0].severity, findings[0].humanNeeded], ["warn", true]);
	assert.match(findings[0].titleKo, /\$250/);
});

test("(sd2) a finished session-day audit is not repeated inside 24 h; past 24 h a fresh crossing audits again even inside minGapMs; shadow records no event (#33)", (t) => {
	const c = setup(t);
	// A gap longer than the 25 h below: only the session-day new-evidence bypass lets the second audit start.
	c.config.budget.audit.minGapMs = 48 * HOUR;
	c.writeGoal({ id: "g1", objective: "long running lane", createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 20 * HOUR) });
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 20 * HOUR), spendEntry(T0 - 2 * HOUR, 150)]);
	// Each audit ends at its first poll without an opinion, so nothing stays in flight to block the next one.
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "failed" } } });
	const office = c.office({ runner });
	const ticks = (n) => {
		for (let i = 0; i < n; i++) {
			office.tick({ shadow: false });
			c.clock.advance(MIN);
		}
	};
	ticks(4);
	assert.equal(runner.starts.length, 1, "the crossing audits once");
	assert.notEqual(c.store.getProject(`${SID}:g1`).data.audits[0].status, "running", "the first audit has ended");

	// 12 h later the tree is still past $100 in its last 24 h: no second audit that day.
	c.clock.advance(12 * HOUR);
	appendJsonl(c.file, [spendEntry(c.clock.now() - HOUR, 30)]);
	ticks(3);
	assert.equal(runner.starts.length, 1, "inside 24 h the stamp holds the gate shut");

	// Past 24 h after the first audit a fresh crossing audits again, although minGapMs (48 h) has not passed.
	c.clock.advance(13 * HOUR);
	appendJsonl(c.file, [spendEntry(c.clock.now() - HOUR, 150)]);
	ticks(3);
	assert.equal(runner.starts.length, 2);
	assert.deepEqual(c.store.getProject(`${SID}:g1`).data.audits.map((a) => a.triggers), [["session-day"], ["session-day"]]);

	const shadow = setup(t);
	shadow.writeGoal({ id: "g1", objective: "long running lane", createdAt: secs(T0 - 20 * HOUR), updatedAt: secs(T0 - 20 * HOUR) });
	writeJsonl(shadow.file, [E.header(shadow.sid, shadow.cwd, T0 - 20 * HOUR), spendEntry(T0 - 2 * HOUR, 150)]);
	const quiet = shadow.office({ runner: createFakeRunner() });
	for (let i = 0; i < 3; i++) {
		quiet.tick({ shadow: true });
		shadow.clock.advance(MIN);
	}
	assert.equal(shadow.store.events({ limit: 200 }).filter((e) => e.kind === "session-day").length, 0, "shadow writes no session-day event");
});

test("disabled budget: tick returns the empty result and writes no snapshot", (t) => {
	const c = setup(t);
	c.config.budget.enabled = false;
	assert.deepEqual(c.office().tick({}), { snapshot: null, messages: [], events: [] });
	assert.equal(fs.existsSync(c.paths.health.budgetSnapshotFile), false);
});

// #45: one auditor definition (src/audit/auditor-spec.mjs). The subscription windows each account reads, used percent.
function windows(c, readings) {
	fs.mkdirSync(path.dirname(c.paths.subscriptionUsageFile), { recursive: true });
	const now = c.clock.now();
	const accounts = Object.fromEntries(Object.entries(readings).map(([account, usedPercent]) => [account, {
		plan: "max", updatedAt: now, nextAt: now + 10 * MIN,
		windows: [{ id: `${account.split("-")[0]}:7d`, label: "7d", windowMinutes: 10080, usedPercent, resetsAt: iso(now + 48 * HOUR) }],
	}]));
	fs.writeFileSync(c.paths.subscriptionUsageFile, JSON.stringify({ accounts }));
}

const modelOf = (start) => start.args[start.args.indexOf("--model") + 1];
const bundleOf = (start) => fs.readFileSync(start.args.find((a) => a.startsWith("@")).slice(1), "utf8");

test("(#45 a) the auditor falls through the audit.lanes chain: ultrabrain's provider logged out, or its account short, gives architect's model", (t) => {
	const out = setup(t);
	reviewLoop(out);
	const loggedOut = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	ticks(out.office({ runner: loggedOut, loggedIn: ["chatgpt-subscription"] }), out);
	assert.equal(loggedOut.starts.length, 1, "the audit runs on the next model instead of waiting");
	assert.equal(modelOf(loggedOut.starts[0]), "chatgpt-subscription/gpt-6.2-astra:medium");
	assert.equal(out.store.getProject(`${out.sid}:g1`).data.audits.at(-1).lane, "architect");

	const short = setup(t);
	reviewLoop(short);
	windows(short, { "anthropic-subscription/default": 100, "chatgpt-subscription/default": 20 });
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	ticks(short.office({ runner, loggedIn: ["anthropic-subscription", "chatgpt-subscription"] }), short);
	assert.equal(runner.starts.length, 1);
	assert.equal(modelOf(runner.starts[0]), "chatgpt-subscription/gpt-6.2-astra:medium", "a short Claude account passes the audit to the next model");
});

test("(#45 b) every usable auditor model past the audit reserve: no audit runs, the deferral is recorded for the dashboard, and no one is called", (t) => {
	const c = setup(t);
	const pid = `${c.sid}:g1`;
	reviewLoop(c);
	// 95% and 93% used: nothing is left above the 10% reserve each window keeps for the owner.
	windows(c, { "anthropic-subscription/default": 95, "chatgpt-subscription/default": 93 });
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const office = c.office({ runner, loggedIn: ["anthropic-subscription", "chatgpt-subscription"] });
	const outs = [];
	for (let i = 0; i < 3; i++) {
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		outs.push(out);
		c.clock.advance(MIN);
	}
	assert.equal(runner.starts.length, 0, "no digest and no audit run");
	assert.deepEqual(outs.flatMap((o) => o.messages).filter((m) => m.details.actionKind === "budget-owner-call"), [], "tight capacity alone calls no one");
	assert.equal(c.store.getProject(pid).data.ownerCall, undefined);
	assert.deepEqual(detectBudget({ budget: outs.at(-1).snapshot }).filter((f) => f.kind === "owner-call"), []);
	assert.equal(outs.at(-1).snapshot.projects.find((p) => p.id === pid).auditDeferred.reason, "over-reserve");
});

test("(#45 b2) every usable auditor model's account short: the deferral says the accounts are short, and no one is called", (t) => {
	const c = setup(t);
	reviewLoop(c);
	windows(c, { "anthropic-subscription/default": 100, "chatgpt-subscription/default": 100 });
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	const outs = [];
	const office = c.office({ runner, loggedIn: ["anthropic-subscription", "chatgpt-subscription"] });
	for (let i = 0; i < 2; i++) {
		const out = office.tick({ shadow: false });
		office.delivered(out.messages.map((message) => ({ messageId: message.id, delivered: true })));
		outs.push(out);
		c.clock.advance(MIN);
	}
	assert.equal(runner.starts.length, 0);
	assert.deepEqual(outs.flatMap((o) => o.messages).filter((m) => m.details.actionKind === "budget-owner-call"), []);
	const row = outs.at(-1).snapshot.projects.find((p) => p.id === `${c.sid}:g1`);
	assert.equal(row.auditDeferred.reason, "account-short");
	assert.deepEqual(detectBudget({ budget: outs.at(-1).snapshot }).filter((f) => f.kind === "owner-call"), []);
});

test("(#45 c) step 2 adds subagent and PR/CI evidence at high effort with the skeptical stance; step 3 reads the same at xhigh with the opposing stance and the criterion origins", (t) => {
	const bundles = [];
	for (const [count, tier] of [[21, 2], [31, 3]]) {
		const c = setup(t);
		reviewLoop(c, { count });
		fs.mkdirSync(path.join(c.cwd, ".omo", "ulw-loop", c.sid), { recursive: true });
		fs.writeFileSync(path.join(c.cwd, ".omo", "ulw-loop", c.sid, "goals.json"), JSON.stringify({ goals: [{ id: "G1", title: "tokens", status: "active", successCriteria: [
			{ id: "C001", scenario: "세션별로 토큰사용량을 표시하자 plan approval 은 이 자리에서", status: "pending" },
			{ id: "C002", scenario: "a plan-reviewer unconditional approval receipt exists", status: "pending" },
		] }] }));
		writeTask(c.cwd, { task_id: "t-review", status: "completed", root_session_id: c.sid, parent_session_id: c.sid, child_session_id: "child-r", created_at: iso(T0 - 20 * HOUR), category: "unspecified-low", task_summary: "Re-run the ledger QA after round 30", final_response: "QA green, no new acceptance evidence" }, [E.header("child-r", c.cwd, T0 - 20 * HOUR)]);
		appendJsonl(c.file, [E.toolResult("checks", T0 - 2 * HOUR, { name: "bash", text: "test\tpass\t1m2s\thttps://github.com/yjacket/omo-health/actions/runs/1\nCodeQL\tpass\t2m\thttps://github.com/yjacket/omo-health/actions/runs/2" })]);
		const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
		ticks(c.office({ runner }), c);
		assert.equal(runner.starts.length, 1);
		assert.equal(c.store.getProject(`${c.sid}:g1`).data.audits.at(-1).tier, tier);
		assert.equal(modelOf(runner.starts[0]), `anthropic-subscription/claude-fable-5-2:${tier === 2 ? "high" : "xhigh"}`);
		bundles.push(bundleOf(runner.starts[0]));
	}
	const [two, three] = bundles;
	for (const bundle of bundles) {
		for (const part of ["## Subagent tasks", "unspecified-low", "Re-run the ledger QA after round 30", "QA green, no new acceptance evidence", "## Pull request and CI", "https://github.com/yjacket/omo-health/pull/21", "test\tpass\t1m2s"]) {
			assert.ok(bundle.includes(part), `bundle misses ${part}`);
		}
	}
	assert.ok(two.includes("## Stance (review step 2 of 3)") && two.includes("Stance for this review: skeptical."));
	assert.ok(three.includes("## Stance (review step 3 of 3)") && three.includes("Stance for this review: opposing."));
	const origins = (bundle) => [...bundle.matchAll(/"id": "(C00\d)",[\s\S]*?"origin": "(owner|agent)"/g)].map((m) => [m[1], m[2]]);
	assert.deepEqual(origins(three), [["C001", "owner"], ["C002", "agent"]], "a criterion an owner request quotes is owner-given; the rest are agent-added");
});

test("(#53) the audit bundle quotes the owner's ask from before the goal (the <user-request>, not the skill text) and the brief's owner words; criteria they quote are owner-given", (t) => {
	const c = setup(t);
	reviewLoop(c, { count: 31 });
	// The owner asked 3 h before the agent set the goal, through a skill invocation (senpi puts the skill text first).
	const skill = `The user explicitly invoked the "ulw-plan" skill.\n<skill-instruction name="ulw-plan">\n${"Plan the work in waves before any edit. ".repeat(150)}\n</skill-instruction>`;
	const ask = "폰은 갤럭시이고 대화 중에 꺼지면 안 된다. 안드로이드 앱도 검토 대상이다.";
	const [header, ...rest] = fs.readFileSync(c.file, "utf8").trimEnd().split("\n");
	const early = JSON.stringify(E.user(`${skill}\n\n<user-request>\n${ask}\n</user-request>`, T0 - 33 * HOUR));
	fs.writeFileSync(c.file, `${[header, early, ...rest].join("\n")}\n`);
	const loop = path.join(c.cwd, ".omo", "ulw-loop", c.sid);
	fs.mkdirSync(loop, { recursive: true });
	fs.writeFileSync(path.join(loop, "brief.md"), "Goal: phone voice loop.\n\nOwner's words (binding, verbatim): \"앱일지 웹일지 정하지 않았다 그 내용대로 타협없이 구현하여야 한다\"\n\nPlan: see the plan file.\n");
	fs.writeFileSync(path.join(loop, "goals.json"), JSON.stringify({ goals: [{ id: "G1", title: "voice", status: "active", successCriteria: [
		{ id: "C001", scenario: "앱일지 웹일지 정하지 않았다 그 내용대로 타협없이", status: "pending" },
		{ id: "C002", scenario: "폰은 갤럭시이고 대화 중에 꺼지면 안 된다", status: "pending" },
		{ id: "C003", scenario: "the screen stays on while the page is in front", status: "pending" },
	] }] }));
	const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
	ticks(c.office({ runner }), c);
	assert.equal(runner.starts.length, 1);
	const bundle = bundleOf(runner.starts[0]);
	const section = (title) => bundle.slice(bundle.indexOf(`## ${title}`), bundle.indexOf("\n## ", bundle.indexOf(`## ${title}`) + 3));
	const original = section("Original ask");
	assert.ok(original.includes(ask) && original.includes(new Date(T0 - 33 * HOUR).toISOString()), "the pre-goal request is quoted with its time");
	assert.ok(!bundle.includes("Plan the work in waves"), "the skill text is not quoted as the owner's");
	assert.ok(section("Owner's words the brief quotes").includes("앱일지 웹일지 정하지 않았다"));
	assert.ok(!section("Owner's words the brief quotes").includes("Plan: see the plan file"), "only the owner-words paragraph");
	const origins = [...bundle.matchAll(/"id": "(C00\d)",[\s\S]*?"origin": "(owner|agent)"/g)].map((m) => [m[1], m[2]]);
	assert.deepEqual(origins, [["C001", "owner"], ["C002", "owner"], ["C003", "agent"]], "the brief's owner words and the pre-goal ask count as owner requests");
});

test("(#53 review M1) a session without a goal keeps only its first and latest two requests", (t) => {
	const c = setup(t);
	writeJsonl(c.file, [E.header(c.sid, c.cwd, T0 - 10 * HOUR), ...Array.from({ length: 10 }, (_, i) => E.user(`request ${i}`, T0 - 9 * HOUR + i * MIN))]);
	ticks(c.office(), c, 1);
	assert.deepEqual(c.store.evidence(sessionRequestsKey(c.sid), "request", { first: 10 }).items.map((r) => r.text), ["request 0", "request 1", "request 8", "request 9"]);
});

test("(#53 review M2) the brief's owner ask is read from a labelled line or heading in the shapes real briefs use, never from a sentence that mentions it", (t) => {
	const shapes = [
		["# Brief: pi-edge (planning-only run)\n\nUser request: review moving the recorder to a Pi-class board.\nKeep the uploader.\n\nDurable constraints: planning only.", "review moving the recorder to a Pi-class board.\nKeep the uploader."],
		["검수 화면을 만든다.\n사용자 요청 원문: \"검수 페이지가 없다면 어떻게 만들지 사용자 입장에서 생각해 보라.\" 이상 상태를 정의하고 계획을 세운다.\n제약: DB에 넣지 않는다.", "\"검수 페이지가 없다면 어떻게 만들지 사용자 입장에서 생각해 보라.\""],
		["## Owner's words\n\n\"앱일지 웹일지 정하지 않았다\"\n\n## Plan\n\nwake lock first", "\"앱일지 웹일지 정하지 않았다\""],
		["Report back keeping the owner's words verbatim: quote them.\n\nThis paragraph is the agent's own plan.", null],
	];
	for (const [brief, expected] of shapes) {
		const c = setup(t);
		reviewLoop(c, { count: 31 });
		const loop = path.join(c.cwd, ".omo", "ulw-loop", c.sid);
		fs.mkdirSync(loop, { recursive: true });
		fs.writeFileSync(path.join(loop, "brief.md"), brief);
		const runner = createFakeRunner({ outcomes: { "budget-audit": { status: "running" } } });
		ticks(c.office({ runner }), c);
		const bundle = bundleOf(runner.starts[0]);
		const start = bundle.indexOf("## Owner's words the brief quotes");
		const section = bundle.slice(start, bundle.indexOf("\n## ", start + 3)).split("\n\n").slice(1).join("\n\n").trim();
		assert.equal(section, expected ?? "not recorded", brief.slice(0, 40));
	}
});
