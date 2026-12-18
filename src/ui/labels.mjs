/** Korean labels for the dashboard. Unknown keys fall back to the raw key, so a new detector or step never breaks the page. */

export const FINDING_LABELS = Object.freeze({
	stall: "도구 호출 멈춤",
	"parent-blocked": "서브에이전트 때문에 세션 대기",
	"process-runaway": "omo 아래 프로세스 폭주",
	"machine-commit": "메모리 커밋 과다",
	"cache-storm": "캐시 폭풍",
	"cache-rewrite": "캐시 재작성(식기 전)",
	"image-load": "이미지 누적",
	"burn-spike": "토큰 폭증",
	"full-resend": "전체 재전송",
	"context-runaway": "컨텍스트 폭주",
	"tps-collapse": "응답 속도 저하",
	"hung-turn-child": "서브에이전트 모델 응답 정지",
	"accounts-blocked": "Claude 계정 모두 차단",
	"account-blocked-partial": "Claude 계정 일부 차단",
	"omo-login-aging": "omo 다시 로그인 권장",
	"omo-login-expired": "omo 로그인 만료",
	"not-configured-burst": "공급자 설정 오류 폭발",
	"usage-limit-storm": "사용량 한도 폭풍",
	"outage-human": "공급자 장애 지속",
	"settings-parse-error": "settings.json 파싱 실패",
	"ambient-not-enabled": "ambient 토큰 주입 꺼짐",
	"omo-jsonc-parse-error": "omo.jsonc 파싱 실패",
	"settings-broke-provider": "설정 변경으로 공급자 장애",
	"dead-child": "서브에이전트 정지(기록 없음)",
	"child-error-unhandled": "서브에이전트 오류 방치",
	"task-host-gone": "작업 호스트 종료 — 부모 세션 재개 대기",
	"task-host-gone-after-resume": "부모 세션 재개 후에도 남은 고아 작업",
	"stopped-on-errors": "오류로 멈춘 세션",
	"hung-main-turn": "메인 세션 모델 응답 정지",
	"leftover-process": "끝난 작업의 남은 프로세스",
	"same-call-loop": "도구 반복 루프",
	"error-storm": "오류 폭풍",
	"reload-starvation": "리로드 기아",
	"parse-drift": "기록 해석 실패 증가",
	"unknown-events": "모르는 omo 기록 이벤트",
	"session-parse-drift": "세션 기록 형식 오류",
	"version-changed": "버전 변경 감지",
	"sensor-missing": "센서 미로드",
	"self-budget": "감시기 자원 초과",
	"analyst-failing": "멈춤 분석가 연속 실패",
	"outside-workspace": "작업 폴더 밖 수정",
	"global-config-write": "전역 설정 수정",
	"orphan-monitor": "주인 없는 monitor 감시 프로세스",
	"goal-wait-stuck": "goal 대기 멈춤",
	"goal-wait-idle": "목표 대기 대상이 멈춤",
	monitor: "monitor 감시",
	background: "백그라운드 실행",
	"work-lost": "중단 전 작업이 이어지지 않음",
	"reflection-orphan": "끝난 메모리 반성 실행의 남은 프로세스",
	"respawn-storm": "재시작 폭주(죽고 다시 실행 반복)",
	"host-crash": "omo 호스트 비정상 종료",
	"host-resumed": "크래시한 세션 새 탭에서 재개됨",
	"host-resume-chooser": "재개한 세션의 목표 재개 창",
	"host-crash-stopped": "크래시 세션 자동 재개 중단",
	"host-restart-resume-failed": "호스트 재시작 후 세션 자동 재개 실패",
	"stale-heartbeats": "남은 센서 하트비트 정리",
	"park-invalid": "한도 대기 기록 오류",
	"refusal-orphan": "정책 거부로 목표 멈춤",
	"park-due": "한도 대기 재개",
	drift: "작업 범위 점검 신호",
	"treasury-short": "예산 부족",
	"treasury-tight": "예산 주의",
	"session-day": "세션 하루 사용량",
	"audit-opinion": "예산 감사 의견",
	"owner-call": "계속 여부 확인",
});

export const ACTION_LABELS = Object.freeze({
	"kill-pids": "원인 프로세스 종료",
	"release-shell": "기다리던 셸 해제",
	"detach-server": "포그라운드 서버 분리",
	"relay-cancel": "부모 세션에 취소 권고",
	notify: "부모 세션에 알림",
	analyze: "분석가에게 조사 요청",
	"triage-notice": "보고에 대한 판정 알림",
	"respawn-notice": "재시작 폭주 판정 알림",
	"why-notice": "원인 알림",
	"main-notice": "메인 세션 정지 의심 안내",
	"wake-parent": "부모 세션 깨우기",
	"goal-wake": "goal 세션 깨우기",
	wake: "세션 깨우기",
	nudge: "이어가기 넛지",
	"abort-continue": "응답 정지 중단 후 재개",
	"revert-settings": "settings.json 되돌리기",
	"kill-orphan-watchers": "고아 monitor 감시 프로세스 종료",
	"kill-reflection-orphans": "끝난 반성 실행의 남은 프로세스 종료",
	"kill-respawner": "재시작 폭주를 일으키는 프로세스 종료",
	"crash-resume": "크래시한 세션을 새 탭에서 다시 열기",
	"crash-cleanup": "남은 하트비트 정리(기록만)",
	"crash-notice": "재개된 세션에 크래시 안내",
	"crash-answer": "재개한 세션의 목표 재개 창에 Enter",
	"park-resume": "한도 대기 재개",
	relaunch: "한도 대기 세션 다시 열기",
	"refusal-resume": "정책 거부로 멈춘 목표 세션 다시 시작",
	"park-cleanup": "비정상 한도 대기 기록 정리(기록만)",
	"boot-notice": "중단 전 작업 안내",
	"cache-notice": "캐시·이미지 안내",
	"image-steer": "이미지 줄이기 지시",
	"scope-check": "범위 점검 메시지",
	toast: "윈도우 알림",
	"hold-toast": "조사 지연 알림",
	"notice-withdrawn": "대기 중인 안내 철회",
});

export const RESULT_LABELS = Object.freeze({
	execute: "실행",
	launched: "다시 열었음",
	"launch-failed": "다시 열기 실패",
	shown: "표시됨",
	cooldown: "재알림 대기 중",
	failed: "실패",
	released: "해제됨",
	"no-effect": "변화 없음",
	advised: "권고함",
	noticed: "안내함",
	withdrawn: "철회됨",
	"withdrawn:expired": "만료로 철회",
	"withdrawn:restored": "복구되어 철회",
	would: "했을 조치(기록만)",
	"skipped:paused": "일시정지로 건너뜀",
	"skipped:switch-off": "스위치 꺼짐(설정 또는 완화 조치)",
	"skipped:main-session": "메인 세션이라 건너뜀",
	"skipped:out-of-scope": "범위 밖",
	"skipped:done": "이미 처리됨",
	applied: "반영됨",
	rejected: "거부됨(읽을 수 없는 파일)",
});

export const SEVERITY_LABELS = Object.freeze({ info: "관찰", warn: "주의", crit: "심각" });

export const EXIT_REASON_LABELS = Object.freeze({
	"stopped-file": "중지 요청",
	"idle-no-omo-hosts": "유휴 종료(omo 세션 없음)",
	update: "업데이트",
	rollback: "롤백",
	restart: "재시작",
	"cli-stop": "CLI 중지",
	install: "설치",
	uninstall: "제거",
	SIGINT: "인터럽트",
	SIGTERM: "종료 신호",
	stopped: "중지됨",
	elevate: "권한을 올린 감시기로 교체",
});

/** An incident's plan state (record.state) as `omo-health status` prints it; states without an entry print as they are. */
export const INCIDENT_STATE_LABELS = Object.freeze({ analyzing: "분석가 조사 중", "analyst-failed": "분석가 실패 — 풀지 않고 재시도 대기", "analyst-budget-spent": "분석 예산 소진 — 풀지 않고 대기", "waiting-analyst": "분석가 재확인 대기", "drift-normal": "분석가 판정 정상: 알림 없음" });

export const DAEMON_STATE_LABELS = Object.freeze({ running: "실행 중", stale: "응답 없음", crashed: "비정상 종료", stopped: "중지됨", off: "꺼짐" });

/** `omo-health diagnose`: what a subagent is doing, what to do about it, and what its pending tool call waits on (D1 classes). */
export const VERDICT_LABELS = Object.freeze({ progressing: "진행 중", stalled: "멈춤", looping: "반복", idle: "쉬는 중" });

export const ADVICE_LABELS = Object.freeze({ wait: "기다리세요", "release-shell": "셸만 풀어 주세요", cancel: "취소하세요", none: "할 일 없음" });

export const WAIT_CLASS_LABELS = Object.freeze({
	"human-wait": "사용자 답변 대기",
	"child-wait": "서브에이전트 결과 대기",
	inproc: "셸 없이 도는 도구",
	withheld: "같은 묶음의 다른 호출 때문에 결과 보류",
	"exited-no-result": "프로세스는 끝났는데 결과 없음",
	unmatched: "실행 중인 프로세스를 찾지 못함",
	bounded: "제한 시간이 있는 명령",
	"memory-runaway": "메모리 폭주",
	pending: "아직 분류 전(짧은 호출)",
	"respawn-loop": "재시작 폭주",
	"server-foreground": "포그라운드로 뜬 서버",
	"blocked-on-input": "입력을 기다리며 멈춤",
	"runaway-readonly": "CPU만 쓰는 읽기 명령",
	"unbounded-wait": "끝나지 않는 대기 명령",
	progressing: "진행 중인 작업",
	unknown: "원인을 알 수 없는 대기",
	"quiet-hang": "기록도 출력도 없이 멈춤",
});

/** An investigation (src/investigations.mjs) as the dashboard lists it: its status, what opened it, the analyst's answer and its cause. */
export const INVESTIGATION_STATUS_LABELS = Object.freeze({ open: "열림", analyzing: "분석 중", verdict: "판정됨", released: "풀림", advised: "권고함", noticed: "알림", closed: "닫힘", failed: "실패" });

/** What opened an investigation (src/investigations.mjs trigger); `why` is also the key of any investigation the analyst looked into for its cause (`why: true`). */
export const TRIGGER_LABELS = Object.freeze({ stall: "시간 초과", anomaly: "이상 징후", report: "보고", why: "원인 조사" });

/** Keyed by the summarized verdict (`wait` | `act`), or `escalate:<assessment>` for the two escalations. */
export const ANALYST_VERDICT_LABELS = Object.freeze({ wait: "진행 중", act: "멈춤", "escalate:abnormal": "복구 불가", "escalate:suspicious": "의심" });

export const CAUSE_LABELS = Object.freeze({ "wrong-command": "잘못된 명령", "blocked-input": "입력 대기", runaway: "폭주", "external-wait": "외부 대기", unknown: "원인 불명" });

/** Session board (status/_sessions.json SessionRow.state.kind): what a main session is doing right now. */
export const SESSION_STATE_LABELS = Object.freeze({ busy: "응답 중", tool: "도구 실행 중", idle: "대기", waiting: "작업 대기", "waiting-user": "사용자 대기", stale: "응답 없음" });

/** Ended-session ledger (src/session-ledger.mjs EndedRecord.outcome): how a session ended. */
export const OUTCOME_LABELS = Object.freeze({ "goal-complete": "목표 완료", answered: "응답 후 종료", crash: "비정상 종료", cancelled: "취소됨", failed: "실패", released: "omo-health 해제", closed: "종료됨", unknown: "알 수 없음" });

/** Ended-session detail: health records withheld because an ID has multiple owners. */
export const unattributedHealthLabel = (count) => `같은 id의 다른 세션이 있어 붙이지 못한 기록 ${count}건`;

/** The terminal a main session runs in (SessionRow.terminal.kind), as the board's chip names it. */
export const TERMINAL_LABELS = Object.freeze({ orca: "Orca", herdr: "herdr", other: "기타" });

/** An audit's overall verdict (src/judge/audit.mjs AUDIT_OVERALL). */
export const AUDIT_OVERALL_LABELS = Object.freeze({ sound: "적절", exaggerated: "과장", overreach: "무리한 판단", missed: "놓침", mixed: "일부 문제" });

/** One check's judgment (AUDIT_JUDGMENTS): the overall vocabulary plus `unverifiable`. */
export const AUDIT_JUDGMENT_LABELS = Object.freeze({ ...AUDIT_OVERALL_LABELS, unverifiable: "확인 불가" });

/** The reviewer's token judgment (AUDIT_TOKEN_JUDGMENTS). */
export const AUDIT_TOKEN_LABELS = Object.freeze({ normal: "정상", high: "많음", wasteful: "낭비", unclear: "판단 어려움" });

/** An audit record's status (src/auditor.mjs). A request the daemon has not taken yet is `requested`, shown as queued. */
export const AUDIT_STATUS_LABELS = Object.freeze({ queued: "대기 중", launching: "조사 중", running: "조사 중", done: "완료", failed: "실패" });
export const AUDIT_TERMINATION_UNCONFIRMED_LABEL = "제한 시간이 지났지만 종료를 확인하지 못했습니다";

/** An audit failure or refusal reason, keyed by the prefix before `:`. */
export const AUDIT_REASON_LABELS = Object.freeze({
	expired: "요청이 오래되어 시작하지 않았습니다",
	disabled: "설정에서 조사가 꺼져 있습니다",
	"not-found": "세션 기록을 찾지 못했습니다",
	"ambiguous-session": "같은 id의 세션이 여러 프로젝트에 있어 고를 수 없습니다",
	"no-model": "세션과 분석가 모델과 다른 상위 모델이 없습니다",
	"models-unknown": "세션이 쓴 모델을 다 확인하지 못해 조사할 수 없습니다",
	"analyst-models-unknown": "분석가가 쓴 모델을 다 확인하지 못해 조사할 수 없습니다",
	"model-fallback": "선택한 검토 모델이 다른 모델로 전환되어 답을 사용하지 않았습니다",
	timeout: "제한 시간 안에 답하지 않았습니다",
	"bad-output": "쓸 수 없는 답을 받았습니다",
	"incomplete-checks": "감지를 모두 검토하지 않은 답을 받았습니다",
	unavailable: "모델을 쓸 수 없습니다",
	"spawn-error": "조사를 실행하지 못했습니다",
	"evidence-too-large": "기록이 너무 커서 조사할 수 없습니다",
	"no-job": "실행 기록을 찾지 못했습니다",
	"launch-uncertain": "실행 여부를 확인할 수 없어 다시 시작하지 않았습니다",
	"prepare-error": "조사 자료를 만들지 못했습니다",
	exit: "조사 실행이 오류로 끝났습니다",
	"no-result": "모델이 답을 남기지 않고 끝났습니다",
	"pid-reused": "조사 프로세스를 더 확인할 수 없습니다",
	failed: "조사를 마치지 못했습니다",
	"daemon-off": "감시기가 꺼져 있어 조사할 수 없습니다",
	cap: "오늘 조사 한도를 다 썼습니다",
	running: "이미 조사 중입니다",
});

/** A child task's status (src/collect/tasks.mjs ACTIVE_TASK_STATUSES / TERMINAL_TASK_STATUSES). */
export const TASK_STATUS_LABELS = Object.freeze({ running: "실행 중", queued: "대기열", pending: "대기", starting: "시작 중", spawning: "시작 중", completed: "완료", error: "오류", failed: "실패", cancelled: "취소됨", interrupted: "중단됨", lost: "유실", killed: "강제 종료" });

/** A main session's goal status (SessionRow.goal.status, from the goal tool). */
export const GOAL_STATUS_LABELS = Object.freeze({ active: "진행 중", complete: "완료", blocked: "막힘" });

// Budget tab (src/budget/office.mjs snapshot). The page cannot import this module, so src/ui/static/app.js keeps a copy of
// these eight maps; test/ui-budget-tab.test.mjs renders every key through app.js and fails when the copies differ.

/** A subscription window's state (src/budget/treasury.mjs windowState). */
export const BUDGET_STATE_LABELS = Object.freeze({ ok: "여유", tight: "빠듯", short: "부족", unknown: "모름" });

/** A subscription account (src/budget/accounts.mjs) by product name; other accounts show their id. */
export const BUDGET_ACCOUNT_LABELS = Object.freeze({ "anthropic-subscription/default": "Claude", "chatgpt-subscription/default": "Codex" });

/** A budget project's status (src/budget/projects.mjs). */
export const BUDGET_PROJECT_STATUS_LABELS = Object.freeze({ tracking: "추적", requested: "견적 요청", approved: "승인", pending: "결정 대기", closed: "종료" });

/** A staged approval's chip (snapshot projects[].stage): the treasury approved up to the next checkpoint. */
export const BUDGET_STAGE_LABEL = "단계 승인";

/** Why a change was denied (snapshot events kind `denied`, data.reason); the treasury decides, never an audit. */
export const BUDGET_DENIAL_LABELS = Object.freeze({ "insufficient-capacity": "여유 부족", "cumulative-cap": "누적 상한", "no-progress-evidence": "진척 증거 없음" });

/** An audit opinion (src/budget/audit.mjs assessment). */
export const AUDIT_ASSESSMENT_LABELS = Object.freeze({ justified: "타당", "waste-likely": "낭비 의심", "insufficient-evidence": "근거 부족" });

/** An audit job without an opinion (src/budget/audit-job.mjs status). */
export const BUDGET_AUDIT_STATUS_LABELS = Object.freeze({ running: "감사 중", done: "완료", failed: "실패", timeout: "시간 초과", unavailable: "모델 없음" });

/** A crossed audit trigger (snapshot projects[].triggers kind; src/budget/metrics.mjs triggers and projects.mjs reasons). */
export const BUDGET_TRIGGER_LABELS = Object.freeze({ rounds: "회차 반복", budget: "예산 초과", "after-accept": "충족 뒤 지출", descendants: "하위 작업 지출", "estimate-outlier": "견적 이탈", "change-review": "변경 검토", "cap-review": "상한 초과 검토" });

/** Why an audit was deferred (snapshot projects[].auditDeferred reason). */
export const BUDGET_AUDIT_DEFERRED_LABELS = Object.freeze({ "no-model": "쓸 모델 없음", "in-flight": "감사 진행 중", "project-day-cap": "프로젝트 하루 한도", "day-cap": "하루 한도", "min-gap": "간격 부족", "start-failed": "시작 실패", "over-reserve": "감사 예비분 초과", "account-short": "감사 모델 계정 한도" });

const label = (table, key, fallback) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : fallback);

export function findingLabel(detector, kind) {
	return label(FINDING_LABELS, kind, `${detector ?? "?"} ${kind ?? "?"}`);
}

export function actionLabel(kind) {
	return label(ACTION_LABELS, kind, String(kind ?? "?"));
}

export function resultLabel(result) {
	return label(RESULT_LABELS, result, String(result ?? "-"));
}

export function severityLabel(sev) {
	return label(SEVERITY_LABELS, sev, String(sev ?? ""));
}

export function exitReasonLabel(reason) {
	return label(EXIT_REASON_LABELS, reason, String(reason ?? ""));
}

export function incidentStateLabel(state) {
	return label(INCIDENT_STATE_LABELS, state, String(state ?? ""));
}

export function daemonStateLabel(state) {
	return label(DAEMON_STATE_LABELS, state, String(state ?? ""));
}

export function verdictLabel(verdict) {
	return label(VERDICT_LABELS, verdict, String(verdict ?? "-"));
}

export function adviceLabel(advice) {
	return label(ADVICE_LABELS, advice, String(advice ?? "-"));
}

export function waitClassLabel(cls) {
	return label(WAIT_CLASS_LABELS, cls, String(cls ?? "-"));
}

export function investigationStatusLabel(status) {
	return label(INVESTIGATION_STATUS_LABELS, status, String(status ?? "-"));
}

export function triggerLabel(trigger) {
	return label(TRIGGER_LABELS, trigger, String(trigger ?? "-"));
}

/** The analyst's answer of an investigation (src/engine.mjs summarizeVerdict); a failed look has no answer. */
export function analystVerdictLabel(verdict) {
	if (!verdict || typeof verdict !== "object" || verdict.failed) return "-";
	const key = verdict.verdict === "escalate" ? `escalate:${verdict.assessment}` : verdict.verdict;
	return label(ANALYST_VERDICT_LABELS, key, String(verdict.verdict ?? "-"));
}

export function causeLabel(cause) {
	return label(CAUSE_LABELS, cause, String(cause ?? "-"));
}

export function sessionStateLabel(kind) {
	return label(SESSION_STATE_LABELS, kind, String(kind ?? "-"));
}

export function outcomeLabel(outcome) {
	return label(OUTCOME_LABELS, outcome, String(outcome ?? "-"));
}

export function terminalLabel(kind) {
	return label(TERMINAL_LABELS, kind, TERMINAL_LABELS.other);
}

export function taskStatusLabel(status) {
	return label(TASK_STATUS_LABELS, status, String(status ?? "-"));
}

export function goalStatusLabel(status) {
	return label(GOAL_STATUS_LABELS, status, String(status ?? "-"));
}

/** A request file is a queued audit; every other status maps directly. */
export function auditStatusLabel(status) {
	const key = status === "requested" ? "queued" : status;
	return label(AUDIT_STATUS_LABELS, key, String(key ?? "-"));
}

/** The reason before its first `:`, so `unavailable:no-key` still has Korean text. */
export function auditReasonLabel(reason) {
	if (typeof reason !== "string" || !reason) return "-";
	const head = reason.split(":")[0];
	// The runner reports a non-zero exit as `exit-<code>`.
	const prefix = /^exit-\d+$/.test(head) ? "exit" : head;
	return label(AUDIT_REASON_LABELS, prefix, reason);
}

export function auditOverallLabel(overall) {
	return label(AUDIT_OVERALL_LABELS, overall, String(overall ?? "-"));
}

export function auditJudgmentLabel(judgment) {
	return label(AUDIT_JUDGMENT_LABELS, judgment, String(judgment ?? "-"));
}

export function auditTokenLabel(judgment) {
	return label(AUDIT_TOKEN_LABELS, judgment, String(judgment ?? "-"));
}
