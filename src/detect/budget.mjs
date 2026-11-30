import { truncate } from "../util/text.mjs";
import { makeFinding } from "./finding.mjs";

/**
 * D26 budget: the budget snapshot written by the budget office (IS-2, IS-8).
 *
 * Pure and advisory. It reads only `world.budget` (the snapshot's own `enabled`
 * flag decides), never stops a session, edits a goal or writes anything.
 * Findings:
 *   treasury-short  warn, human needed - a window passes 100% by reset at a burn rate that has lasted
 *                                        budget.shortMinBurnHours (a shorter spike reads tight)
 *   treasury-tight  info               - a window is close to the reserve
 *   session-day     warn, human needed - one root session tree cost budget.sessionDayUsd in total (or, when set,
 *                                        budget.sessionDayPercent of a window) in the last 24 h (#33, #40); the
 *                                        investigate level below it only opens an audit and raises nothing
 *   audit-opinion   info               - the auditor judged spend waste-likely
 *   owner-call      warn, human needed - past the review ladder's last tier the session was asked to call the owner;
 *                                        gone once the office records the owner's answer (`ownerCall.answeredMs`)
 * An unknown or stale reading emits nothing: the snapshot has no basis yet.
 */
export const id = "D26";

const pct = (value) => (Number.isFinite(value) ? `${Math.round(value * 10) / 10}%` : "?");
const hours = (value) => (Number.isFinite(value) ? `${Math.round(value * 10) / 10}시간` : "?");
const HOUR_MS = 3600_000;

function windowFinding(window) {
        const account = String(window.account ?? "");
        const windowId = String(window.windowId ?? "");
        if (!account || !windowId) return null;
        const resetsAtMs = Number.isFinite(window.resetsAtMs) ? window.resetsAtMs : "none";
        // The key names the window cycle, not the reading: Claude reports resetsAtMs a few hundred ms off on each read,
        // just before the hour, so it is rounded to the nearest hour (#27). The next cycle resets a whole window later.
        const cycle = Number.isFinite(window.resetsAtMs) ? Math.round(window.resetsAtMs / HOUR_MS) * HOUR_MS : "none";
        const subject = { key: `budget:${window.state}:${account}:${windowId}:${cycle}` };
        const evidence = [
                `window:${account}:${windowId}`,
                `state:${window.state}`,
                `usedPercent:${window.usedPercent ?? "?"}`,
                `freePercent:${window.freePercent ?? "?"}`,
                `projectedAtResetPercent:${window.projectedAtResetPercent ?? "?"}`,
                `resetsAt:${resetsAtMs}`,
        ];
        const label = window.label || windowId;
        const data = {
                treasury: {
                        account,
                        windowId,
                        label,
                        scope: window.scope ?? null,
                        usedPercent: window.usedPercent ?? null,
                        resetsAtMs: Number.isFinite(window.resetsAtMs) ? window.resetsAtMs : null,
                        hoursLeft: window.hoursLeft ?? null,
                        reservePercent: window.reservePercent ?? null,
                        freePercent: window.freePercent ?? null,
                        burnPerHour: window.burnPerHour ?? null,
                        projectedAtResetPercent: window.projectedAtResetPercent ?? null,
                        safeDailyPercent: window.safeDailyPercent ?? null,
                        state: window.state,
                        stale: window.stale === true,
                        calibrated: window.calibrated === true,
                },
        };
        if (window.state === "short") {
                return makeFinding({
                        detector: id,
                        kind: "treasury-short",
                        severity: "warn",
                        humanNeeded: true,
                        subject,
                        evidence,
                        titleKo: `예산 부족: ${label} ${pct(window.usedPercent)} 사용, 남은 ${hours(window.hoursLeft)}`,
                        detailKo: `계정 ${account}의 ${label} 한도는 리셋 시점에 ${pct(window.projectedAtResetPercent)}까지 오를 것으로 보입니다(현재 ${pct(window.usedPercent)}, 여유 ${pct(window.freePercent)}). 이번 주 작업을 줄이거나 다음 주기로 미루세요.`,
                        data,
                });
        }
        if (window.state === "tight") {
                return makeFinding({
                        detector: id,
                        kind: "treasury-tight",
                        severity: "info",
                        subject,
                        evidence,
                        titleKo: `예산 주의: ${label} ${pct(window.usedPercent)} 사용, 여유 ${pct(window.freePercent)}`,
                        detailKo: `계정 ${account}의 ${label} 한도는 리셋 시점에 ${pct(window.projectedAtResetPercent)}까지 오를 것으로 보입니다(현재 ${pct(window.usedPercent)}, 남은 ${hours(window.hoursLeft)}). 지금 속도대로면 여유가 줄어듭니다.`,
                        data,
                });
        }
        return null;
}

function auditFinding(audit) {
        if (audit.assessment !== "waste-likely") return null;
        const auditId = String(audit.auditId ?? "");
        if (!auditId) return null;
        const projectId = String(audit.projectId ?? "");
        const findings = Array.isArray(audit.findings) ? audit.findings : [];
        return makeFinding({
                detector: id,
                kind: "audit-opinion",
                severity: "info",
                subject: { key: `budget:audit:${auditId}` },
                evidence: [
                        `audit:${auditId}`,
                        `project:${projectId}`,
                        `assessment:${audit.assessment}`,
                        `confidence:${audit.confidence ?? "?"}`,
                        ...findings.slice(0, 5).map((finding) => `pattern:${finding.pattern ?? "other"}`),
                ],
                titleKo: `예산 감사 의견: 낭비 가능성 (${projectId})`,
                detailKo: `프로젝트 ${projectId}의 지출 감사 결과가 '낭비 가능성'입니다(신뢰도 ${audit.confidence ?? "?"}, 지적 ${findings.length}개). 의견은 조언이며 지시가 아닙니다. 자세한 내용은 대시보드 예산 탭에서 확인하세요.`,
                data: {
                        auditId,
                        projectId,
                        assessment: audit.assessment,
                        confidence: audit.confidence ?? null,
                        advice: audit.advice ?? null,
                },
        });
}

function sessionDayFinding(session) {
        if (session.level !== "owner" || !session.basis) return null;
        const sessionId = String(session.sessionId ?? "");
        if (!sessionId) return null;
        const basis = session.basis;
        const usd = (value) => (Number.isFinite(value) ? `$${Math.round(value)}` : "?");
        const amount = basis.kind === "window" ? `${basis.label ?? basis.windowId}의 ${pct(basis.percent)}` : usd(basis.usd);
        // USD basis: the tree's total cost over every provider and window (#40).
        const limit = basis.kind === "window" ? `기준 ${pct(basis.thresholdPercent)}` : `기준 ${usd(basis.thresholdUsd)}`;
        const subjectName = session.objective ? truncate(session.objective, 40) : sessionId.slice(0, 8);
        return makeFinding({
                detector: id,
                kind: "session-day",
                severity: "warn",
                humanNeeded: true,
                subject: { key: `budget:session-day:${sessionId}` },
                evidence: [
                        `session:${sessionId}`,
                        `basis:${basis.kind === "window" ? `${basis.account}:${basis.windowId}` : "usd"}`,
                        `value:${basis.kind === "window" ? basis.percent : basis.usd}`,
                        `totalUsd:${session.totalUsd}`,
                        `mainUsd:${session.mainUsd}`,
                        `childUsd:${session.childUsd}`,
                ],
                titleKo: `세션 하루 사용량: ${subjectName} ${amount}`,
                detailKo: `이 세션(하위작업 포함)이 최근 24시간에 ${amount}를 썼습니다(${limit}). 메인 ${usd(session.mainUsd)}, 하위작업 ${usd(session.childUsd)}. 아무것도 멈추지 않았습니다.`,
                data: { sessionDay: { sessionId, projectId: session.projectId ?? null, level: session.level, basis, totalUsd: session.totalUsd, mainUsd: session.mainUsd, childUsd: session.childUsd } },
        });
}

function ownerCallFinding(project) {
        const call = project?.ownerCall;
        if (!call || !Number.isFinite(call.ms) || Number.isFinite(call.answeredMs)) return null;
        const projectId = String(project.id ?? "");
        const why = call.basis === "audit-reserve" ? (Array.isArray(call.over) && call.over.length > 0 && call.over.every((o) => o?.reason === "account-short")
                ? `${call.step ?? "?"}단계 감사를 돌릴 모델의 구독 계정이 모두 한도에 걸려 감사를 돌리지 않았습니다`
                : `${call.step ?? "?"}단계 감사를 돌리면 감사 예비분을 넘을 것으로 보여 감사를 돌리지 않았습니다`)
                : call.basis === "budget" && Number.isFinite(call.ratio) ? `승인 예산의 ${call.ratio.toFixed(1)}배를 썼습니다` : `리뷰가 ${call.rounds ?? "?"}차까지 갔습니다`;
        return makeFinding({
                detector: id,
                kind: "owner-call",
                severity: "warn",
                humanNeeded: true,
                subject: { key: `budget:owner-call:${projectId}:${call.ms}` },
                evidence: [`project:${projectId}`, `basis:${call.basis ?? "?"}`, `ratio:${call.ratio ?? "?"}`, `rounds:${call.rounds ?? "?"}`],
                titleKo: `작업 계속 여부 확인: ${truncate(project.objective ?? projectId, 40)}`,
                detailKo: `${why}. 세션에 계속할지 질문 도구로 물어보라고 전했습니다. 아무것도 멈추지 않았습니다.`,
                data: { projectId, ...call },
        });
}

export function detect(world) {
        const budget = world?.budget;
        if (!budget || budget.enabled === false) return [];
        const out = [];
        for (const window of budget.treasury?.windows ?? []) {
                const finding = windowFinding(window ?? {});
                if (finding) out.push(finding);
        }
        for (const session of budget.sessionDay?.sessions ?? []) {
                const finding = sessionDayFinding(session ?? {});
                if (finding) out.push(finding);
        }
        for (const audit of budget.audits ?? []) {
                const finding = auditFinding(audit ?? {});
                if (finding) out.push(finding);
        }
        for (const project of budget.projects ?? []) {
                const finding = ownerCallFinding(project ?? {});
                if (finding) out.push(finding);
        }
        return out;
}
