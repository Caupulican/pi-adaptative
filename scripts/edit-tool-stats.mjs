#!/usr/bin/env node

import { homedir } from "node:os";
import path from "node:path";
import {
	assistantMessageKey,
	assistantRecordIdentity,
	assistantToolCalls,
	DEFAULT_TOP,
	formatInt,
	formatPartPercent as formatPercent,
	messageText,
	quantiles,
	runToolStatsCli,
	scanSessionJsonl,
	sessionScanHeaderLines,
} from "./session-stats-common.mjs";

const DEFAULT_ACTIVE_EDIT_EXTENSION_PATH = path.join(homedir(), ".pi/agent/extensions/edit.ts");

function printHelp() {
	console.log(`Usage: node scripts/edit-tool-stats.mjs [options]

Options:
  --sessions-dir <path>  Sessions directory (default: ~/.pi/agent/sessions)
  --model <substring>    Filter provider/model by substring
  --ext <extension>      Filter by file extension, e.g. .ts
  --failed-only          Include only failed edit calls
  --top <n>              Number of examples to show (default: ${DEFAULT_TOP})
  --since <iso>          Only scan session files created at or after this ISO time
  --all-sessions         Disable the automatic since filter
  --auto-since-path <p>  Use birth time of this file for the automatic since filter
  --json                 Print JSON summary instead of human report
  --include-records      Include raw records in JSON output
  -h, --help             Show this help
`);
}

function getPathExtension(filePath) {
	if (typeof filePath !== "string" || filePath.length === 0) return "[unknown]";
	const ext = path.extname(filePath).toLowerCase();
	if (ext) return ext;
	const base = path.basename(filePath);
	if (base.startsWith(".") && !base.slice(1).includes(".")) return base.toLowerCase();
	return "[no_ext]";
}

function utf8Bytes(value) {
	return Buffer.byteLength(value ?? "", "utf8");
}

function longestCommonPrefixLength(a, b) {
	const max = Math.min(a.length, b.length);
	let index = 0;
	while (index < max && a[index] === b[index]) index++;
	return index;
}

function longestCommonSuffixLength(a, b) {
	const max = Math.min(a.length, b.length);
	let index = 0;
	while (index < max && a[a.length - 1 - index] === b[b.length - 1 - index]) index++;
	return index;
}

function analyzeReplacement(oldText, newText) {
	const prefixChars = longestCommonPrefixLength(oldText, newText);
	const oldRemainder = oldText.slice(prefixChars);
	const newRemainder = newText.slice(prefixChars);
	const suffixChars = longestCommonSuffixLength(oldRemainder, newRemainder);
	const oldCore = suffixChars > 0 ? oldRemainder.slice(0, -suffixChars) : oldRemainder;
	const newCore = suffixChars > 0 ? newRemainder.slice(0, -suffixChars) : newRemainder;
	const prefix = oldText.slice(0, prefixChars);
	const suffix = suffixChars > 0 ? oldRemainder.slice(-suffixChars) : "";

	const oldBytes = utf8Bytes(oldText);
	const newBytes = utf8Bytes(newText);
	const sharedPrefixBytes = utf8Bytes(prefix);
	const sharedSuffixBytes = utf8Bytes(suffix);
	const sharedContextBytes = sharedPrefixBytes + sharedSuffixBytes;
	const coreOldBytes = utf8Bytes(oldCore);
	const coreNewBytes = utf8Bytes(newCore);
	const coreBytes = coreOldBytes + coreNewBytes;
	const totalEditBytes = oldBytes + newBytes;
	const wrapperPayloadBytes = totalEditBytes - coreBytes;
	const inflationRatio = coreBytes === 0 ? null : totalEditBytes / coreBytes;

	return {
		oldBytes,
		newBytes,
		totalEditBytes,
		sharedPrefixBytes,
		sharedSuffixBytes,
		sharedContextBytes,
		coreOldBytes,
		coreNewBytes,
		coreBytes,
		wrapperPayloadBytes,
		inflationRatio,
		noCoreChange: coreBytes === 0,
	};
}

function formatRatio(value) {
	if (value === null) return "no-core-change";
	if (!Number.isFinite(value)) return "∞";
	if (value >= 100) return `${value.toFixed(0)}x`;
	if (value >= 10) return `${value.toFixed(1)}x`;
	return `${value.toFixed(2)}x`;
}

function formatBytes(value) {
	if (value < 1024) return `${value}B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 10 * 1024 ? 0 : 1)}KB`;
	return `${(value / (1024 * 1024)).toFixed(1)}MB`;
}

function classifyErrorKind(text, isError, matchedResult) {
	if (!matchedResult) return "missing_result";
	if (!isError) return null;
	const normalized = text.toLowerCase();
	if (normalized.includes("file not found")) return "file_not_found";
	if (normalized.includes("could not find the exact text")) return "not_found_exact_text";
	if (normalized.includes("found multiple occurrences") || /^found \d+ occurrences/m.test(normalized)) {
		return "multiple_occurrences";
	}
	if (normalized.includes("no changes made")) return "no_changes_made";
	if (normalized.includes("input is invalid")) return "invalid_input";
	if (normalized.includes("must not overlap")) return "overlapping_edits";
	if (normalized.includes("aborted")) return "aborted";
	return "other";
}

function getArgStyle(args) {
	const hasEdits = Array.isArray(args?.edits);
	const hasOldText = typeof args?.oldText === "string" || typeof args?.newText === "string";
	const hasOldString = typeof args?.old_string === "string" || typeof args?.new_string === "string";
	if (hasEdits) return "edits";
	if (hasOldText && hasOldString) return "mixed";
	if (hasOldText) return "oldText/newText";
	if (hasOldString) return "old_string/new_string";
	return "unknown";
}

function analyzeToolArguments(args) {
	const normalizedArgs = args && typeof args === "object" ? args : {};
	const filePath = typeof normalizedArgs.path === "string" ? normalizedArgs.path : "";
	const extension = getPathExtension(filePath);
	const argStyle = getArgStyle(normalizedArgs);

	if (Array.isArray(normalizedArgs.edits)) {
		const perEdit = normalizedArgs.edits.map((edit) =>
			analyzeReplacement(typeof edit?.oldText === "string" ? edit.oldText : "", typeof edit?.newText === "string" ? edit.newText : "")
		);
		const [medianEditInflationRatio, maxEditInflationRatio] = inflationQuantiles(perEdit, 0.5, 1);
		const totals = perEdit.reduce(
			(acc, edit) => ({
				oldBytes: acc.oldBytes + edit.oldBytes,
				newBytes: acc.newBytes + edit.newBytes,
				totalEditBytes: acc.totalEditBytes + edit.totalEditBytes,
				sharedPrefixBytes: acc.sharedPrefixBytes + edit.sharedPrefixBytes,
				sharedSuffixBytes: acc.sharedSuffixBytes + edit.sharedSuffixBytes,
				sharedContextBytes: acc.sharedContextBytes + edit.sharedContextBytes,
				coreOldBytes: acc.coreOldBytes + edit.coreOldBytes,
				coreNewBytes: acc.coreNewBytes + edit.coreNewBytes,
				coreBytes: acc.coreBytes + edit.coreBytes,
				wrapperPayloadBytes: acc.wrapperPayloadBytes + edit.wrapperPayloadBytes,
				noCoreChangeCount: acc.noCoreChangeCount + (edit.noCoreChange ? 1 : 0),
			}),
			{
				oldBytes: 0,
				newBytes: 0,
				totalEditBytes: 0,
				sharedPrefixBytes: 0,
				sharedSuffixBytes: 0,
				sharedContextBytes: 0,
				coreOldBytes: 0,
				coreNewBytes: 0,
				coreBytes: 0,
				wrapperPayloadBytes: 0,
				noCoreChangeCount: 0,
			}
		);
		return {
			path: filePath,
			extension,
			mode: "multi",
			argStyle,
			editsCount: normalizedArgs.edits.length,
			...totals,
			inflationRatio: totals.coreBytes === 0 ? null : totals.totalEditBytes / totals.coreBytes,
			medianEditInflationRatio,
			maxEditInflationRatio,
			perEdit,
		};
	}

	const oldText = typeof normalizedArgs.oldText === "string" ? normalizedArgs.oldText : typeof normalizedArgs.old_string === "string" ? normalizedArgs.old_string : "";
	const newText = typeof normalizedArgs.newText === "string" ? normalizedArgs.newText : typeof normalizedArgs.new_string === "string" ? normalizedArgs.new_string : "";
	const replacement = analyzeReplacement(oldText, newText);
	return {
		path: filePath,
		extension,
		mode: "single",
		argStyle,
		editsCount: 1,
		...replacement,
		medianEditInflationRatio: replacement.inflationRatio,
		maxEditInflationRatio: replacement.inflationRatio,
		perEdit: [replacement],
	};
}

function groupCounts(records, field, keyFn) {
	const counts = new Map();
	for (const record of records) {
		const key = keyFn(record);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts]
		.sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
		.map(([key, count]) => ({ [field]: key, count }));
}

function inflationQuantiles(records, ...ranks) {
	return quantiles(records.map((record) => record.inflationRatio), ...ranks);
}

function editOutcomes(records) {
	let success = 0;
	let failed = 0;
	for (const record of records) {
		if (record.success === true) success++;
		else if (record.success === false) failed++;
	}
	const resolved = success + failed;
	return {
		calls: records.length, resolved, success, failed, unresolved: records.length - resolved,
		successRate: resolved === 0 ? null : success / resolved,
		failureRate: resolved === 0 ? null : failed / resolved,
	};
}

function summarizeGroups(records, keyFn) {
	return [...Map.groupBy(records, keyFn).entries()]
		.map(([key, group]) => {
			const { resolved, success, failed, unresolved, successRate } = editOutcomes(group);
			const multi = group.filter((record) => record.mode === "multi").length;
			const [medianInflation, p95Inflation] = inflationQuantiles(group, 0.5, 0.95);
			return {
				key,
				calls: group.length,
				resolved,
				success,
				failed,
				unresolved,
				multi,
				multiRate: group.length === 0 ? null : multi / group.length,
				successRate,
				medianInflation,
				p95Inflation,
			};
		})
		.sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
}

function buildSameFileClusterStats(records) {
	const groups = Map.groupBy(records, (record) => `${assistantMessageKey(record)}::${record.path}`);
	const clusters = [...groups.values()].filter((group) => group.length >= 2);
	const assistantMessagesWithCluster = new Set(clusters.map((group) => assistantMessageKey(group[0])));
	const assistantMessagesWithMultiEdit = new Set(
		records
			.filter((record) => record.mode === "multi" && record.editsCount > 1)
			.map(assistantMessageKey)
	);
	const callsInsideClusters = clusters.reduce((sum, group) => sum + group.length, 0);

	return {
		clustersCount: clusters.length,
		assistantMessagesWithCluster: assistantMessagesWithCluster.size,
		assistantMessagesWithMultiEdit: assistantMessagesWithMultiEdit.size,
		callsInsideClusters,
		averageCallsPerCluster: clusters.length === 0 ? null : callsInsideClusters / clusters.length,
		ratioClusterAssistantMessagesToMultiEditAssistantMessages:
			assistantMessagesWithMultiEdit.size === 0 ? null : assistantMessagesWithCluster.size / assistantMessagesWithMultiEdit.size,
	};
}

function buildInflationBuckets(records) {
	const buckets = [
		{ key: "no_core_change", label: "no-core-change", test: (record) => record.inflationRatio === null },
		{ key: "lt4", label: "<4x", test: (record) => record.inflationRatio !== null && record.inflationRatio < 4 },
		{ key: "4to10", label: "4-10x", test: (record) => record.inflationRatio !== null && record.inflationRatio >= 4 && record.inflationRatio < 10 },
		{ key: "10to25", label: "10-25x", test: (record) => record.inflationRatio !== null && record.inflationRatio >= 10 && record.inflationRatio < 25 },
		{ key: "gte25", label: "25x+", test: (record) => record.inflationRatio !== null && record.inflationRatio >= 25 },
	];

	return buckets.map((bucket) => {
		const { calls, resolved, failed, failureRate } = editOutcomes(records.filter(bucket.test));
		return { key: bucket.key, label: bucket.label, count: calls, resolved, failed, failureRate };
	});
}

function buildHugeReplacementStats(records) {
	const thresholds = [1024, 4096, 16384, 65536];
	return thresholds.map((threshold) => ({
		threshold,
		count: records.filter((record) => record.totalEditBytes > threshold).length,
	}));
}

function buildWorstExamples(records, top) {
	const scored = [...records].sort((a, b) => {
		const aScore = a.inflationRatio === null ? Number.POSITIVE_INFINITY : a.inflationRatio;
		const bScore = b.inflationRatio === null ? Number.POSITIVE_INFINITY : b.inflationRatio;
		if (aScore !== bScore) return bScore - aScore;
		if (a.totalEditBytes !== b.totalEditBytes) return b.totalEditBytes - a.totalEditBytes;
		return a.path.localeCompare(b.path);
	});

	return scored.slice(0, top).map((record) => ({
		providerModel: record.providerModel,
		extension: record.extension,
		path: record.path,
		inflationRatio: record.inflationRatio,
		totalEditBytes: record.totalEditBytes,
		coreBytes: record.coreBytes,
		mode: record.mode,
		editsCount: record.editsCount,
		failed: record.success === false,
		errorKind: record.errorKind,
		sessionFile: record.sessionFile,
	}));
}

function buildSummary(records, meta, options) {
	const uniqueAssistantMessages = new Set(records.map(assistantMessageKey)).size;
	const { resolved, success, failed, unresolved } = editOutcomes(records);
	const modeStats = ["single", "multi"].map((mode) => ({
		mode,
		...editOutcomes(records.filter((record) => record.mode === mode)),
	}));
	const multiEditLengthBuckets = [
		{ key: "1", label: "edits.length === 1", test: (record) => record.mode === "multi" && record.editsCount === 1 },
		{ key: "2", label: "edits.length === 2", test: (record) => record.mode === "multi" && record.editsCount === 2 },
		{ key: "3plus", label: "edits.length >= 3", test: (record) => record.mode === "multi" && record.editsCount >= 3 },
	].map(({ key, label, test }) => ({ key, label, ...editOutcomes(records.filter(test)) }));
	const argStyles = groupCounts(records, "style", (record) => record.argStyle);
	const providerStats = summarizeGroups(records, (record) => record.providerModel);
	const extensionStats = summarizeGroups(records, (record) => record.extension);
	const [median, p90, p95, p99] = inflationQuantiles(records, 0.5, 0.9, 0.95, 0.99);
	const noCoreChange = records.filter((record) => record.inflationRatio === null).length;
	const pathologicalThresholds = [10, 25, 100].map((threshold) => ({
		threshold,
		count: records.filter((record) => record.inflationRatio !== null && record.inflationRatio >= threshold).length,
	}));
	const failureKinds = groupCounts(records.filter((record) => record.success === false), "kind", (record) => record.errorKind ?? "other");

	return {
		filters: {
			model: options.modelFilter ?? null,
			extension: options.extFilter ?? null,
			failedOnly: options.failedOnly,
		},
		scan: meta,
		counts: {
			assistantMessagesWithEditCalls: uniqueAssistantMessages,
			totalEditCalls: records.length,
			resolvedEditCalls: resolved,
			success,
			failed,
			unresolved,
			...Object.fromEntries(modeStats.map(({ mode, calls }) => [mode, calls])),
			noCoreChange,
		},
		modeStats,
		multiEditLengthBuckets,
		argStyles,
		providerStats,
		extensionStats,
		inflation: {
			median, p90, p95, p99,
			pathologicalThresholds,
			hugeReplacements: buildHugeReplacementStats(records),
			failureByBucket: buildInflationBuckets(records),
		},
		sameFileClusters: buildSameFileClusterStats(records),
		failureKinds,
		worstExamples: buildWorstExamples(records, options.top),
	};
}

function printGroupTable(title, groups, formatter) {
	if (groups.length === 0) return;
	console.log(`\n${title}`);
	for (const group of groups) {
		console.log(formatter(group));
	}
}

function printHumanReport(summary) {
	const { scan, counts, modeStats, multiEditLengthBuckets, argStyles, providerStats, extensionStats, inflation, sameFileClusters, failureKinds, worstExamples, filters } = summary;
	for (const line of sessionScanHeaderLines(scan)) console.log(line);
	console.log(`Found ${formatInt(counts.totalEditCalls)} edit tool calls in ${formatInt(counts.assistantMessagesWithEditCalls)} assistant messages`);
	if (filters.model || filters.extension || filters.failedOnly) {
		const filterParts = [];
		if (filters.model) filterParts.push(`model contains \"${filters.model}\"`);
		if (filters.extension) filterParts.push(`extension = ${filters.extension}`);
		if (filters.failedOnly) filterParts.push("failed only");
		console.log(`Filters: ${filterParts.join(", ")}`);
	}

	console.log("\nSuccess rate");
	console.log(`  success:    ${formatInt(counts.success)}  ${formatPercent(counts.success, counts.resolvedEditCalls)}`);
	console.log(`  failed:     ${formatInt(counts.failed)}  ${formatPercent(counts.failed, counts.resolvedEditCalls)}`);
	console.log(`  unresolved: ${formatInt(counts.unresolved)}`);

	console.log("\nMode usage");
	console.log(`  single replacement: ${formatInt(counts.single)}  ${formatPercent(counts.single, counts.totalEditCalls)}`);
	console.log(`  multi-edit (edits): ${formatInt(counts.multi)}  ${formatPercent(counts.multi, counts.totalEditCalls)}`);

	const outcomeRate = (count, resolved) => formatPercent(count, resolved).padStart(resolved === 0 ? 0 : 6);
	const outcomes = ({ success, failed, resolved }) => `success=${outcomeRate(success, resolved)} failed=${outcomeRate(failed, resolved)}`;
	console.log("\nFailures by edit type");
	for (const mode of modeStats) {
		console.log(
			`  ${mode.mode.padEnd(6)} calls=${formatInt(mode.calls).padStart(4)} ${outcomes(mode)} unresolved=${formatInt(mode.unresolved)}`
		);
	}

	console.log("\nMulti-edit bucket split");
	for (const bucket of multiEditLengthBuckets) {
		console.log(
			`  ${bucket.label.padEnd(20)} ${formatInt(bucket.calls).padStart(4)} calls  ${outcomes(bucket)}`
		);
	}

	console.log("\nArgument style");
	for (const entry of argStyles) {
		console.log(`  ${entry.style.padEnd(22)} ${formatInt(entry.count).padStart(8)}  ${formatPercent(entry.count, counts.totalEditCalls)}`);
	}

	printGroupTable("By provider/model", providerStats, (group) => {
		return [
			`  ${group.key}`,
			`    calls: ${formatInt(group.calls)}`,
			`    success: ${formatPercent(group.success, group.resolved)}`,
			`    multi-edit: ${formatPercent(group.multi, group.calls)}`,
			`    median inflation: ${formatRatio(group.medianInflation)}`,
			`    p95 inflation: ${formatRatio(group.p95Inflation)}`,
		].join("\n");
	});

	printGroupTable("By file extension", extensionStats, (group) => {
		return `  ${group.key.padEnd(10)} calls=${formatInt(group.calls).padStart(6)}  success=${outcomeRate(group.success, group.resolved)}  medianInflation=${formatRatio(group.medianInflation)}`;
	});

	console.log("\nContext inflation");
	console.log(`  median inflation: ${formatRatio(inflation.median)}`);
	console.log(`  p90 inflation:    ${formatRatio(inflation.p90)}`);
	console.log(`  p95 inflation:    ${formatRatio(inflation.p95)}`);
	console.log(`  p99 inflation:    ${formatRatio(inflation.p99)}`);
	console.log(`  no-core-change:   ${formatInt(counts.noCoreChange)}`);

	console.log("\nHuge replacements");
	for (const entry of inflation.hugeReplacements) {
		console.log(`  >${formatBytes(entry.threshold).padEnd(6)} ${formatInt(entry.count).padStart(8)}`);
	}

	console.log("\nPathological wrappers");
	for (const entry of inflation.pathologicalThresholds) {
		console.log(`  inflation >= ${String(entry.threshold).padEnd(3)}x ${formatInt(entry.count).padStart(8)}`);
	}

	console.log("\nSame-file multi-call behavior");
	console.log(`  assistant msgs with 2+ edit calls to same file: ${formatInt(sameFileClusters.assistantMessagesWithCluster)}`);
	console.log(`  total same-file clusters:                      ${formatInt(sameFileClusters.clustersCount)}`);
	console.log(`  calls inside those clusters:                  ${formatInt(sameFileClusters.callsInsideClusters)}`);
	console.log(`  average calls per cluster:                    ${sameFileClusters.averageCallsPerCluster === null ? "n/a" : sameFileClusters.averageCallsPerCluster.toFixed(2)}`);
	console.log(`  assistant msgs using one multi-edit call:     ${formatInt(sameFileClusters.assistantMessagesWithMultiEdit)}`);
	console.log(`  ratio multi-call / multi-edit assistant msgs: ${sameFileClusters.ratioClusterAssistantMessagesToMultiEditAssistantMessages === null ? "n/a" : sameFileClusters.ratioClusterAssistantMessagesToMultiEditAssistantMessages.toFixed(2)}`);

	console.log("\nFailures by kind");
	if (failureKinds.length === 0) {
		console.log("  none");
	} else {
		for (const failure of failureKinds) {
			console.log(`  ${failure.kind.padEnd(22)} ${formatInt(failure.count).padStart(8)}`);
		}
	}

	console.log("\nFailure rate by inflation bucket");
	for (const bucket of inflation.failureByBucket) {
		console.log(`  ${bucket.label.padEnd(14)} ${outcomeRate(bucket.failed, bucket.resolved)}  (${formatInt(bucket.count)} calls)`);
	}

	console.log(`\nWorst ${formatInt(worstExamples.length)} examples`);
	for (let i = 0; i < worstExamples.length; i++) {
		const example = worstExamples[i];
		console.log(
			`  ${i + 1}. ${example.providerModel} ${example.extension} inflation=${formatRatio(example.inflationRatio)} failed=${example.failed ? example.errorKind : "false"}`
		);
		console.log(`     path: ${example.path}`);
		console.log(`     totalEditBytes=${formatBytes(example.totalEditBytes)} coreBytes=${formatBytes(example.coreBytes)} mode=${example.mode} edits=${example.editsCount}`);
	}

	if (scan.malformedLines > 0 || scan.unmatchedToolResults > 0) {
		console.log("\nParser notes");
		if (scan.malformedLines > 0) console.log(`  malformed lines skipped: ${formatInt(scan.malformedLines)}`);
		if (scan.unmatchedToolResults > 0) console.log(`  unmatched edit tool results: ${formatInt(scan.unmatchedToolResults)}`);
	}
}

async function scanSessions(sessionsDir, since) {
	const records = [];
	let sessionFilesWithEditCalls = 0;
	let unmatchedToolResults = 0;
	const { meta } = await scanSessionJsonl({
		sessionsDir,
		sinceMs: since?.ms ?? null,
		createSession: () => ({ pending: new Map(), fileHadEditCall: false }),
		onEntry: (entry, session, sessionFile) => {
			if (entry?.type !== "message" || !entry.message) return;
			const message = entry.message;

			for (const block of assistantToolCalls(message)) {
				if (block?.type !== "toolCall" || block.name !== "edit") continue;
				session.fileHadEditCall = true;
				const analysis = analyzeToolArguments(block.arguments);
				const record = {
						sessionFile,
						toolCallId: typeof block.id === "string" ? block.id : "",
						...assistantRecordIdentity(entry, message),
						success: null,
						errorKind: null,
						errorText: "",
						resultSummary: "",
						matchedResult: false,
						...analysis,
				};
				records.push(record);
				if (record.toolCallId) session.pending.set(record.toolCallId, record);
			}

			if (message.role === "toolResult" && message.toolName === "edit") {
				const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
				const record = session.pending.get(toolCallId);
				if (!record) {
					unmatchedToolResults++;
					return;
				}
				const text = messageText(message.content, "\n");
				record.matchedResult = true;
				record.success = message.isError === true ? false : true;
				record.resultSummary = text;
				record.errorText = message.isError === true ? text : "";
				record.errorKind = classifyErrorKind(text, message.isError === true, true);
				session.pending.delete(toolCallId);
			}
		},
		onSessionEnd: (session) => {
			for (const record of session.pending.values()) {
				record.matchedResult = false;
				record.success = null;
				record.errorKind = classifyErrorKind("", false, false);
			}
			if (session.fileHadEditCall) sessionFilesWithEditCalls++;
		},
	});

	const { malformedLines, ...scan } = meta;
	return { records, meta: { ...scan, sessionFilesWithEditCalls, since, malformedLines, unmatchedToolResults } };
}

runToolStatsCli({
	defaults: { autoSincePath: DEFAULT_ACTIVE_EDIT_EXTENSION_PATH, failedOnly: false },
	parseSpecific(arg, index, argv, options) {
		if (arg === "--failed-only") options.failedOnly = true;
		else if (arg === "--ext") options.extFilter = argv[++index]?.toLowerCase();
		else return null;
		return index;
	},
	includeRecord(record, options) {
		return (!options.extFilter || record.extension === options.extFilter) && (!options.failedOnly || record.success === false);
	},
	printHelp, scanSessions, buildSummary, printHumanReport,
});
