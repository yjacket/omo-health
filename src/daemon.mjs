import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeLedgers } from "./align/ledger.mjs";
import { isOurDaemon, killHungHolder } from "./death.mjs";
import { acceptReports, importLegacyIntake } from "./reports/intake.mjs";
import { appendDecision } from "./decisions.mjs";
import { VERSION } from "./version.mjs";
import { createLogger } from "./log.mjs";
import { createNotifier } from "./act/notify.mjs";
import { hasPendingParks } from "./act/park-resume.mjs";
import { readPause } from "./control.mjs";
import { revertSettings } from "./act/config-revert.mjs";
import { LogCollector } from "./collect/logs.mjs";
import { createProcessSource } from "./collect/procs.mjs";
import { currentDowntime } from "./collect/downtime.mjs";
import { SessionRegistry } from "./collect/sessions.mjs";
import { createTranscriptIndex } from "./collect/transcripts.mjs";
import { createConfigTracker } from "./collect/config-files.mjs";
import { createConfigReloader, detectorThresholdsHash } from "./config-reload.mjs";
import { readAuthBlocks } from "./collect/secrets.mjs";
import { createOmoLoginSource } from "./collect/omo-login.mjs";
import { createEngine, loadDetectors } from "./engine.mjs";
import { createEvidence } from "./evidence.mjs";
import { createAnalyst, parseAnalystOutput, unavailableReason } from "./judge/analyst.mjs";
import { AUDIT_CONTRACT, createAuditor } from "./auditor.mjs";
import { createRunner } from "./runner.mjs";
import { AUDIT_CONTRACT as BUDGET_AUDIT_CONTRACT, AUDIT_JOB_KIND, DIGEST_JOB_KIND } from "./budget/audit-job.mjs";
import { createBudgetOffice } from "./budget/office.mjs";
import { countTempFiles, createBaseline } from "./baseline.mjs";
import { closeDb, createMaintainer, openDb } from "./db/db.mjs";
import { gate } from "./judge/policy.mjs";
import { isSenpiHost } from "./state.mjs";
import { launchDaemon } from "./launch.mjs";
import { createInvestigations } from "./investigations.mjs";
import { pruneHome } from "./retention.mjs";
import { backfillOnce } from "./session-backfill.mjs";
import { buildSessionSnapshot, detectEnded } from "./session-board.mjs";
import { appendEndedBatch, ENDED_LOCATION, streamEnded } from "./session-ledger.mjs";
import { worldLiveOwners } from "./session-subject.mjs";
import { createSessionFileLocator } from "./collect/session-files.mjs";
import { createUsageIndex, USAGE_TICK_BYTES } from "./usage-index.mjs";
import { createUsageTracker } from "./usage-tracker.mjs";
import { atomicWriteJson, ensureDir, readJsonSafe, statSafe } from "./util/fsx.mjs";
import { pathKey } from "./paths.mjs";
import { defaultRegRunner, RUN_KEY, runValueName } from "./install.mjs";

export { VERSION } from "./version.mjs";

function pidAlive(pid) {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

const LOCK_HEARTBEAT_GRACE_MS = 5 * 60_000;
const LOCK_STARTUP_GRACE_MS = 60_000;
/** At most one handover per this window: the sensor that wins the respawn race may run non-elevated too. */
const ELEVATE_BACKOFF_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** A board snapshot left by the previous daemon this recent still tells which sessions ended across the restart. */
const BOARD_RESUME_MS = 10 * 60_000;

/** Old per-session files go; what went is logged. Never throws. */
function runRetention(paths, now, log) {
	try {
		const { removed, errors } = pruneHome(paths, now);
		const kinds = {};
		for (const item of removed) kinds[item.kind] = (kinds[item.kind] ?? 0) + 1;
		log.info("retention_pruned", { removed: removed.length, kinds, errors: errors.length, firstError: errors[0]?.message });
	} catch (error) {
		log.error("retention_failed", { error: error.message });
	}
}

/**
 * Windows mandatory integrity: a non-elevated daemon cannot terminate an elevated process, so it cannot clean up
 * after elevated omo sessions (live 2026-09-29: medium daemon, elevated senpi hosts; D16 found nothing, taskkill was
 * denied). A senpi host with a fresh sensor above the daemon's own integrity is the target of a handover: the daemon
 * exits ("elevate"), boot does not relaunch it, and a sensor respawns it through WMI at the sensor's own integrity.
 * @returns {{pid: number, sessionId: string, il: number, own: number}|undefined}
 */
export function elevationTarget(world) {
	const own = world?.procs?.integrity;
	if (!Number.isInteger(own) || !world.sensors) return undefined;
	for (const hb of world.sensors.values()) {
		if (!world.sensorFor(hb.sessionId)) continue;
		const host = world.procs.get(hb.pid);
		if (host && isSenpiHost(host) && Number.isInteger(host.il) && host.il > own) return { pid: host.pid, sessionId: hb.sessionId, il: host.il, own };
	}
	return undefined;
}

/**
 * The lock holder is our daemon only if its PID is alive AND the heartbeat names that PID and is recent
 * (or the holder started moments ago and has not heartbeated yet). A lock left by a hard exit whose PID
 * now belongs to an unrelated process fails this, so `stop`/`uninstall` never kill it and a new daemon
 * takes the lock over.
 */
function lockHolderLive(paths, lock, now) {
	if (!lock?.pid || !pidAlive(lock.pid)) return false;
	const hb = readJsonSafe(paths.health.daemonJson);
	if (hb?.pid === lock.pid && now - (hb.ts ?? 0) < LOCK_HEARTBEAT_GRACE_MS) return true;
	return Number.isFinite(lock.startedMs) && now - lock.startedMs >= 0 && now - lock.startedMs < LOCK_STARTUP_GRACE_MS;
}

/** Single-instance lock: exclusive create; a lock whose owner is not a live daemon is taken over. */
export function acquireLock(paths, now = Date.now(), deathOptions) {
	ensureDir(paths.healthHome);
	const record = { pid: process.pid, startedMs: now };
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			fs.writeFileSync(paths.health.lockFile, JSON.stringify(record), { flag: "wx" });
			return { ok: true };
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			const holder = readJsonSafe(paths.health.lockFile);
			if (!holder?.pid) {
				// Exclusive create makes the path visible before the owner record is written.
				const stat = statSafe(paths.health.lockFile);
				if (!stat) continue;
				if (now - stat.mtimeMs < LOCK_STARTUP_GRACE_MS) return { ok: false, holder };
			} else if (holder.pid !== process.pid) {
				const live = lockHolderLive(paths, holder, now);
				const hb = readJsonSafe(paths.health.daemonJson);
				if (pidAlive(holder.pid) && hb?.pid === holder.pid && now - hb.ts > 3 * 60_000 && isOurDaemon(holder.pid, deathOptions?.exec)) {
					if (!killHungHolder(paths, holder, now, deathOptions)) return { ok: false, holder };
				} else if (live) return { ok: false, holder };
			}
			try {
				fs.unlinkSync(paths.health.lockFile);
			} catch {
				// raced with another starter; retry once
			}
		}
	}
	return { ok: false, holder: readJsonSafe(paths.health.lockFile) };
}

export function releaseLock(paths) {
	const holder = readJsonSafe(paths.health.lockFile);
	if (holder?.pid === process.pid) {
		try {
			fs.unlinkSync(paths.health.lockFile);
		} catch {
			// ignore
		}
	}
}

export function daemonState(paths, now = Date.now()) {
	const hb = readJsonSafe(paths.health.daemonJson);
	const lock = readJsonSafe(paths.health.lockFile);
	const running = lockHolderLive(paths, lock, now);
	return { running, pid: running ? lock.pid : undefined, heartbeat: hb, stopped: Boolean(statSafe(paths.health.stoppedFile)), paused: readJsonSafe(paths.health.pauseFile) ?? (statSafe(paths.health.pauseFile) ? {} : undefined) };
}

function pruneDeaths(paths, now, retentionDays) {
	const cutoff = now - retentionDays * 24 * 60 * 60_000;
	try {
		for (const name of fs.readdirSync(paths.health.deathsDir)) {
			const file = path.join(paths.health.deathsDir, name);
				let stat;
				try {
					stat = fs.statSync(file);
				} catch (error) {
					if (error.code === "ENOENT") continue;
					throw error;
				}
				if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(file);
		}
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

function createSelfStats() {
	let lastCpu = process.cpuUsage();
	let lastAt = process.hrtime.bigint();
	return () => {
		const cpu = process.cpuUsage();
		const at = process.hrtime.bigint();
		const wallMs = Number(at - lastAt) / 1e6;
		const usedMs = (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000;
		lastCpu = cpu;
		lastAt = at;
		return { rssBytes: process.memoryUsage().rss, cpuFrac: wallMs > 0 ? usedMs / wallMs : 0 };
	};
}

/**
 * Run the supervisor in this process until stopped (plan todo 11):
 * lock, heartbeat every tick, `stopped` file honoured, idle exit when no omo
 * host has been alive for config.idleExitMs.
 */
export async function runDaemon({ paths, config: injectedConfig, mode, clock = { now: () => Date.now() }, uptimeMs = os.uptime() * 1000, echo = false, overrides = {}, configEnv, proc = process } = {}) {
	// The reloader updates this copy in place; everything built below holds it (or its sub-objects).
	const config = structuredClone(injectedConfig);
	ensureDir(paths.healthHome);
	/**
	 * C7 (plan todo 7): what omo-limitless reads before it lets a session wait on a goal. `wakeReady` is exactly what
	 * `gate()` answers for a goal-wake request on a main session - probed on a copy of the config whose actionScope is
	 * emptied, because the scope is per-session and travels separately as `actionScope`. The capability follows
	 * goalLiveness.enabled; without it the block is absent, so a watcher never takes a hold from this daemon.
	 */
	const goalLivenessFields = () => {
		if (config.goalLiveness?.enabled !== true) return { capabilities: ["park-resume"] };
		const probeConfig = { ...config, actionScope: [] };
		const verdict = gate(
			{ kind: "goal-wake", key: "goal-liveness-probe" },
			{ mode: mode ?? config.mode, paused: readPause(paths, clock.now()), config: probeConfig, executed: new Set(), subject: {}, subjectKind: "main" },
		);
		return { capabilities: ["park-resume", "goal-liveness"], goalLiveness: { wakeReady: verdict === "execute", actionScope: config.actionScope?.length ? [...config.actionScope] : null } };
	};
	const log = createLogger({ file: `${paths.health.logsDir}/daemon.log`, clock, echo });
	const env = overrides.env ?? process.env;
	const regRunner = overrides.regRunner ?? defaultRegRunner;
	const sleep = overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const explicitConfig = process.argv.indexOf("--config");
	const configArgs = explicitConfig >= 0 && process.argv[explicitConfig + 1] ? ["--config", process.argv[explicitConfig + 1]] : [];
	const elevateFile = path.join(paths.healthHome, "elevate.json");
	// Old layout (Run value, sensor or `start` pointing at a checkout): hand over to the installed release through boot.
	const installed = readJsonSafe(paths.health.currentFile);
	if (installed?.channel && installed.channel !== "dev" && typeof installed.root === "string" && pathKey(installed.root) !== pathKey(paths.repoRoot) && !env.OMO_HEALTH_VIA_BOOT) {
		if (statSafe(paths.health.bootFile)) {
			const launched = await (overrides.launch ?? launchDaemon)({ script: paths.health.bootFile, extraArgs: configArgs, env });
			log.info("daemon_redirect", { from: paths.repoRoot, to: installed.root, via: launched?.via, pid: launched?.pid });
			return { exitCode: 0, reason: "redirect" };
		}
		log.warn("daemon_redirect_skipped", { missing: paths.health.bootFile, root: installed.root });
	}
	const lock = acquireLock(paths, clock.now(), { tickWaitMs: config.analyst?.timeoutMs });
	if (!lock.ok) {
		log.info("already_running", { holder: lock.holder });
		return { exitCode: 0, reason: "already-running", holder: lock.holder };
	}
	// Read the gap before this start overwrites the heartbeat or the engine saves state (D23).
	// A downtime record that cannot be written costs the notice, never the start.
	let downtime;
	try {
		downtime = currentDowntime({ paths, now: clock.now(), uptimeMs, config });
		log.info("downtime", { kind: downtime?.kind ?? "none", gapMs: downtime?.gapMs });
	} catch (error) {
		log.error("downtime_error", { error: String(error?.message ?? error) });
	}
	pruneDeaths(paths, clock.now(), config.history.retentionDays);
	// Plan todo 7: every start of this version records info-level findings, so a session record can tell whether
	// the period it covers had that history (coverage.infoFindings). Logging only; no action depends on it.
	try {
		appendDecision(paths, { event: "coverage", infoFindings: true });
	} catch (error) {
		log.error("coverage_decision_failed", { error: String(error?.message ?? error) });
	}
	runRetention(paths, clock.now(), log);
	let lastRetentionMs = clock.now();
	// Reports queued under the old layout (care/intake) join the intake queue once; the legacy directory goes.
	try {
		const imported = importLegacyIntake(paths, path.join(paths.health.legacyCareDir, "intake"));
		if (imported) log.info("legacy_intake_imported", { files: imported });
	} catch (error) {
		log.error("legacy_intake_import_failed", { error: error.message });
	}
	const procs = overrides.procs ?? createProcessSource({ binDir: paths.health.binDir, log });
	// Evidence snapshots: of opened findings (after each tick), of reports, and of a judged subject for its triage bundle (#55 B).
	const evidence = createEvidence({ paths });
	log.info("process_worker", { kind: procs.kind });
	// The local history DB: this daemon is its single writer. A DB that cannot open never stops supervision (the baseline
	// then runs in memory and logs baseline_db_failed).
	let db = null;
	let dbError;
	try {
		db = openDb({ file: paths.health.dbFile });
	} catch (error) {
		dbError = error;
	}
	const dbMaintainer = db ? createMaintainer({ db, config, clock, log }) : undefined;
	const omoLogin = createOmoLoginSource({ file: paths.health.omoLoginFile, authFile: paths.authFile, clock, log });
	const buildEngine = async () => (overrides.createEngine ?? createEngine)({
		paths,
		config,
		clock,
		log,
		mode,
		detectors: await loadDetectors(),
		sources: {
			procs,
			registry: new SessionRegistry({ paths, config, clock, log }),
			logs: new LogCollector({ logsDir: paths.logsDir }),
			transcripts: createTranscriptIndex({ claudeProjectsDir: paths.claudeProjectsDir, clock }),
			config: createConfigTracker({ paths, clock: () => clock.now(), config: config.config }),
			secrets: () => ({ authBlocks: readAuthBlocks(paths.authFile), omoLogin: omoLogin() }),
		},
		actors: {
			// The category-lane analyst (omo -p): a runner job the engine polls; analyst.enabled switches it without a restart.
			analyst: createAnalyst({ config, paths, clock, log, runner: createRunner({ paths, clock, contracts: { analyst: { parse: parseAnalystOutput, unavailableReason } } }) }),
			// The budget office (C-office) on the same DB; its tick is a no-op while budget.enabled is off (hot reload). The
			// kind-level audit contract lets a restarted daemon read an audit that finished while it was down. No DB, no office.
			budget: db ? createBudgetOffice({ paths, db, clock, config, runner: createRunner({ paths, clock, contracts: { [AUDIT_JOB_KIND]: BUDGET_AUDIT_CONTRACT, [DIGEST_JOB_KIND]: BUDGET_AUDIT_CONTRACT } }) }) : undefined,
			evidence,
			db,
			// #55 C: this machine's usual rates per owner, saved in the DB's baseline_samples; deviations only ask for an earlier look.
			baseline: createBaseline({ paths, config, clock, log, db, dbError, tempFiles: () => countTempFiles(os.tmpdir()) }),
			notifier: createNotifier({ paths, clock, config, log }),
			revert: revertSettings,
		},
		options: { selfStats: createSelfStats(), downtime },
	});
	let engine;
	try {
		engine = await buildEngine();
	} catch (error) {
		// The loop's finally never runs: free the DB files (Windows keeps them locked) and the lock for the next start.
		closeDb(db);
		releaseLock(paths);
		throw error;
	}
	// Records and D15 memory survive restarts (updates restart the daemon), so open findings re-send nothing.
	const saveEngineState = () => {
		if (!engine.snapshotState) return;
		try {
			atomicWriteJson(paths.health.stateFile, engine.snapshotState());
		} catch (error) {
			log.error("state_save_failed", { error: error.message });
		}
	};
	try {
		const restored = engine.restoreState?.(readJsonSafe(paths.health.stateFile), clock.now());
		if (restored !== undefined) log.info("state_restored", { records: restored });
	} catch (error) {
		log.error("state_restore_failed", { error: error.message });
	}
	// Opt-in (main passes configEnv): tests that inject a config must not have it replaced by a file.
	const reloader = configEnv ? createConfigReloader({ paths, env: configEnv, config, mode, clock, log }) : undefined;
	let lastStateSaveMs = clock.now();
	let stopping = false;
	const ledgerCache = new Map();
	const boardInvestigations = createInvestigations({ paths, clock });
	// Plan todo 5: the token index and its tracker. This process is the only writer of usage.json; the
	// daemon shares one 32 MiB transcript budget per tick between usage tracking and reconciliation.
	const usageIndex = createUsageIndex({ file: paths.health.usageIndexFile, clock, log });
	const usageTracker = createUsageTracker({ paths, index: usageIndex, locator: createSessionFileLocator({ paths, clock, indexedEntry: (subject) => usageIndex.getForSubject(subject) }), clock, log });
	// Plan todo 12: owner-requested audits (display-only, so they run in shadow mode too); one runs at a time.
	const auditor = (overrides.createAuditor ?? createAuditor)({ paths, config, clock, log, env, index: usageIndex, runner: createRunner({ paths, clock, contracts: { audit: AUDIT_CONTRACT } }) });
	const savedBoard = readJsonSafe(paths.health.sessionsSnapshotFile);
	let prevBoard = savedBoard?.v === 1 && clock.now() - (savedBoard.ts ?? 0) <= BOARD_RESUME_MS ? savedBoard : undefined;
	let backfilled = false;
	const backfillProgress = {};
	const daemonStartedMs = clock.now();
	let lastHostSeenMs = clock.now();
	const lastElevate = readJsonSafe(elevateFile)?.atMs;
	let lastElevateMs = Number.isFinite(lastElevate) ? lastElevate : -Infinity;
	const shutdown = (reason) => {
		if (stopping) return;
		stopping = true;
		log.info("daemon_stopping", { reason });
	};
	const processHandlers = {
		SIGINT: () => shutdown("SIGINT"),
		SIGTERM: () => shutdown("SIGTERM"),
		uncaughtException: (error) => log.error("uncaught", { error: error.message, stack: String(error.stack).slice(0, 800) }),
		unhandledRejection: (error) => log.error("unhandled_rejection", { error: String(error?.message ?? error) }),
	};
	for (const [event, handler] of Object.entries(processHandlers)) proc.on(event, handler);
	log.info("daemon_started", { pid: process.pid, mode: mode ?? config.mode, version: VERSION });
	let exitReason = "stopped";
	const stillOwnsLock = () => {
		if (exitReason === "lock-lost") return false;
		let holderPid;
		try {
			holderPid = JSON.parse(fs.readFileSync(paths.health.lockFile, "utf8").replace(/^\uFEFF/, ""))?.pid;
			if (!Number.isSafeInteger(holderPid) || holderPid <= 0 || holderPid === process.pid) return true;
		} catch (error) {
			// A sharing violation or incomplete record does not prove ownership changed.
			if (error.code !== "ENOENT") return true;
		}
		exitReason = "lock-lost";
		log.warn("daemon_lock_lost", { pid: process.pid, holderPid });
		return false;
	};
	let packageSourceMissingMs;
	let heartbeat;
	try {
		try {
			appendDecision(paths, {
				ts: new Date(daemonStartedMs).toISOString(), event: "config", result: "startup",
				thresholdsHash: detectorThresholdsHash(config),
			});
		} catch (error) {
			log.error("config_start_decision_failed", { error: error.message });
		}
		while (!stopping) {
			if (!stillOwnsLock()) break;
			const started = clock.now();
			if (statSafe(paths.health.stoppedFile)) {
				exitReason = "stopped-file";
				break;
			}
			const current = readJsonSafe(paths.health.currentFile);
			if (current?.channel === "package") {
				const sourceMissing = typeof current.source !== "string" || !fs.existsSync(current.source);
				if (!sourceMissing) packageSourceMissingMs = undefined;
				else {
					if (packageSourceMissingMs === undefined) packageSourceMissingMs = clock.now();
					const graceMs = Number(env.OMO_HEALTH_ORPHAN_GRACE_MS) || 20 * 60_000;
					if (clock.now() - packageSourceMissingMs >= graceMs) {
						regRunner(["delete", RUN_KEY, "/v", runValueName(env), "/f"]);
						fs.writeFileSync(paths.health.stoppedFile, "");
						exitReason = "package-removed";
						break;
					}
				}
			} else packageSourceMissingMs = undefined;
			// A tick can run long (a resume from sleep): its start goes into the heartbeat first, so a new starter's
			// hung-holder takeover (src/death.mjs) tells a long tick from a hung daemon.
			reloader?.check();
			if (heartbeat) atomicWriteJson(paths.health.daemonJson, { ...heartbeat, tickStartedMs: started, mode: mode ?? config.mode, ...goalLivenessFields(), ...(reloader ? { config: reloader.state() } : {}) });
			let result;
			try {
				result = await engine.tick();
			} catch (error) {
				log.error("tick_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
			}
			if (!stillOwnsLock()) break;
			try {
				if (result) writeLedgers(paths, result, clock.now(), ledgerCache);
			} catch (error) {
				log.error("ledger_write_failed", { error: error.message });
			}
			// Report intake must never stop supervision.
			try {
				const intake = acceptReports({ paths, atMs: clock.now(), tickResult: result, capture: evidence.capture });
				// A report whose claim write failed stays queued; the next tick accepts it (once).
				for (const failure of intake.failures) log.error("report_failed", failure);
				// Each recorded report is triaged on the next ticks and answered to the session that owns its subject (#60 item 5).
				for (const entry of intake.accepted) engine.triageReport?.(entry);
			} catch (error) {
				log.error("report_intake_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
			}
			// Evidence of an opened subagent finding fades within minutes; a failed snapshot must not stop supervision.
			try {
				evidence.tick(result);
			} catch (error) {
				log.error("evidence_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
			}
			// The session board: the live snapshot, and the sessions that ended since the last one.
			let usageBytes = 0;
			const liveOwners = result?.world ? worldLiveOwners(result.world) : undefined;
			if (result?.world) {
				try {
					const boardNow = clock.now();
					try {
						usageBytes = usageTracker.tick(result.world, { maxBytes: USAGE_TICK_BYTES }).bytesRead;
					} catch (error) {
						usageBytes = USAGE_TICK_BYTES;
						log.error("usage_tick_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
					}
					const board = buildSessionSnapshot(result.world, result.findings ?? [], boardInvestigations.list({ sinceMs: boardNow - 7 * DAY_MS }), boardNow, {
						tokensOf: usageTracker.tokensOf,
						liveOwners,
					});
					atomicWriteJson(paths.health.sessionsSnapshotFile, board);
					if (result.world.procsFresh !== false) {
						const records = detectEnded(prevBoard, board, result.world, boardNow);
						const queued = [];
						for (const [i, { appended, location, error, row }] of appendEndedBatch(paths, records, { nowMs: boardNow, liveRows: result.world.sessions.values() }).entries()) {
							const record = records[i];
							if (error) log.error("session_ended_write_failed", { sessionId: record.sessionId, error: error.message });
							if (appended) queued.push({ ...row, [ENDED_LOCATION]: location });
						}
						if (queued.length) usageTracker.queueLedger(queued);
						prevBoard = board;
					}
				} catch (error) {
					log.error("session_board_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
				}
			}
			try {
				auditor.tick(clock.now(), liveOwners);
			} catch (error) {
				log.error("audit_tick_failed", { error: error.message, stack: String(error.stack).slice(0, 800) });
			}
			// Publish first; reconciliation gets only the transcript bytes the tracker didn't use.
			if (!backfilled) {
				try {
					const summary = backfillOnce(paths, clock.now(), { maxBytes: USAGE_TICK_BYTES - usageBytes, progress: backfillProgress });
					backfilled = !summary.pending;
					if (summary.counts) log.info("session_backfill", { counts: summary.counts, errors: summary.errors.length, firstError: summary.errors[0] });
				} catch (error) {
					log.error("session_backfill_failed", { error: error.message });
				}
				if (backfilled) {
					try {
						usageTracker.queueLedger(streamEnded(paths, { sinceMs: clock.now() - 30 * DAY_MS, withLocation: true }));
					} catch (error) {
						log.error("usage_queue_failed", { error: error.message });
					}
				}
			}
			if (clock.now() - lastRetentionMs >= DAY_MS) {
				lastRetentionMs = clock.now();
				runRetention(paths, lastRetentionMs, log);
				try {
					usageIndex.prune(lastRetentionMs);
					usageTracker.queueLedger(streamEnded(paths, { sinceMs: lastRetentionMs - 30 * DAY_MS, withLocation: true }));
				} catch (error) {
					log.error("usage_queue_failed", { error: error.message });
				}
			}
			dbMaintainer?.tick(clock.now());
			if (clock.now() - lastStateSaveMs >= 60_000) {
				if (!stillOwnsLock()) break;
				lastStateSaveMs = clock.now();
				saveEngineState();
				try {
					usageIndex.save();
				} catch (error) {
					log.error("usage_save_failed", { error: error.message });
				}
			}
			const hosts = engine.table.all().filter(isSenpiHost).length;
			if (hosts > 0) lastHostSeenMs = clock.now();
			heartbeat = {
				pid: process.pid,
				ts: clock.now(),
				startedMs: daemonStartedMs,
				tickStartedMs: started,
				version: VERSION,
				root: paths.repoRoot,
				mode: mode ?? config.mode,
				tickMs: clock.now() - started,
				workerPid: procs.pid,
				integrity: engine.table.integrity,
				liveHosts: hosts,
				findings: result?.findings?.length,
				// omo-limitless parks a session (and exits) only when the running daemon can take it up.
				...goalLivenessFields(),
				...(reloader ? { config: reloader.state() } : {}),
			};
			if (!stillOwnsLock()) break;
			atomicWriteJson(paths.health.daemonJson, heartbeat);
			if (clock.now() - lastHostSeenMs > config.idleExitMs && !hasPendingParks(paths) && !auditor.busy()) {
				exitReason = "idle-no-omo-hosts";
				break;
			}
			// Only an acting daemon needs the rights; shadow never kills.
			const elevation = (mode ?? config.mode) === "auto" && clock.now() - lastElevateMs >= ELEVATE_BACKOFF_MS ? elevationTarget(result?.world) : undefined;
			if (elevation) {
				lastElevateMs = clock.now();
				atomicWriteJson(elevateFile, { atMs: lastElevateMs, pid: process.pid, integrity: elevation.own, host: elevation.pid, hostIntegrity: elevation.il, sessionId: elevation.sessionId });
				log.info("elevation_handover", elevation);
				exitReason = "elevate";
				break;
			}
			const wait = Math.max(1000, config.tickMs - (clock.now() - started));
			await sleep(wait);
		}
	} finally {
		// The real process keeps them until it exits: bin/ lets the event loop drain after this returns, and a late rejection
		// during cleanup must still be logged, not crash the daemon. An injected proc (tests) must not keep them.
		if (proc !== process) for (const [event, handler] of Object.entries(processHandlers)) proc.off(event, handler);
		if (stillOwnsLock()) {
			saveEngineState();
			try {
				usageIndex.save();
			} catch (error) {
				log.error("usage_save_failed", { error: error.message });
			}
		}
		await auditor.close?.();
		engine.close();
		closeDb(db);
		if (stillOwnsLock()) {
			// Finish publishing shutdown before a new starter can acquire the lock.
			try {
				const hb = readJsonSafe(paths.health.daemonJson) ?? {};
				atomicWriteJson(paths.health.daemonJson, { ...hb, stoppedMs: clock.now(), exitReason });
			} finally {
				releaseLock(paths);
			}
		}
		log.info("daemon_exit", { reason: exitReason });
	}
	return { exitCode: 0, reason: exitReason };
}
