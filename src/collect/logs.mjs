import path from "node:path";
import { JsonlTail } from "../util/tail.mjs";
import { toMs } from "../util/time.mjs";

/** Event names seen in omo 5 / senpi 2026.9.x logs (F-9). Anything else counts as drift. */
export const KNOWN_EVENTS = {
	"session.log": new Set([
		"claude_sdk_oauth_session_continuity",
		"claude_sdk_oauth_session_close",
		"claude_sdk_oauth_session_auth",
		"provider_error",
		"host_restart_resume_failed", // Normalized below and reported by D18, not format drift.
		"queue_enqueue",
		"compaction_start",
		"compaction_decision",
		"compaction_queue_restored",
		"todo_first_turn",
		"todo_owed_backstop_suppressed",
		"compaction_queue_enqueue",
		"claude_sdk_oauth_checkpoint_recovered",
		"claude_sdk_oauth_restored_transcript_orphan_tail",
		"resume_context_reduced",
		"session_title_failed",
		// senpi 2026.10.x (omo 5.1.44-5.1.48), info/debug: routine records.
		"model_change",
		"cursor_context_window_observed",
		"cursor_admission_truncated",
		"request_shape_recovery",
		"tool_placement_pinned",
		"tool_dispatch_observer_failed",
		// senpi 2026.10.x, warn: a step failed or was cut short. Known, so none counts as format drift.
		"clipboard_error",
		"compaction_queue_deferred",
		"compaction_model_fallback",
		"cursor_admission_over_budget",
		"external_delivery_start_failed",
		"offload_module_stuck",
		"engine_turn_record_write_failed",
		"prompt_rejected",
		"transcript_write_failed",
		"tool_dispatcher_close_failed",
		"tool_child_close_failed",
		"human_input_listener_failed",
		"resume_turn_send_failed",
		"held_command_failed",
		"run_resume_settle_failed",
		"session_hold_changed_failed",
		"lifecycle_goal_read_failed",
		"queued_input_outlived_run",
		"pending_input_clear_unrecorded",
		"abort_delivery_release_failed",
		"abort_release_failed",
		"input_release_settle_failed",
		"extension_handler_stalled",
		"turn_deadline_failed",
		"turn_deadline_record_failed",
		"turn_deadline_abort_failed",
		"turn_deadline_unsettled",
		"goal_continuation_record_write_failed",
		// senpi 2026.10.31-x (omo 5.1.57): a late agent_settled handler failed after the settle reached clients (warn),
		// a skill invoked twice in one prompt (debug), and a Claude CLI account profile not saved (info, bookkeeping).
		"agent_settled_handlers_failed",
		"skill_expansion_duplicate",
		"claude_cli_profile_write_failed",
		// senpi 2026.11.6-3 / 2026.11.9 (omo 5.1.65-5.1.66), warn: a tool call waited over 30 s on the event queue or its
		// tool_call hooks, a bash spawn over 30 s, or a background session's auto-reap did not end it. Nothing is aborted.
		"tool_call_event_queue_stalled",
		"tool_call_preflight_stalled",
		"bash_spawn_stalled",
		"bash_auto_reap_failed",
		// senpi 2026.11.10-2 (omo 5.1.69), warn: a listener threw after a custom message was written; the message and its
		// delivery still count as written (agent-session.js _appendCustomMessage, senpi#6284).
		"custom_message_listener_failed",
		// senpi 2026.11.29-4 (omo 5.1.88), warn: an extension handler for external_message_admitted threw, or a refused
		// held input could not be recorded in the pending-input journal (agent-session external admission / hold paths).
		"external_message_admitted_emit_failed",
		"pending_input_hold_refusal_unrecorded",
		// senpi 2026.12.1-x (omo 5.1.92), warn: a bash kill could not snapshot the process tree and fell back to the process
		// group (senpi#7864), the RPC entry_appended notice for a written entry failed, or the session lifecycle could not
		// replay a delivery ticket (agent-session).
		"bash_tree_kill_snapshot_unavailable",
		"entry_appended_notification_failed",
		"lifecycle_delivery_replay_failed",
		// senpi 2026.12.3 (omo 5.1.96), warn: input queued as a steer or follow-up found the session idle with no turn left
		// to take it, so the engine started its own turn for it instead of leaving it waiting (agent-session, senpi#8007).
		"queued_input_on_idle_session",
		// senpi 2026.12.5 (omo 5.1.99), warn: a notice delivery (admitExternalMessage deliverAs "notice", written without a
		// turn) failed to write its entry into the session (agent-session external admission note, senpi#8055).
		"external_notice_write_failed",
		// senpi 2026.12.9 (omo 5.1.106), warn: the run settle waited 10 s on tool-call work that was still pending and went
		// on without it, or the project-trust refresh at a turn start failed (agent-session settle and turn_start paths).
		"tool_call_work_settle_timed_out",
		"project_trust_refresh_failed",
		// senpi 2026.12.12 (omo 5.1.108), warn: a listener registered with AgentSession.onDispose threw while the session
		// was being disposed; the remaining listeners still run (agent-session dispose, senpi#8522).
		"dispose_listener_failed",
		// senpi 2026.12.15-4 (omo 5.1.130), info: a forced first-turn todo prompt ended with text only although tools were
		// offered; records the offered tool count (todo extension message_end, oh-my-openagent#14017).
		"todo_first_turn_text_only",
		// senpi 2026.12.16-5 (omo 5.1.135), info: a required compaction that an internal state change cancelled runs again
		// instead of refusing input; records the reason and rerun count (agent-session compaction, senpi#8811).
		"compaction_rerun_after_invalidation",
		// senpi 2026.12.18-3 (omo 5.1.151), warn: an extension handler threw while receiving the retry wait
		// (auto_retry_start/auto_retry_end); records the event type and error (agent-session retry wait, senpi#8894).
		"retry_wait_extension_emit_failed",
		// senpi 2026.12.22-6 (omo 5.1.183), warn: on Windows a `!` config command found no usable bundled shell and runs
		// no command; records the shell failure (config command runner, one Windows shell lookup order, senpi#9395).
		"config_command_shell_unavailable",
		// senpi 2026.12.22-10 (omo 5.1.187), warn: session work (prompt start, extension binding, a kept run) held the
		// idle session longer than the extension handler warn limit without a run; records the hold (IdleHoldWatch, senpi#9477).
		"session_held_without_run",
		// senpi 2026.12.23-4 (omo 5.1.188), warn: resident strings of a reopened session were restored from the session
		// file; records missing/lost counts and the error (session pictures read again, senpi#1631).
		"resident_strings_restored",
		// senpi 2026.12.23-12 (omo 5.1.190), warn: settling a run that a compaction stopped failed; records the error
		// (compaction continuation after a planned restart, senpi#9537).
		"compacted_run_settle_failed",
		// senpi 2026.12.25 (omo 5.1.193), debug: a scheduled continuation that a stop cancelled failed its admission and
		// ended as stopped (agent-session continuation, senpi#9630).
		"stopped_continuation_admission_failed",
		// senpi 2026.12.25-2 (omo 5.1.193), warn: custom messages an extension added without a turn could not be written
		// when the run settled; records the error (agent-session settle keeps them across a stop, senpi#9657).
		"custom_message_write_failed",
	]),
	"fallback.log": new Set([
		"cooldown_noted",
		"fallback_applied",
		"fallback_reverted",
		"candidate_skipped",
		"fallback_cleared_manual",
		"no_chain",
		"validation_warning",
		"candidates_exhausted",
		// senpi's per-selector circuit breaker (core/retry-fallback/circuit.js, controller.js); it logs no closing event.
		"circuit_opened",
		"circuit_open_skip",
		// senpi 2026.10.x, info.
		"refusal_pin_released",
		// senpi 2026.10.27-2 (omo 5.1.54), warn: the provider does not serve the configured model; no retry or fallback.
		"model_config_error",
		// senpi 2026.11.6-3 (omo 5.1.65), info: which model family a weekly usage limit with no family named applies to.
		"usage_limit_scope_probe",
		// senpi 2026.11.10-3 (omo 5.1.70), warn: the one-time removal of fallback logs written before the shared redaction
		// registry dropped queued lines or failed (retry-fallback/log.js createFallbackLogger, senpi#6334).
		"queued_lines_dropped",
		"retire_generations_failed",
		// senpi 2026.11.15 (omo 5.1.71), warn: the account list that keeps billing- or sign-in-blocked accounts from
		// releasing a usage-limit hold could not be read, so the unfiltered usage was used (agent-session.js
		// _usageOfSelectableAccounts, senpi#6536).
		"usage_accounts_unread",
		// senpi 2026.12.15-4 (omo 5.1.130), warn: a usage limit ended the turn on a model that no fallback chain governs, so
		// no fallback was tried (RetryFallbackController.noteUnavailable beside the retry_fallback_unavailable event, senpi#8758).
		"no_fallback_for_limit",
	]),
	"config-reload.log": new Set([
		"reload_deferred",
		"reload_requested",
		"routine_settings_change_suppressed",
		"watcher_started",
		"reload_completed",
		"self_write_suppressed",
		"change_detected",
		"registration_added",
		"validation_rejected",
		// senpi 2026.10.x: debug/info records, then warn/error ones.
		"registration_removed",
		"registration_rejection_suppressed",
		"generated_shim_change_suppressed",
		"registration_rejected",
		"reload_loop_stopped",
		"watcher_error",
		// senpi 2026.11.29-4 (omo 5.1.88), warn: a pending reload held its slot past the timeout and let it go.
		"reload_slot_released",
		// senpi 2026.11.30 (omo 5.1.89), warn: a symlinked models.json / settings.json[c] / keybindings.json points at an
		// unsafe target, so the watcher refused to follow it; logged once per link (config-reload watcher, senpi#7796).
		"config_link_refused",
	]),
};

/**
 * Levels at which an unknown event is only noise. omo adds informational events with every release, and nothing
 * consumes them, so they are listed for the operator but never count as drift. Any other level (warn, error,
 * or none at all) may mean a changed failure format the detectors cannot see.
 */
const QUIET_LEVELS = new Set(["info", "debug"]);
const MAX_UNKNOWN_NAMES = 20;

const DEFERRED_RE = /^\s*\d+\s+subagent\(s\)\s+still running:\s*(.*?)(?:\s+-\s+wait for them.*)?$/s;

/** "N subagent(s) still running: A, B - wait for them ..." -> ["A", "B"] */
export function parseDeferredNames(reason) {
	const match = DEFERRED_RE.exec(String(reason ?? ""));
	if (!match) return [];
	return match[1]
		.split(/,\s+/)
		.map((name) => name.trim())
		.filter(Boolean);
}

/** Map one raw log record to a typed event. */
export function normalizeLogRecord(source, record) {
	const ms = toMs(record.ts);
	const base = { src: source, ms, level: record.level, event: record.event, ...(typeof record.sessionId === "string" && record.sessionId ? { sessionId: record.sessionId } : {}) };
	switch (record.event) {
		case "claude_sdk_oauth_session_continuity":
			return { ...base, type: "continuity", kind: record.kind, reason: record.reason, count: record.count };
		case "claude_sdk_oauth_session_close":
			return { ...base, type: "close", reason: record.reason };
		case "provider_error":
			return { ...base, type: "providerError", error: String(record.error ?? "") };
		case "host_restart_resume_failed":
			return { ...base, type: "hostRestartResumeFailed", error: String(record.error ?? "") };
		case "cooldown_noted":
			return { ...base, type: "cooldown", selector: record.selector, error: String(record.errorMessage ?? "") };
		case "fallback_applied":
			return { ...base, type: "fallback", from: record.from, to: record.to, reason: record.reason, chainKey: record.chainKey };
		case "change_detected":
			return { ...base, type: "change", paths: Array.isArray(record.paths) ? record.paths : [], deferred: record.deferred };
		case "reload_deferred":
			return { ...base, type: "reloadDeferred", reason: record.reason, names: parseDeferredNames(record.reason) };
		case "reload_completed":
			return { ...base, type: "reloadCompleted" };
		case "compaction_start":
			return { ...base, type: "compaction" };
		default:
			return { ...base, type: "other" };
	}
}

/**
 * Tails the three omo logs. Records are queued and released up to the clock
 * so live mode, scan mode and replay share one path.
 */
export class LogCollector {
	constructor({ logsDir, tailBytes = 1024 * 1024, full = false, extraKnown = {} }) {
		this.sources = ["session.log", "fallback.log", "config-reload.log"].map((name) => ({
			name,
			tail: new JsonlTail(path.join(logsDir, name), { startTailBytes: full ? null : tailBytes }),
		}));
		this.extraKnown = extraKnown;
		this.queue = [];
		this.stats = new Map(this.sources.map((s) => [s.name, { lines: 0, bad: 0, unknown: 0, unknownNames: new Set(), unknownLoudNames: new Set(), unknownCounts: {}, unknownFirstSeenMs: {} }]));
	}

	/** Records of these sessions (a live Set of the analyst's lane session ids) are skipped before anything counts or detects them. */
	setExcludedSessions(sessionIds) {
		this.excludedSessions = sessionIds;
	}

	setExtraKnown(map) {
		this.extraKnown = map ?? {};
		for (const [source, stats] of this.stats) {
			for (const name of this.extraKnown[source] ?? []) {
				stats.unknownNames.delete(name);
				stats.unknownLoudNames.delete(name);
				delete stats.unknownCounts[name];
				delete stats.unknownFirstSeenMs[name];
			}
		}
	}

	read() {
		for (const source of this.sources) {
			const stats = this.stats.get(source.name);
			let guard = 0;
			while (guard++ < 64) {
				const result = source.tail.readNew();
				stats.bad += result.badLines;
				for (const record of result.entries) {
					if (record && typeof record.sessionId === "string" && this.excludedSessions?.has(record.sessionId)) continue;
					stats.lines += 1;
					if (!record || typeof record.event !== "string") {
						stats.bad += 1;
						continue;
					}
					if (!(KNOWN_EVENTS[source.name].has(record.event) || this.extraKnown[source.name]?.includes(record.event))) {
						const loud = !QUIET_LEVELS.has(record.level);
						if (loud) stats.unknown += 1;
						// The cap is per group so a flood of info-level names can never crowd out a loud one.
						const groupSize = loud ? stats.unknownLoudNames.size : stats.unknownNames.size - stats.unknownLoudNames.size;
						if (stats.unknownNames.has(record.event) || groupSize < MAX_UNKNOWN_NAMES) {
							stats.unknownNames.add(record.event);
							if (loud) stats.unknownLoudNames.add(record.event);
							stats.unknownCounts[record.event] = (stats.unknownCounts[record.event] ?? 0) + 1;
							if (!Object.hasOwn(stats.unknownFirstSeenMs, record.event)) stats.unknownFirstSeenMs[record.event] = toMs(record.ts);
						}
					}
					this.queue.push(normalizeLogRecord(source.name, record));
				}
				if (!result.more) break;
			}
		}
		this.queue.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
	}

	/** Remove and return queued events with ms <= nowMs. */
	drain(nowMs = Number.POSITIVE_INFINITY) {
		let index = 0;
		while (index < this.queue.length && (this.queue[index].ms ?? 0) <= nowMs) index += 1;
		return this.queue.splice(0, index);
	}
}

/** Rolling window of recent log events (default 6 h) for detectors. */
export class EventWindow {
	constructor(windowMs = 6 * 3600_000) {
		this.windowMs = windowMs;
		this.events = [];
	}

	add(events, nowMs) {
		for (const event of events) this.events.push(event);
		const cutoff = nowMs - this.windowMs;
		let drop = 0;
		while (drop < this.events.length && (this.events[drop].ms ?? 0) < cutoff) drop += 1;
		if (drop) this.events.splice(0, drop);
	}

	since(ms, type) {
		return this.events.filter((event) => (event.ms ?? 0) >= ms && (!type || event.type === type));
	}

	all(type) {
		return type ? this.events.filter((event) => event.type === type) : this.events;
	}
}
