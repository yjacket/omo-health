import path from "node:path";
import { DEFAULT_CONFIG, MAP_ENTRY_KEYS } from "./config.mjs";
import { atomicWriteJson, readJsonSafe, removeSafe, statSafe } from "./util/fsx.mjs";

/** True while automatic actions are paused (an unreadable pause file counts as paused). */
export function readPause(paths, now) {
	const pause = readJsonSafe(paths.health.pauseFile);
	if (pause === undefined) {
		if (!statSafe(paths.health.pauseFile)) return false;
		return true;
	}
	return !Number.isFinite(pause?.untilMs) || now < pause.untilMs;
}

export function pauseState(paths, now) {
	const pause = readJsonSafe(paths.health.pauseFile);
	if (pause === undefined) {
		const present = Boolean(statSafe(paths.health.pauseFile));
		return { active: present, untilMs: null, indefinite: present, unreadable: present };
	}
	if (!Number.isFinite(pause?.untilMs)) return { active: true, untilMs: null, indefinite: true, unreadable: false };
	return { active: now < pause.untilMs, untilMs: pause.untilMs, indefinite: false, unreadable: false };
}

export function writePause(paths, { minutes, now = Date.now() } = {}) {
	const pause = Number.isFinite(minutes) && minutes > 0 ? { untilMs: now + minutes * 60_000, byCli: true } : { byCli: true };
	atomicWriteJson(paths.health.pauseFile, pause);
	return pause;
}

export function clearPause(paths) {
	return removeSafe(paths.health.pauseFile);
}

const flag = (key, labelKo, descKo) => ({ key, type: "boolean", values: null, labelKo, descKo });

export const SWITCHES = Object.freeze([
	{
		key: "mode",
		type: "enum",
		values: [
			{ value: "auto", labelKo: "자동 조치" },
			{ value: "shadow", labelKo: "기록만" },
		],
		labelKo: "동작 모드",
		descKo: 'auto는 조치를 실행하고, shadow는 조치하지 않고 "했을 조치"만 기록합니다.',
	},
	flag("actions.kill", "원인 프로세스 종료", "멈춘 도구 호출의 원인 프로세스와, 주인이 사라진 monitor 감시 프로세스를 종료합니다."),
	flag("actions.detach", "포그라운드 서버 분리", "서버는 그대로 두고 그 서버를 기다리던 셸만 종료합니다."),
	flag("actions.release", "기다리던 셸 해제", "끝나지 않는 대기나 입력 대기에 걸린 셸 트리를 종료합니다."),
	flag("monitorOrphans.enabled", "고아 monitor 정리", '주인이 사라진 tool.monitor 감시 프로세스를 60초 유예 뒤 정리합니다(종료에는 "원인 프로세스 종료"도 켜져 있어야 합니다).'),
	flag("config.autoRevert", "settings.json 자동 복구", "설정을 바꾼 직후 공급자 오류가 이어지면 직전 정상본으로 되돌립니다."),
	flag("align.enabled", "범위 점검 넛지", "세션이 원래 요청에서 멀어지면 범위를 다시 확인하라는 짧은 메시지를 보냅니다."),
	flag("analyst.enabled", "멈춤 분석가", "원인을 알 수 없는 멈춤과 조용한 멈춤을 읽기 전용 분석가(omo -p)가 판정합니다. 끄면 이런 호출은 아무것도 종료되지 않습니다."),
	flag("goalLiveness.enabled", "목표 대기 확인", "목표를 기다리는 세션의 깨움 소스가 끝났거나 오래 조용하면 그 세션을 깨웁니다. 끄면 keepalive도 백스톱을 붙잡지 않습니다."),
	flag("footer.showAll", "하단 상태줄에 모두 표시", "끄면(기본) 서브에이전트 문제와 사람만 고칠 수 있는 문제만 표시합니다."),
	flag("budget.enabled", "예산 관리", "구독 창의 잔여량과 목표별 예산을 추적해 대시보드와 상태에 보여 줍니다. 끄면 예산 계산과 알림이 모두 꺼집니다."),
	flag("budget.audit.enabled", "지출 감사", "목표 지출이 기준을 넘으면 강한 모델 감사가 남은 작업의 필요성을 판단합니다. 끄면 감사를 시작하지 않습니다."),
	flag("budget.capacityGate", "구독 한도로 견적 판정", "견적과 증액을 구독 창의 남은 몫과 비교합니다. 곧 리셋되는 창은 리셋 뒤 몫으로 보고, 제외한 창(기본 Fable)은 보지 않습니다. 꺼도 창 상태는 예산 탭에 보입니다."),
].map((s) => Object.freeze(s)));

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function getPath(obj, dottedKey) {
	let cur = obj;
	for (const part of dottedKey.split(".")) {
		if (!isPlainObject(cur) || !Object.hasOwn(cur, part)) return undefined;
		cur = cur[part];
	}
	return cur;
}

/** Writes `value` at `parts` of config.json; with `drop` removes that key and every parent it leaves empty. */
function writeConfigValue(paths, parts, value, drop) {
	const file = paths.health.configFile;
	let root = {};
	if (statSafe(file)) {
		root = readJsonSafe(file);
		if (!isPlainObject(root)) return { ok: false, reason: "unreadable", message: `${file} is not a valid JSON object` };
	}
	const chain = [root];
	for (const part of parts.slice(0, -1)) {
		let next = chain.at(-1)[part];
		if (!isPlainObject(next)) {
			if (drop) break;
			next = {};
			chain.at(-1)[part] = next;
		}
		chain.push(next);
	}
	const leaf = parts.at(-1);
	if (chain.length === parts.length) {
		if (drop) delete chain.at(-1)[leaf];
		else chain.at(-1)[leaf] = value;
	}
	for (let i = chain.length - 1; i > 0; i--) {
		if (Object.keys(chain[i]).length > 0) break;
		delete chain[i - 1][parts[i - 1]];
	}
	atomicWriteJson(file, root);
	return { ok: true, file };
}

export function setSwitch(paths, key, value) {
	const spec = SWITCHES.find((s) => s.key === key);
	if (!spec) return { ok: false, reason: "unknown-key" };
	const valid = spec.type === "boolean" ? typeof value === "boolean" : spec.values.some((v) => v.value === value);
	if (!valid) return { ok: false, reason: "invalid-value" };
	const isDefault = getPath(DEFAULT_CONFIG, key) === value;
	const written = writeConfigValue(paths, key.split("."), value, isDefault);
	return written.ok ? { ...written, value, isDefault } : written;
}

/** The number settings the dashboard edits (#33): non-negative numbers, 0 turns a threshold off. */
export const NUMBER_KEYS = Object.freeze(["budget.sessionDayInvestigatePercent", "budget.sessionDayPercent", "budget.sessionDayInvestigateUsd", "budget.sessionDayUsd", "budget.shortMinBurnHours"]);
/** The config map whose entries override the session-day percent pair per window. */
export const WINDOW_MAP = "budget.windows";
/** A window is named "<account>:<windowId>": no blanks, and a colon inside. */
const WINDOW_NAME = /^[^\s:]\S*:\S+$/;
const WINDOW_NAME_MAX = 200;
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Sets one number setting in config.json; `null` puts it back to its default. With `window` the key is that window's
 * override in budget.windows (one of MAP_ENTRY_KEYS), and `null` removes the override.
 */
export function setNumber(paths, key, value, window) {
	const perWindow = window !== undefined;
	// A hand-written entry without the "<account>:<windowId>" shape may still be removed (value null), never set.
	const windowOk = typeof window === "string" && window.length > 0 && window.length <= WINDOW_NAME_MAX && !RESERVED_NAMES.has(window) && (value === null || WINDOW_NAME.test(window));
	const known = perWindow ? windowOk && MAP_ENTRY_KEYS[WINDOW_MAP].includes(key) : NUMBER_KEYS.includes(key);
	if (!known) return { ok: false, reason: "unknown-key" };
	if (value !== null && !(typeof value === "number" && Number.isFinite(value) && value >= 0)) return { ok: false, reason: "invalid-value" };
	const def = perWindow ? null : getPath(DEFAULT_CONFIG, key);
	const isDefault = value === null || value === def;
	const written = writeConfigValue(paths, perWindow ? [...WINDOW_MAP.split("."), window, key] : key.split("."), value, isDefault);
	return written.ok ? { ...written, value: isDefault ? def : value, isDefault } : written;
}
