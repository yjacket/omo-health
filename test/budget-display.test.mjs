import "./helpers/tmp-root.mjs";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import sensor, { foldBudgetBlocks } from "../extension/sensor.mjs";
import { extractBlocks } from "../src/budget/protocol.mjs";
import { tmpDir } from "./helpers/fixtures.mjs";

const ESTIMATE = {
	v: 1,
	requestId: "req-1",
	projectId: "p-1",
	baseRevision: 0,
	remainingUsd: { p10: 2, p50: 4, p90: 9 },
	workClass: "verification",
	basis: { workUnits: [{ description: "regression run", count: 1 }], assumptions: [] },
	nextCheckpoint: "회귀 실행 뒤",
};
const block = (kind, body) => `<omo-budget kind="${kind}">\n${typeof body === "string" ? body : JSON.stringify(body)}\n</omo-budget>`;
const REPLY = `QA round 2 finished.\n\n${block("estimate", ESTIMATE)}`;

beforeEach(() => {
	delete globalThis[Symbol.for("omo-health.sensor.active")];
});

test("a budget block folds to one Korean summary line and no JSON stays on screen", () => {
	const shown = foldBudgetBlocks(REPLY);
	assert.equal(shown, "QA round 2 finished.\n\n예산 견적 p50 $4 · 다음 확인: 회귀 실행 뒤");
	assert.ok(!shown.includes("{"), shown);
});

test("a change block reads as a raise request; an unreadable body says so", () => {
	assert.equal(foldBudgetBlocks(block("change", { ...ESTIMATE, remainingUsd: { p10: 10, p50: 12.4, p90: 20 } })), "예산 증액 요청 p50 $12 · 다음 확인: 회귀 실행 뒤");
	assert.equal(foldBudgetBlocks(block("estimate", "{not json")), "예산 견적 (형식 오류)");
});

test("expanded shows the summary and the whole body as a json fence", () => {
	const body = JSON.stringify(ESTIMATE);
	assert.equal(foldBudgetBlocks(REPLY, { expanded: true }), `QA round 2 finished.\n\n예산 견적 p50 $4 · 다음 확인: 회귀 실행 뒤\n\n\`\`\`json\n${body}\n\`\`\``);
});

test("only what the daemon reads as a block folds: fenced examples and unterminated tags stay as written", () => {
	const fenced = `Example:\n\`\`\`\n${block("estimate", ESTIMATE)}\n\`\`\``;
	const unterminated = `Draft\n<omo-budget kind="estimate">\n${JSON.stringify(ESTIMATE)}`;
	const inline = `See the <omo-budget kind="estimate"> tag in the README.`;
	for (const text of [fenced, unterminated, inline]) {
		assert.equal(extractBlocks(text).length, 0, text);
		assert.equal(foldBudgetBlocks(text), text);
	}
	const two = `${block("estimate", ESTIMATE)}\nand later\n${block("change", ESTIMATE)}`;
	assert.equal(extractBlocks(two).length, 2);
	assert.equal(foldBudgetBlocks(two), "예산 견적 p50 $4 · 다음 확인: 회귀 실행 뒤\nand later\n\n예산 증액 요청 p50 $4 · 다음 확인: 회귀 실행 뒤");
});

test("a block still streaming in shows as in progress, never as partial JSON", () => {
	const partial = `Done.\n\n<omo-budget kind="estimate">\n{"v":1,"requestId":"req-1","remai`;
	assert.equal(foldBudgetBlocks(partial, { isStreaming: true }), "Done.\n\n예산 견적 작성 중");
});

test("the sensor folds assistant text on screen only, follows Ctrl+O, and the daemon still reads the original", async () => {
	const transformers = [];
	const handlers = new Map();
	const pi = {
		cwd: "C:\\dev\\proj",
		on: (event, handler) => handlers.set(event, handler),
		registerCommand() {},
		registerMarkdownTransformer: (fn) => transformers.push(fn),
	};
	const home = tmpDir("omoh-fold-");
	sensor(pi, { healthHome: home, repoRoot: home, setInterval: () => ({ unref() {} }), clearInterval() {}, spawn: () => ({ unref() {} }) });
	assert.equal(transformers.length, 1);
	const [fold] = transformers;
	const context = { messageType: "assistant", isStreaming: false, availableWidth: 100 };
	assert.equal(fold(REPLY, context), "QA round 2 finished.\n\n예산 견적 p50 $4 · 다음 확인: 회귀 실행 뒤");
	assert.equal(fold(REPLY, { ...context, messageType: "user" }), REPLY);
	assert.equal(fold(REPLY, { ...context, messageType: "assistant-thinking" }), REPLY);
	let toolsExpanded = true;
	await handlers.get("tool_execution_start")({}, { ui: { getToolsExpanded: () => toolsExpanded } });
	assert.match(fold(REPLY, context), /예산 견적 p50 \$4 · 다음 확인: 회귀 실행 뒤\n\n```json\n\{"v":1,/);
	toolsExpanded = false;
	assert.equal(fold(REPLY, context), "QA round 2 finished.\n\n예산 견적 p50 $4 · 다음 확인: 회귀 실행 뒤");
	assert.deepEqual(extractBlocks(REPLY), [{ kind: "estimate", body: JSON.stringify(ESTIMATE) }]);
});

test("a second sensor in the same host registers no second transformer", () => {
	const transformers = [];
	const pi = { cwd: "C:\\dev\\proj", on() {}, registerCommand() {}, registerMarkdownTransformer: (fn) => transformers.push(fn) };
	const home = tmpDir("omoh-fold-");
	const options = { healthHome: home, repoRoot: home, setInterval: () => ({ unref() {} }), clearInterval() {}, spawn: () => ({ unref() {} }) };
	sensor(pi, options);
	sensor(pi, options);
	assert.equal(transformers.length, 1);
});
