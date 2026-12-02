import "./helpers/tmp-root.mjs";
import { projectKeyOf, subjectOf, subjectKey } from "../src/session-subject.mjs";
const sub = (sessionId, cwd) => subjectOf({ sessionId, cwd });
const key = (sessionId, cwd) => subjectKey(sub(sessionId, cwd));
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAuditor, requestAudit } from "../src/auditor.mjs";
import { acquireLock, runDaemon } from "../src/daemon.mjs";
import { DEFAULT_CONFIG } from "../src/config.mjs";
import { laneArgs } from "../src/judge/lane.mjs";
import { resolvePaths } from "../src/paths.mjs";
import { auditFileKey } from "../src/session-subject.mjs";
import { queueReport } from "../src/reports/intake.mjs";
import { RUN_KEY } from "../src/install.mjs";
import { BACKFILL_MARKER } from "../src/session-backfill.mjs";
import { createUsageIndex } from "../src/usage-index.mjs";
import { makeWorld, sessionState, taskRecord } from "./helpers/world.mjs";
import { E, writeJsonl } from "./helpers/fixtures.mjs";
import { fakeProc, guardProcessListeners } from "./helpers/fake-proc.mjs";

guardProcessListeners();

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	let now = 100_000;
	const clock = { now: () => now };
	let ticks = 0;
	const fakeEngine = () => ({
		async tick() {
			now += 60_000;
			ticks++;
			return { findings: [] };
		},
		table: { all: () => [] }, close() {},
	});
	return { paths, clock, fakeEngine, get ticks() { return ticks; } };
}

test("a starter leaves an incomplete lock alone during startup grace, but can recover it afterward", () => {
	const { paths, clock } = fixture();
	const lockFile = paths.health.lockFile;
	fs.mkdirSync(paths.healthHome, { recursive: true });
	fs.writeFileSync(lockFile, "", { flag: "wx" });
	const published = new Date(clock.now());
	fs.utimesSync(lockFile, published, published);

	assert.equal(acquireLock(paths, clock.now()).ok, false, "the first starter may still be writing");
	assert.equal(fs.readFileSync(lockFile, "utf8"), "");
	assert.equal(acquireLock(paths, clock.now() + 60_000).ok, true, "an abandoned empty lock can be recovered");
	assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
});

for (const readFailure of ["EBUSY", "incomplete JSON"]) {
	test(`a daemon keeps running when its lock temporarily returns ${readFailure}`, async (t) => {
		const { paths, clock } = fixture();
		const { lockFile, stoppedFile } = paths.health;
		let ticks = 0;
		let originalLock;
		const result = await runDaemon({
			proc: fakeProc(), paths, config: DEFAULT_CONFIG, clock, uptimeMs: 0,
			overrides: {
				env: {},
				procs: { kind: "fake" },
				createEngine: () => ({
					async tick() {
						if (++ticks === 2) fs.writeFileSync(lockFile, originalLock);
					},
					table: { all: () => [] }, close() {},
				}),
				sleep: async () => {
					if (ticks === 2) {
						fs.writeFileSync(stoppedFile, "");
						return;
					}
					originalLock = fs.readFileSync(lockFile);
					if (readFailure === "incomplete JSON") fs.writeFileSync(lockFile, '{"pid":');
					else {
						const read = fs.readFileSync;
						let busy = true;
						t.mock.method(fs, "readFileSync", (file, ...args) => {
							if (file === lockFile && busy) {
								busy = false;
								throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
							}
							return read(file, ...args);
						});
					}
				},
			},
		});
		assert.deepEqual(result, { exitCode: 0, reason: "stopped-file" });
		assert.equal(ticks, 2);
		assert.equal(fs.existsSync(lockFile), false);
	});
}

for (const takeover of ["between ticks", "during a tick", "before the periodic save", "before the heartbeat"]) {
	test(`a daemon displaced ${takeover} exits cleanly without modifying the new owner's files`, async () => {
		const { paths } = fixture();
		let now = 100_000;
		const clock = { now: () => now };
		const pid = process.pid + 1;
		const lock = { pid, startedMs: clock.now() };
		const heartbeat = { pid, ts: clock.now() };
		const state = { owner: pid };
		const usage = "new owner's usage index\n";
		const replaceOwner = () => {
			fs.writeFileSync(paths.health.lockFile, JSON.stringify(lock));
			fs.writeFileSync(paths.health.daemonJson, JSON.stringify(heartbeat));
			fs.writeFileSync(paths.health.stateFile, JSON.stringify(state));
			fs.mkdirSync(path.dirname(paths.health.usageIndexFile), { recursive: true });
			fs.writeFileSync(paths.health.usageIndexFile, usage);
		};
		let ticks = 0;
		let closed = false;
		const result = await runDaemon({
			proc: fakeProc(), paths, config: DEFAULT_CONFIG, clock, uptimeMs: 0,
			overrides: {
				env: {},
				procs: { kind: "fake" },
				createEngine: () => ({
					async tick() {
						ticks++;
						if (takeover === "during a tick") replaceOwner();
					},
					table: { all: () => {
						if (takeover === "before the heartbeat") replaceOwner();
						return [];
					} },
					snapshotState: () => ({ owner: process.pid }),
					close() { closed = true; },
				}),
				createAuditor: ({ index }) => ({
					tick() {
						if (takeover !== "before the periodic save") return;
						index.markMissing(sub("s1", "C:/dev/proj"));
						now += 60_000;
						replaceOwner();
					},
					busy: () => false,
				}),
				sleep: async () => {
					// Bound the old behavior without a wall-clock wait.
					if (takeover !== "between ticks" || ticks > 1) fs.writeFileSync(paths.health.stoppedFile, "");
					else replaceOwner();
				},
			},
		});
		assert.deepEqual(result, { exitCode: 0, reason: "lock-lost" });
		assert.equal(ticks, 1);
		assert.equal(closed, true);
		assert.deepEqual(JSON.parse(fs.readFileSync(paths.health.lockFile, "utf8")), lock);
		assert.deepEqual(JSON.parse(fs.readFileSync(paths.health.stateFile, "utf8")), state);
		assert.equal(fs.readFileSync(paths.health.usageIndexFile, "utf8"), usage);
		assert.deepEqual(JSON.parse(fs.readFileSync(paths.health.daemonJson, "utf8")), heartbeat);
		const records = fs.readFileSync(path.join(paths.health.logsDir, "daemon.log"), "utf8").trim().split("\n").map(JSON.parse);
		assert.ok(records.some((entry) => entry.event === "daemon_lock_lost" && entry.pid === process.pid && entry.holderPid === pid));
	});
}

test("a daemon started from another root than the installed release redirects to boot without taking the lock", async () => {
	const f = fixture();
	fs.mkdirSync(f.paths.health.appDir, { recursive: true });
	const release = path.join(f.paths.health.releasesDir, "1.0.0");
	fs.writeFileSync(f.paths.health.currentFile, JSON.stringify({ channel: "release", version: "1.0.0", root: release, previous: null, lkg: { version: "1.0.0", root: release }, bad: [] }));
	fs.writeFileSync(f.paths.health.bootFile, "// boot");
	const launches = [];
	const launch = async (options) => (launches.push(options), { via: "spawn", pid: 1 });
	let engines = 0;
	const createEngine = (...args) => (engines++, f.fakeEngine(...args));
	const config = { ...DEFAULT_CONFIG, idleExitMs: 60_000 };
	const result = await runDaemon({ proc: fakeProc(), paths: f.paths, config, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine, launch, env: {} } });
	assert.equal(result.reason, "redirect");
	assert.equal(launches.length, 1);
	assert.equal(launches[0].script, f.paths.health.bootFile);
	assert.equal(engines, 0);
	assert.equal(fs.existsSync(f.paths.health.lockFile), false);
	assert.equal(fs.existsSync(f.paths.health.daemonJson), false, "the redirecting process never heartbeats");

	const viaBoot = await runDaemon({ proc: fakeProc(), paths: f.paths, config, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine, launch, env: { OMO_HEALTH_VIA_BOOT: "1" } } });
	assert.equal(viaBoot.reason, "idle-no-omo-hosts", "started by boot, the daemon runs whatever root boot chose");
	assert.equal(launches.length, 1);
});

test("each tick stamps its start in the heartbeat before it runs, so a long tick is not taken for a hung daemon", async () => {
	const f = fixture();
	let ticks = 0;
	const seen = [];
	const engine = () => ({
		async tick() {
			seen.push(fs.existsSync(f.paths.health.daemonJson) ? JSON.parse(fs.readFileSync(f.paths.health.daemonJson, "utf8")) : null);
			ticks++;
			return { findings: [] };
		},
		table: { all: () => [] }, close() {},
	});
	const clock = { now: () => 100_000 + ticks * 60_000 };
	await runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock, overrides: { procs: { kind: "fake" }, createEngine: engine } });
	assert.equal(seen[0], null, "no heartbeat of this daemon before its first tick");
	assert.deepEqual(seen.slice(1).map((hb) => [hb.pid, hb.ts, hb.tickStartedMs]), [[process.pid, 160_000, 160_000], [process.pid, 220_000, 220_000]]);
	assert.deepEqual(seen.slice(1).map((hb) => hb.capabilities), [["park-resume", "goal-liveness"], ["park-resume", "goal-liveness"]], "each tick advertises park-resume and the goal-liveness capability in daemon.json");
	assert.deepEqual(seen.slice(1).map((hb) => hb.goalLiveness), [{ wakeReady: true, actionScope: null }, { wakeReady: true, actionScope: null }], "and what the goal wake would be gated on");
});

/** One daemon run whose last heartbeat is returned: the fake engine dies after two ticks (idle exit). */
async function livenessHeartbeat(config, { pause = false } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-liveness-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	if (pause) {
		fs.mkdirSync(paths.healthHome, { recursive: true });
		fs.writeFileSync(paths.health.pauseFile, JSON.stringify({ untilMs: 9e15 }));
	}
	let now = 100_000;
	let last;
	const engine = () => ({
		async tick() {
			now += 60_000;
			last = JSON.parse(fs.readFileSync(paths.health.daemonJson, "utf8"));
			return { findings: [] };
		},
		table: { all: () => [] }, close() {},
	});
	await runDaemon({ proc: fakeProc(), paths, config: { ...config, idleExitMs: 2 * 60_000 }, clock: { now: () => now }, overrides: { procs: { kind: "fake" }, createEngine: engine, env: {} } });
	return last;
}

test("the heartbeat carries the goal-liveness capability and the wakeReady verdict behind it", async () => {
	const cases = [
		["auto, empty scope", {}, { capabilities: ["park-resume", "goal-liveness"], wakeReady: true, actionScope: null }],
		["auto with an action scope: the scope never makes the probe false, it is mirrored separately", { actionScope: ["s1"] }, { capabilities: ["park-resume", "goal-liveness"], wakeReady: true, actionScope: ["s1"] }],
		["shadow mode", { mode: "shadow" }, { capabilities: ["park-resume", "goal-liveness"], wakeReady: false, actionScope: null }],
		["actions.wake off", { actions: { ...DEFAULT_CONFIG.actions, wake: false } }, { capabilities: ["park-resume", "goal-liveness"], wakeReady: false, actionScope: null }],
		["goalLiveness off: no capability and no block", { goalLiveness: { ...DEFAULT_CONFIG.goalLiveness, enabled: false } }, { capabilities: ["park-resume"], wakeReady: undefined, actionScope: undefined }],
	];
	for (const [name, patch, expected] of cases) {
		const hb = await livenessHeartbeat({ ...DEFAULT_CONFIG, ...patch });
		assert.deepEqual(hb.capabilities, expected.capabilities, name);
		assert.equal(hb.goalLiveness?.wakeReady, expected.wakeReady, name);
		assert.deepEqual(hb.goalLiveness?.actionScope, expected.actionScope, name);
	}
});

test("a paused daemon advertises goal-liveness but is not wakeReady", async () => {
	const hb = await livenessHeartbeat({ ...DEFAULT_CONFIG }, { pause: true });
	assert.deepEqual(hb.capabilities, ["park-resume", "goal-liveness"], "the capability is a build fact, not a mode");
	assert.deepEqual(hb.goalLiveness, { wakeReady: false, actionScope: null }, "nothing is woken while actions are paused");
});

test("a daemon whose setup throws closes the DB and frees the lock before it rethrows", async () => {
	const f = fixture();
	const createEngine = () => {
		throw new Error("setup failed");
	};
	await assert.rejects(runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG }, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine } }), /setup failed/);
	assert.equal(fs.existsSync(f.paths.health.lockFile), false);
	assert.equal(fs.existsSync(f.paths.health.dbFile), true);
	// An open DatabaseSync keeps the file locked on Windows; a closed one can be removed.
	fs.rmSync(f.paths.health.dbFile);
});

test("daemon startup prunes death records older than configured history retention", async () => {
	const f = fixture();
	fs.mkdirSync(f.paths.health.deathsDir, { recursive: true });
	const oldFile = path.join(f.paths.health.deathsDir, "old.json");
	const recentFile = path.join(f.paths.health.deathsDir, "recent.json");
	fs.writeFileSync(oldFile, JSON.stringify({ kind: "old", atMs: 1 }));
	fs.writeFileSync(recentFile, JSON.stringify({ kind: "recent", atMs: 99_000 }));
	const retentionDays = 2;
	const cutoff = Date.now() - retentionDays * 24 * 60 * 60_000;
	fs.utimesSync(oldFile, (cutoff - 1000) / 1000, (cutoff - 1000) / 1000);
	fs.utimesSync(recentFile, (cutoff + 1000) / 1000, (cutoff + 1000) / 1000);
	await runDaemon({
		proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, retentionDays }, idleExitMs: 60_000 }, clock: { now: () => Date.now() + f.ticks * 60_001 },
		overrides: { procs: { kind: "fake" }, createEngine: f.fakeEngine },
	});
	assert.equal(fs.existsSync(oldFile), false);
	assert.equal(fs.existsSync(recentFile), true);
});

test("the daemon takes an evidence snapshot when a subagent finding opens", async () => {
	const f = fixture();
	const world = makeWorld({ sessions: [sessionState({ id: "c1", kind: "child", taskId: "st_c", parentSessionId: "p1", task: taskRecord({ taskId: "st_c" }) })] });
	const opened = [{ fp: "f1f1f1f1", detector: "D1", kind: "stall", cls: "unknown", severity: "warn", subject: { sessionId: "c1", taskId: "st_c" } }];
	let ticks = 0;
	const engine = () => ({
		async tick() {
			ticks++;
			return { findings: opened, opened: ticks === 1 ? opened : [], world };
		},
		table: { all: () => [] }, close() {},
	});
	const clock = { now: () => 100_000 + ticks * 60_000 };
	await runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock, overrides: { procs: { kind: "fake" }, createEngine: engine } });
	assert.deepEqual(fs.readdirSync(f.paths.health.snapshotsDir), [`${world.now}-finding-st_c-f1f1f1f1.json`]);
});

test("a recorded report reaches the engine's triage, and the engine gets the analyst and the evidence actor (#55 B, #60 item 5)", async () => {
	const f = fixture();
	const queued = [];
	let actors;
	const world = makeWorld({ sessions: [sessionState({ id: "c1", kind: "child", taskId: "st_c", parentSessionId: "p1", task: taskRecord({ taskId: "st_c" }) })] });
	const createEngine = (opts) => {
		actors = opts.actors;
		const engine = f.fakeEngine();
		return { ...engine, async tick() { await engine.tick(); return { findings: [], world }; }, triageReport: (entry) => queued.push(entry) };
	};
	assert.equal(queueReport(f.paths, { subject: "st_c", text: "st_c looks stuck", via: "cli", now: 100_000 }).outcome, "queued");
	await runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine } });
	assert.deepEqual(queued.map((e) => [e.report.text, e.subject.taskId, e.subject.sessionId, e.subject.kind]), [["st_c looks stuck", "st_c", "c1", "child"]]);
	assert.deepEqual([typeof actors.analyst?.start, typeof actors.analyst?.poll, typeof actors.evidence?.capture], ["function", "function", "function"]);
	assert.deepEqual([actors.judge, actors.tier2], [undefined, undefined], "the tier-1 judge and tier 2 are gone");
	// #55 C: the baseline of this machine's usual rates, saved under the health home.
	assert.deepEqual([typeof actors.baseline?.observe, actors.baseline?.file], ["function", f.paths.health.baselineFile]);
});

test("the daemon writes the session board each tick, records a session that left it, and runs backfill and retention once at start", async () => {
	const f = fixture();
	const start = Date.now();
	let ticks = 0;
	const clock = { now: () => start + ticks * 60_000 };
	fs.mkdirSync(f.paths.health.statusDir, { recursive: true });
	const oldStatus = path.join(f.paths.health.statusDir, "old-session.json");
	fs.writeFileSync(oldStatus, "{}");
	const oldS = (start - 8 * 24 * 60 * 60_000) / 1000;
	fs.utimesSync(oldStatus, oldS, oldS);
	const live = () => makeWorld({ now: clock.now(), procsFresh: true, sessions: [sessionState({ id: "m1", startedMs: start - 1000 })], sensors: [{ sessionId: "m1", pid: 4321, ts: clock.now(), idle: true }] });
	const empty = () => makeWorld({ now: clock.now(), procsFresh: true });
	const boards = [];
	const engine = () => ({
		async tick() {
			ticks++;
			if (ticks > 1) boards.push(JSON.parse(fs.readFileSync(f.paths.health.sessionsSnapshotFile, "utf8")));
			return { findings: [], world: ticks === 1 ? live() : empty() };
		},
		table: { all: () => [] }, close() {},
	});
	await runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock, overrides: { procs: { kind: "fake" }, createEngine: engine } });
	assert.ok(ticks >= 2);
	assert.deepEqual(boards[0].groups.flatMap((g) => g.sessions.map((s) => s.sessionId)), ["m1"]);
	const last = JSON.parse(fs.readFileSync(f.paths.health.sessionsSnapshotFile, "utf8"));
	assert.deepEqual(last.groups, []);
	const ledger = fs.readdirSync(f.paths.health.sessionsDir);
	assert.ok(ledger.includes(".backfilled"));
	const ended = ledger.filter((n) => n.startsWith("ended-")).flatMap((n) => fs.readFileSync(path.join(f.paths.health.sessionsDir, n), "utf8").trim().split("\n")).map((l) => JSON.parse(l));
	assert.deepEqual(ended.map((r) => [r.sessionId, r.source]), [["m1", "live"]]);
	assert.equal(fs.existsSync(oldStatus), false);
	const log = fs.readFileSync(path.join(f.paths.health.logsDir, "daemon.log"), "utf8");
	assert.equal(log.match(/session_backfill/g)?.length, 1);
	assert.equal(log.match(/retention_pruned/g)?.length, 1);
});

test("a package daemon with a present source does not remove its Run value", async () => {
	const f = fixture();
	const source = path.join(f.paths.healthHome, "package");
	fs.mkdirSync(source, { recursive: true });
	fs.mkdirSync(f.paths.health.appDir, { recursive: true });
	fs.writeFileSync(f.paths.health.currentFile, JSON.stringify({ channel: "package", source }));
	const removed = [];
	const env = { OMO_HEALTH_RUN_VALUE: "custom-health", OMO_HEALTH_ORPHAN_GRACE_MS: "120000" };
	const engine = () => ({
		async tick() { f.clockNow += 60_000; return { findings: [] }; },
		table: { all: () => [] }, close() {},
	});
	f.clockNow = 100_000;
	const clock = { now: () => f.clockNow };
	const createEngine = engine;
	const result = await runDaemon({
		proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 20 * 60_000 }, clock,
		overrides: {
			env, procs: { kind: "fake" }, createEngine,
			regRunner: (args) => (removed.push(args), { status: 0 }),
			sleep: async () => {},
		},
	});
	assert.equal(result.reason, "idle-no-omo-hosts", "the source remained present");
	assert.deepEqual(removed, []);
});

test("a missing package source does not uninstall before the grace period", async () => {
	const f = fixture();
	fs.mkdirSync(f.paths.health.appDir, { recursive: true });
	fs.writeFileSync(f.paths.health.currentFile, JSON.stringify({ channel: "package", source: path.join(f.paths.healthHome, "missing") }));
	const removed = [];
	const result = await runDaemon({
		proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 60_000 }, clock: f.clock,
		overrides: { env: { OMO_HEALTH_ORPHAN_GRACE_MS: "120000" }, procs: { kind: "fake" }, createEngine: f.fakeEngine, regRunner: (args) => (removed.push(args), { status: 0 }), sleep: async () => {} },
	});
	assert.equal(result.reason, "idle-no-omo-hosts");
	assert.deepEqual(removed, []);
	assert.equal(fs.existsSync(f.paths.health.stoppedFile), false);
});

test("a missing package source uninstalls at grace, and a returning source resets its timer", async (t) => {
	for (const reappear of [false, true]) {
		await t.test(reappear ? "reappearance resets first-missing time" : "missing beyond grace uninstalls", async () => {
			const f = fixture();
			const source = path.join(f.paths.healthHome, "package");
			fs.mkdirSync(f.paths.health.appDir, { recursive: true });
			fs.writeFileSync(f.paths.health.currentFile, JSON.stringify({ channel: "package", source }));
			const removed = [];
			const env = { OMO_HEALTH_RUN_VALUE: "custom-health", OMO_HEALTH_ORPHAN_GRACE_MS: "120000" };
			let now = 100_000;
			let ticks = 0;
			const createEngine = () => ({
				async tick() {
					ticks++;
					now += 60_000;
					if (reappear && ticks === 2) fs.mkdirSync(source, { recursive: true });
					if (reappear && ticks === 3) fs.rmSync(source, { recursive: true, force: true });
					// Missing again since tick 3: two ticks later it is still inside the grace window, then stop for good.
					if (reappear && ticks === 5) fs.writeFileSync(f.paths.health.stoppedFile, "");
					return { findings: [] };
				},
				table: { all: () => [] }, close() {},
			});
			const result = await runDaemon({
				proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 20 * 60_000 },
				clock: { now: () => now },
				overrides: { env, procs: { kind: "fake" }, createEngine, regRunner: (args) => (removed.push(args), { status: 0 }), sleep: async () => {} },
			});
			if (reappear) {
				assert.equal(result.reason, "stopped-file");
				assert.deepEqual(removed, []);
				assert.equal(ticks, 5);
			} else {
				assert.equal(result.reason, "package-removed");
				assert.deepEqual(removed, [["delete", RUN_KEY, "/v", "custom-health", "/f"]]);
				assert.equal(fs.existsSync(f.paths.health.stoppedFile), true);
				assert.equal(JSON.parse(fs.readFileSync(f.paths.health.daemonJson, "utf8")).exitReason, "package-removed");
			}
		});
	}
});

test("the engine receives the downtime read before this start overwrites the previous heartbeat", async () => {
	const HOUR = 60 * 60_000;
	const now = 1_800_000_000_000;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-downtime-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	fs.mkdirSync(paths.healthHome, { recursive: true });
	fs.writeFileSync(paths.health.daemonJson, JSON.stringify({ ts: now - 3 * HOUR, pid: 7, exitReason: "crash" }));
	fs.writeFileSync(paths.health.stateFile, JSON.stringify({ v: 1, savedMs: now - 3 * HOUR }));
	let captured;
	let ticks = 0;
	const createEngine = (opts) => {
		captured = opts.options?.downtime;
		return {
			async tick() { ticks++; return { findings: [] }; },
			table: { all: () => [] }, close() {},
		};
	};
	await runDaemon({
		proc: fakeProc(), paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: { now: () => now + ticks * 60_000 }, uptimeMs: 5 * HOUR,
		overrides: { procs: { kind: "fake" }, createEngine },
	});
	assert.ok(["reboot", "daemon-down"].includes(captured?.kind));
	const record = JSON.parse(fs.readFileSync(path.join(paths.health.bootGapsDir, `${now - 3 * HOUR}.json`), "utf8"));
	assert.equal(record.downSinceMs, now - 3 * HOUR);
	assert.equal(record.upAtMs, now);
	assert.deepEqual(captured, record);
});

test("a downtime record that cannot be written is logged and the daemon still starts without one", async () => {
	const HOUR = 60 * 60_000;
	const now = 1_800_000_000_000;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-downtime-fail-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	fs.mkdirSync(paths.healthHome, { recursive: true });
	fs.writeFileSync(paths.health.daemonJson, JSON.stringify({ ts: now - 3 * HOUR, pid: 7, exitReason: "crash" }));
	fs.writeFileSync(paths.health.bootGapsDir, "a file where the gap folder belongs");
	let captured = "unset";
	let ticks = 0;
	const createEngine = (opts) => {
		captured = opts.options?.downtime;
		return {
			async tick() { ticks++; return { findings: [] }; },
			table: { all: () => [] }, close() {},
		};
	};
	const result = await runDaemon({
		proc: fakeProc(), paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: { now: () => now + ticks * 60_000 }, uptimeMs: 5 * HOUR,
		overrides: { procs: { kind: "fake" }, createEngine },
	});
	assert.equal(result.exitCode, 0);
	assert.ok(ticks > 0, "the daemon ran its ticks");
	assert.equal(captured, undefined);
	assert.match(fs.readFileSync(path.join(paths.health.logsDir, "daemon.log"), "utf8"), /"event":"downtime_error"/);
});

test("a fresh previous heartbeat gives the engine no downtime", async () => {
	const now = 1_800_000_000_000;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-downtime-fresh-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	fs.mkdirSync(paths.healthHome, { recursive: true });
	fs.writeFileSync(paths.health.daemonJson, JSON.stringify({ ts: now - 60_000, pid: 7 }));
	fs.writeFileSync(paths.health.stateFile, JSON.stringify({ v: 1, savedMs: now - 60_000 }));
	let captured;
	let ticks = 0;
	const createEngine = (opts) => {
		captured = opts.options?.downtime;
		return {
			async tick() { ticks++; return { findings: [] }; },
			table: { all: () => [] }, close() {},
		};
	};
	await runDaemon({
		proc: fakeProc(), paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: { now: () => now + ticks * 60_000 }, uptimeMs: 5 * 60 * 60_000,
		overrides: { procs: { kind: "fake" }, createEngine },
	});
	assert.equal(captured, undefined);
	const log = fs.readFileSync(path.join(paths.health.logsDir, "daemon.log"), "utf8");
	assert.match(log, /"event":"downtime","kind":"none"/);
});

test("a pinned daemon never uninstalls when its source path is missing", async () => {
	const f = fixture();
	fs.mkdirSync(f.paths.health.appDir, { recursive: true });
	fs.writeFileSync(f.paths.health.currentFile, JSON.stringify({ channel: "pinned", source: path.join(f.paths.healthHome, "missing") }));
	const removed = [];
	const result = await runDaemon({
		proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 60_000 }, clock: f.clock,
		overrides: { env: { OMO_HEALTH_ORPHAN_GRACE_MS: "1" }, procs: { kind: "fake" }, createEngine: f.fakeEngine, regRunner: (args) => (removed.push(args), { status: 0 }), sleep: async () => {} },
	});
	assert.equal(result.reason, "idle-no-omo-hosts");
	assert.deepEqual(removed, []);
});

test("a pending v3 reconciliation does not delay the next board for a verified 31.5 MiB live append", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-usage-budget-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	const start = Date.now();
	const cwd = path.join(root, "proj");
	const dir = path.join(paths.sessionsDir, projectKeyOf(cwd));
	const file = path.join(dir, "2026-09-28T12-00-00-000Z_m1.jsonl");
	const assistant = (input) => E.assistant({ ms: start, usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const header = (id, timestamp) => ({ type: "session", version: 3, id, cwd, timestamp: new Date(timestamp).toISOString() });
	writeJsonl(file, [header("m1", start), assistant(10)]);
	let ticks = 0;
	const clock = { now: () => start + ticks * 60_000 };
	const index = createUsageIndex({ file: paths.health.usageIndexFile, clock });
	index.update(sub("m1", cwd), file, { kind: "main" });
	assert.equal(index.get(key("m1", cwd)).published.total, 10);
	index.save();
	const marker = path.join(paths.health.sessionsDir, BACKFILL_MARKER);
	fs.writeFileSync(marker, JSON.stringify({ v: 2 }));
	for (let i = 0; i < 6; i++) {
		writeJsonl(path.join(dir, `old-${i}.jsonl`), [header(`old-${i}`, start - 3_600_000), " ".repeat(320 * 1024)]);
	}
	const initialSize = fs.statSync(file).size;
	const finalLine = `${JSON.stringify(assistant(20))}\n`;
	const appendBytes = 31.5 * 1024 * 1024;
	const padding = Buffer.alloc(1024 * 1024, 32);
	padding[padding.length - 1] = 10;
	for (let i = 0; i < 31; i++) fs.appendFileSync(file, padding);
	fs.appendFileSync(file, padding.subarray(0, appendBytes - 31 * padding.length - finalLine.length - 1));
	fs.appendFileSync(file, `\n${finalLine}`);
	assert.equal(fs.statSync(file).size - initialSize, appendBytes);

	const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
	const boards = [];
	const versions = [];
	const result = await runDaemon({
		proc: fakeProc(), paths, clock, config: DEFAULT_CONFIG,
		overrides: {
			procs: { kind: "fake" }, env: {},
			createEngine: () => ({
				async tick() {
					ticks++;
					return { findings: [], world: makeWorld({ now: clock.now(), procsFresh: true,
						sessions: [sessionState({ id: "m1", file, kind: "main", cwd, startedMs: start })],
						sensors: [{ sessionId: "m1", pid: 4321, ts: clock.now(), idle: true }] }) };
				},
				table: { all: () => [] }, close() {},
			}),
			sleep: async () => {
				boards.push(read(paths.health.sessionsSnapshotFile).groups.flatMap((g) => g.sessions).find((row) => row.sessionId === "m1"));
				versions.push(read(marker).v);
				if (ticks === 2) fs.writeFileSync(paths.health.stoppedFile, "");
			},
		},
	});
	assert.equal(result.reason, "stopped-file");
	assert.equal(boards[0].tokens.total, 30, "the next board includes every token in the live append");
	assert.equal(boards[0].tokensPending, false);
	assert.deepEqual(versions, [2, 3], "reconciliation stays pending on the busy tick and completes on the idle tick");
});

test("the daemon indexes a live session's tokens into sessions/usage.json and puts them on the board", async () => {
	const start = Date.parse("2026-09-28T12:00:00Z");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-usage-"));
	const paths = resolvePaths({ USERPROFILE: root, OMO_HEALTH_HOME: path.join(root, "health") });
	const file = path.join(paths.sessionsDir, projectKeyOf("C:/dev/proj"), "2026-09-28T12-00-00-000Z_m1.jsonl");
	writeJsonl(file, [E.assistant({ ms: start, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } })]);
	let ticks = 0;
	const clock = { now: () => start + ticks * 60_000 };
	const reader = () =>
		makeWorld({
			now: clock.now(),
			procsFresh: true,
			sessions: [sessionState({ id: "m1", file, kind: "main", cwd: "C:\\dev\\proj", startedMs: start - 1000 })],
			sensors: [{ sessionId: "m1", pid: 4321, ts: clock.now(), idle: true }],
		});
	const engine = () => ({
		async tick() {
			ticks++;
			return { findings: [], world: reader() };
		},
		table: { all: () => [] }, close() {},
	});
	await runDaemon({ proc: fakeProc(), paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock, overrides: { procs: { kind: "fake" }, createEngine: engine, env: {} } });

	const entry = (await import("../src/usage-index.mjs")).readUsageIndex(paths.health.usageIndexFile).get(key("m1", "C:/dev/proj"));
	assert.equal(entry.complete, true);
	assert.equal(entry.published.total, 15);
	assert.equal(entry.published.input, 10);
	const board = JSON.parse(fs.readFileSync(paths.health.sessionsSnapshotFile, "utf8"));
	const row = board.groups.flatMap((g) => g.sessions).find((session) => session.sessionId === "m1");
	assert.equal(row.tokens.total, 15, "status/_sessions.json carries the token total");
	assert.equal(row.tokensPending, false);
});

test("128 simultaneous live ends read at most one ledger day plus their appended lines", async (t) => {
	const { paths } = fixture();
	const start = Date.UTC(2026, 8, 28, 12);
	const dayFile = path.join(paths.health.sessionsDir, "ended-2026-09-28.jsonl");
	const seed = `${JSON.stringify({ sessionId: "seed", endedMs: start, reason: "x".repeat(128 * 1024) })}\n`;
	const seedBytes = Buffer.byteLength(seed);
	const cwd = path.join(path.dirname(paths.healthHome), "project");
	const parent = sessionState({ id: "parent", cwd, startedMs: start });
	const tasks = Array.from({ length: 128 }, (_, i) => taskRecord({
		taskId: `st_burst_${i}`, childSessionId: `child-${i}`, parentSessionId: parent.id,
		rootSessionId: parent.id, spawnCwd: cwd,
	}));
	const fds = new Set();
	const { openSync, readSync, closeSync } = fs;
	let tick = 0;
	const ledgerBytes = [0, 0, 0, 0];
	t.mock.method(fs, "openSync", (file, flags, ...args) => {
		const fd = openSync(file, flags, ...args);
		if (file === dayFile && flags === "r") fds.add(fd);
		return fd;
	});
	t.mock.method(fs, "readSync", (fd, ...args) => {
		const n = readSync(fd, ...args);
		if (fds.has(fd)) ledgerBytes[tick] += n;
		return n;
	});
	t.mock.method(fs, "closeSync", (fd) => {
		fds.delete(fd);
		return closeSync(fd);
	});
	const clock = { now: () => start + tick * 60_000 };
	t.mock.method(Date, "now", clock.now);
	const transcripts = tasks.map(({ taskId, childSessionId }) => path.join(cwd, ".omo", "senpi-task", "children", taskId,
		"sessions", taskId, `2026-09-28T12-00-00-000Z_${childSessionId}.jsonl`));
	const createEngine = () => ({
		async tick() {
			tick++;
			if (tick === 2) {
				fs.mkdirSync(paths.health.sessionsDir, { recursive: true });
				fs.writeFileSync(dayFile, seed);
			}
			if (tick === 3) {
				for (const [i, file] of transcripts.entries()) {
					writeJsonl(file, [E.assistant({ ms: start, usage: { input: i + 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } })]);
				}
			}
			const world = makeWorld({
				now: clock.now(), procsFresh: true, sessions: [parent],
				sensors: [{ sessionId: parent.id, pid: 4321, ts: clock.now(), idle: true }],
				tasks: tick === 1 ? tasks : tick === 2 ? tasks.map((task) => ({
					...task, status: "completed", terminal: true, active: false, terminalAtMs: clock.now(),
				})) : [],
			});
			return { findings: [], world };
		},
		table: { all: () => [] }, close() {},
	});
	await runDaemon({
		paths, clock, proc: fakeProc(), config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 },
		overrides: { createEngine, env: {}, procs: { kind: "fake" }, sleep: async () => {} },
	});
	t.mock.restoreAll();
	const appended = fs.readFileSync(dayFile).subarray(seedBytes);
	const rows = appended.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	assert.deepEqual(rows.map((row) => row.sessionId).sort(), tasks.map((task) => task.childSessionId).sort());
	t.diagnostic(`append=${ledgerBytes[2]} B, drain=${ledgerBytes[3]} B, seed=${seedBytes} B, appended=${appended.length} B`);
	assert.ok(ledgerBytes[2] <= seedBytes + appended.length, `append read ${ledgerBytes[2]} ledger bytes`);
	assert.ok(ledgerBytes[3] <= appended.length, `drain read ${ledgerBytes[3]} ledger bytes`);
	const index = (await import("../src/usage-index.mjs")).readUsageIndex(paths.health.usageIndexFile);
	for (const [i, task] of tasks.entries()) {
		const entry = index.get(subjectKey(subjectOf(rows.find((row) => row.sessionId === task.childSessionId))));
		assert.equal(entry?.published?.total, i + 1, task.childSessionId);
		assert.equal(entry.file, transcripts[i]);
	}
});

test("a bad live end logs its own append failure without discarding valid siblings", async () => {
	const { paths } = fixture();
	const start = Date.UTC(2026, 8, 28, 12);
	let tick = 0;
	const clock = { now: () => start + tick * 60_000 };
	const parent = sessionState({ id: "parent", startedMs: start });
	const tasks = ["good1", "bad", "good2"].map((id) => taskRecord({
		taskId: `st_${id}`, childSessionId: id, parentSessionId: parent.id, rootSessionId: parent.id,
	}));
	const createEngine = () => ({
		async tick() {
			tick++;
			return { findings: [], world: makeWorld({
				now: clock.now(), procsFresh: true, sessions: [parent],
				sensors: [{ sessionId: parent.id, pid: 4321, ts: clock.now(), idle: true }],
				tasks: tick === 1 ? tasks : tick === 2 ? tasks.map((task) => ({
					...task, status: "completed", terminal: true, active: false,
					terminalAtMs: task.childSessionId === "bad" ? 1e20 : clock.now(),
				})) : [],
			}) };
		},
		table: { all: () => [] }, close() {},
	});
	await runDaemon({
		paths, clock, proc: fakeProc(), config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 },
		overrides: { createEngine, env: {}, procs: { kind: "fake" }, sleep: async () => {} },
	});
	const log = fs.readFileSync(path.join(paths.health.logsDir, "daemon.log"), "utf8");
	assert.match(log, /session_ended_write_failed[^\n]*"sessionId":"bad"[^\n]*Invalid time value/);
	assert.doesNotMatch(log, /session_board_failed/);
	const { readEnded } = await import("../src/session-ledger.mjs");
	assert.deepEqual(readEnded(paths).map(({ sessionId }) => sessionId), ["good1", "good2"]);
});

test("the idle exit is held while the auditor is busy, and the auditor ticks on the daemon clock in every mode", async () => {
	const f = fixture();
	const ticked = [];
	let factoryOptions;
	const createAuditor = (options) => {
		factoryOptions = options;
		return { tick: (now) => ticked.push(now), busy: () => f.ticks < 5 };
	};
	const result = await runDaemon({ proc: fakeProc(), paths: f.paths, mode: "shadow", config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine: f.fakeEngine, createAuditor, env: {} } });
	assert.equal(result.reason, "idle-no-omo-hosts");
	assert.equal(f.ticks, 5, "without the hold the daemon would leave after 3 ticks");
	assert.equal(ticked.length, 5);
	assert.deepEqual(ticked, ticked.toSorted((a, b) => a - b));
	assert.equal(factoryOptions.paths, f.paths);
	assert.equal(typeof factoryOptions.runner.poll, "function");
});

test("a throwing audit tick is logged as audit_tick_failed and the daemon keeps running", async () => {
	const f = fixture();
	const createAuditor = () => ({
		tick() {
			throw new Error("audit boom");
		},
		busy: () => false,
	});
	const result = await runDaemon({ proc: fakeProc(), paths: f.paths, config: { ...DEFAULT_CONFIG, idleExitMs: 2 * 60_000 }, clock: f.clock, overrides: { procs: { kind: "fake" }, createEngine: f.fakeEngine, createAuditor, env: {} } });
	assert.equal(result.reason, "idle-no-omo-hosts");
	assert.equal(f.ticks, 3);
	const log = fs.readFileSync(path.join(f.paths.health.logsDir, "daemon.log"), "utf8");
	assert.match(log, /audit_tick_failed/);
});

test("audit survivor lookup does not stall token publication or release the audit slot", { timeout: 10_000 }, async (t) => {
	const { paths } = fixture();
	const start = Date.UTC(2026, 8, 28, 12);
	const file = path.join(paths.sessionsDir, projectKeyOf("C:/dev/proj"), "2026-09-28T12-00-00-000Z_m1.jsonl");
	const line = (input) => E.assistant({ ms: start, usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } });
	writeJsonl(file, [line(10)]);
	const jobId = "prior-audit";
	const jobDir = path.join(paths.health.jobsDir, jobId);
	const recordFile = path.join(paths.health.auditsDir, `${auditFileKey(sub("m1", "C:/dev/proj"))}.json`);
	const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
	const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
	fs.mkdirSync(jobDir, { recursive: true });
	fs.mkdirSync(paths.health.auditsDir, { recursive: true });
	write(recordFile, { v: 1, ...sub("m1", "C:/dev/proj"), status: "running", jobId, startedMs: start, launchMs: start });
	write(path.join(jobDir, "meta.json"), {
		kind: "audit", pid: 70000, startedMs: start, timeoutMs: 900_000,
		args: laneArgs({ model: "p/reviewer", bundleFile: path.join(jobDir, "bundle.md"), sessionId: "prior-lane" }),
	});
	write(path.join(jobDir, "exit.json"), { code: 1 });
	const budget = { day: "2026-09-28", count: 1, jobs: [jobId] };
	write(paths.health.auditBudgetFile, budget);
	requestAudit(paths, sub("next", "C:/dev/proj"), start);

	const signal = new Int32Array(new SharedArrayBuffer(4));
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	let syncWait;
	let lookups = 0;
	const lookup = (command, args) => {
		assert.equal(command, "powershell.exe");
		assert.match(args.at(-1), /Get-CimInstance.*CommandLine/);
		lookups++;
		entered.resolve();
	};
	t.mock.method(childProcess, "execFileSync", (command, args) => {
		lookup(command, args);
		// The baseline cannot get back to the code that signals this gate.
		syncWait = Atomics.wait(signal, 0, 0, 750);
		return "";
	});
	t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
		lookup(command, args);
		assert.equal(options.timeout, 15_000);
		void release.promise.then(() => callback(null, "", ""));
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	let ticks = 0;
	let preparations = 0;
	const clock = { now: () => start + ticks * 60_000 };
	const createEngine = () => ({
		async tick() {
			ticks++;
			return { findings: [], world: makeWorld({
				now: clock.now(), procsFresh: true,
				sessions: [sessionState({ id: "m1", file, kind: "main", cwd: "C:\\dev\\proj", startedMs: start - 1000 })],
				sensors: [{ sessionId: "m1", pid: 4321, ts: clock.now(), idle: true }],
			}) };
		},
		table: { all: () => [] }, close() {},
	});
	const result = await runDaemon({
		proc: fakeProc(), paths, clock, config: { ...DEFAULT_CONFIG, audit: { ...DEFAULT_CONFIG.audit, enabled: true } },
		overrides: {
			procs: { kind: "fake" }, createEngine, env: {},
			createAuditor: (options) => createAuditor({
				...options, createWorker() {
					preparations++;
					return { on() {}, ref() {}, postMessage() {}, terminate() {} };
				},
			}),
			sleep: async () => {
				if (ticks <= 2) {
					await entered.promise;
					assert.equal(syncWait, undefined, "the daemon reached its next tick boundary before the lookup gate timed out");
					const board = read(paths.health.sessionsSnapshotFile);
					const row = board.groups.flatMap((g) => g.sessions).find((session) => session.sessionId === "m1");
					assert.equal(row.tokens.total, ticks === 1 ? 10 : 30);
					assert.equal(read(recordFile).status, "running");
					assert.equal(read(path.join(paths.health.auditsDir, `${auditFileKey(sub("next", "C:/dev/proj"))}.json`)).status, "queued");
					assert.deepEqual(read(paths.health.auditBudgetFile), budget);
					assert.equal(preparations, 0);
					assert.equal(lookups, 1, "a pending lookup is not repeated even after the next poll interval");
					if (ticks === 1) fs.appendFileSync(file, `${JSON.stringify(line(20))}\n`);
					else {
						Atomics.store(signal, 0, 1);
						Atomics.notify(signal, 0);
						release.resolve();
						await setImmediate();
						assert.equal(read(recordFile).status, "running", "only a tick consumes the result");
					}
				} else if (ticks === 3) {
					assert.deepEqual([read(recordFile).status, read(recordFile).reason], ["failed", "exit-1"]);
					assert.deepEqual(read(paths.health.auditBudgetFile), budget);
				} else {
					assert.equal(preparations, 1, "confirmed absence lets the second audit proceed");
					fs.writeFileSync(paths.health.stoppedFile, "");
				}
			},
		},
	});
	assert.equal(result.reason, "stopped-file");
});
