#!/usr/bin/env node

import path from "node:path";
import {
	assistantMessageKey,
	assistantRecordIdentity,
	assistantToolCalls,
	DEFAULT_TOP,
	formatInt,
	formatPartPercent as formatPercent,
	formatReportDay as formatDay,
	getReportTimeZoneParts,
	median,
	printSessionReportHtml,
	REPORT_TIME_ZONE,
	runToolStatsCli,
	scanSessionJsonl,
	sessionScanHeaderLines,
} from "./session-stats-common.mjs";

const DEFAULT_ACTIVE_READ_TOOL_PATH = path.join(process.cwd(), "packages/coding-agent/src/core/tools/read.ts");
const CHART_WIDTH = 40;

function printHelp() {
	console.log(`Usage: node scripts/read-tool-stats.mjs [options]

Options:
  --sessions-dir <path>  Sessions directory (default: ~/.pi/agent/sessions)
  --model <substring>    Filter provider/model by substring
  --top <n>              Number of examples to show (default: ${DEFAULT_TOP})
  --since <iso>          Only scan session files created at or after this ISO time
  --all-sessions         Disable the automatic since filter
  --auto-since-path <p>  Use birth time of this file for the automatic since filter
  --bucket <day|week>    Time bucket for trend chart (default: week)
  --json                 Print JSON summary instead of HTML report
  --text                 Print plain text report instead of HTML
  --include-records      Include raw records in JSON output
  -h, --help             Show this help
`);
}

function startOfReportTimeZoneWeek(ms) {
	const parts = getReportTimeZoneParts(ms);
	const dayIndex = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday ?? "Mon");
	const localMidnightAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
	return localMidnightAsUtc - Math.max(dayIndex, 0) * 24 * 60 * 60 * 1000;
}

function getTimeBucket(ms, bucket) {
	if (!Number.isFinite(ms)) return "[unknown]";
	if (bucket === "day") return formatDay(ms);
	return formatDay(startOfReportTimeZoneWeek(ms));
}

function getHourOfDayBucket(ms) {
	if (!Number.isFinite(ms)) return "[unknown]";
	return `${getReportTimeZoneParts(ms).hour}:00`;
}

function formatRate(value) {
	return Number.isFinite(value) ? value.toFixed(2) : "n/a";
}

function formatReadShare(part, total, gap = " ") {
	const percent = part === null ? "n/a" : formatPercent(part, total).padStart(6);
	const filled = total === 0 ? 0 : Math.round(((part ?? 0) / total) * CHART_WIDTH);
	return `${percent}${gap}${"█".repeat(filled)}${"░".repeat(CHART_WIDTH - filled)}`;
}

function formatReadTotal(count, total, gap = " ") {
	return `${formatInt(count).padStart(8)}${gap}${formatReadShare(count, total, gap)}`;
}

function classifyRead(args) {
	const normalizedArgs = args && typeof args === "object" ? args : {};
	const hasOffset = Object.hasOwn(normalizedArgs, "offset") && normalizedArgs.offset !== undefined && normalizedArgs.offset !== null;
	const hasLimit = Object.hasOwn(normalizedArgs, "limit") && normalizedArgs.limit !== undefined && normalizedArgs.limit !== null;
	return {
		path: typeof normalizedArgs.path === "string" ? normalizedArgs.path : "",
		offset: hasOffset ? normalizedArgs.offset : null,
		limit: hasLimit ? normalizedArgs.limit : null,
		mode: hasOffset || hasLimit ? "partial" : "full",
	};
}

function readCounts(records) {
	const reads = records.length;
	let full = 0;
	for (const record of records) if (record.mode === "full") full++;
	const partial = reads - full;
	return { full, partial, fullRate: reads ? full / reads : null, partialRate: reads ? partial / reads : null };
}

function summarizeReads(key, records) {
	const { full, partial, fullRate, partialRate } = readCounts(records);
	const assistantMessages = new Set(records.map(assistantMessageKey)).size;
	return { key, reads: records.length, assistantMessages, full, partial, fullRate, partialRate };
}

function summarizeTimeBuckets(records, keyFn) {
	const raw = [];
	const normalized = [];
	for (const [key, group] of [...Map.groupBy(records, keyFn)].sort(([a], [b]) => a.localeCompare(b))) {
		const summary = summarizeReads(key, group);
		raw.push(summary);
		const { reads, full, partial } = summary;
		const bySession = Map.groupBy(group, (record) => record.sessionFile);
		const sessions = bySession.size;
		normalized.push({
			key, sessions, reads, full, partial,
			readsPerSession: reads / sessions,
			fullPerSession: full / sessions,
			partialPerSession: partial / sessions,
			medianSessionPartialRate: median([...bySession.values()].map((rows) => readCounts(rows).partialRate)),
		});
	}
	return [raw, normalized];
}

function readTimeStats(records, bucket) {
	const [timeStats, normalizedTimeStats] = summarizeTimeBuckets(records, (record) => getTimeBucket(record.timestampMs, bucket));
	const [timeOfDayStats, normalizedTimeOfDayStats] = summarizeTimeBuckets(records, (record) => getHourOfDayBucket(record.timestampMs));
	return { timeStats, normalizedTimeStats, timeOfDayStats, normalizedTimeOfDayStats };
}

function buildSummary(records, meta, options) {
	const providers = Map.groupBy(records, (record) => record.providerModel);
	const providerStats = [...providers].map(([key, rows]) => summarizeReads(key, rows))
		.sort((a, b) => b.reads - a.reads || a.key.localeCompare(b.key));
	const timeStatsByProvider = providerStats.map((provider) => ({
		providerModel: provider.key,
		...provider,
		...readTimeStats(providers.get(provider.key), options.bucket),
	}));
	return {
		filters: { model: options.modelFilter ?? null, bucket: options.bucket },
		scan: meta,
		counts: {
			assistantMessagesWithReadCalls: new Set(records.map(assistantMessageKey)).size,
			totalReadCalls: records.length,
			...readCounts(records),
		},
		providerStats,
		...readTimeStats(records, options.bucket),
		timeStatsByProvider,
		examples: records.slice(0, options.top),
	};
}

function buildHumanReport(summary) {
	const { scan, counts, timeStats, normalizedTimeStats, timeOfDayStats, normalizedTimeOfDayStats, timeStatsByProvider, filters } = summary;
	const lines = sessionScanHeaderLines(scan);

	function appendReadGroups(groups, indent) {
		for (const group of groups) {
			lines.push(
				`${indent}${group.key} reads=${formatInt(group.reads).padStart(5)} full=${formatPercent(group.full, group.reads).padStart(6)} partial=${formatReadShare(group.partial, group.reads)}`,
			);
		}
	}

	function appendNormalizedReadGroups(groups, indent) {
		for (const group of groups) {
			lines.push(
				`${indent}${group.key} sessions=${formatInt(group.sessions).padStart(4)} reads/session=${formatRate(group.readsPerSession).padStart(5)} full/session=${formatRate(group.fullPerSession).padStart(5)} partial/session=${formatRate(group.partialPerSession).padStart(5)} medianSessionPartial=${formatReadShare(group.medianSessionPartialRate, 1)}`,
			);
		}
	}

	lines.push(`Report timezone: ${REPORT_TIME_ZONE} (CET/CEST)`);
	lines.push(`Found ${formatInt(counts.totalReadCalls)} read tool calls in ${formatInt(counts.assistantMessagesWithReadCalls)} assistant messages`);
	if (filters.model) lines.push(`Filters: model contains "${filters.model}"`);

	lines.push("\nFull vs partial reads");
	lines.push(`  full:    ${formatReadTotal(counts.full, counts.totalReadCalls, "  ")}`);
	lines.push(`  partial: ${formatReadTotal(counts.partial, counts.totalReadCalls, "  ")}`);

	lines.push(`\nBy ${filters.bucket}`);
	appendReadGroups(timeStats, "  ");

	lines.push("\nBy time of day");
	appendReadGroups(timeOfDayStats, "  ");

	lines.push("\nBy time of day, session-normalized");
	appendNormalizedReadGroups(normalizedTimeOfDayStats, "  ");

	lines.push(`\nBy ${filters.bucket}, session-normalized`);
	appendNormalizedReadGroups(normalizedTimeStats, "  ");

	lines.push(`\nBy provider/model, then by ${filters.bucket}`);
	for (const group of timeStatsByProvider) {
		lines.push(`\n${group.providerModel}`);
		lines.push(`  total reads=${formatInt(group.reads)} assistantMessages=${formatInt(group.assistantMessages)}`);
		lines.push(`  total full    ${formatReadTotal(group.full, group.reads)}`);
		lines.push(`  total partial ${formatReadTotal(group.partial, group.reads)}`);
		lines.push(`  By ${filters.bucket}`);
		appendReadGroups(group.timeStats, "    ");
		lines.push(`  By ${filters.bucket}, session-normalized`);
		appendNormalizedReadGroups(group.normalizedTimeStats, "    ");
		lines.push("  By time of day");
		appendReadGroups(group.timeOfDayStats, "    ");
		lines.push("  By time of day, session-normalized");
		appendNormalizedReadGroups(group.normalizedTimeOfDayStats, "    ");
	}

	if (scan.malformedLines > 0) {
		lines.push("\nParser notes");
		lines.push(`  malformed lines skipped: ${formatInt(scan.malformedLines)}`);
	}
	return lines.join("\n") + "\n";
}

async function scanSessions(sessionsDir, since) {
	const records = [];
	let sessionFilesWithReadCalls = 0;
	const { meta } = await scanSessionJsonl({
		sessionsDir,
		sinceMs: since?.ms ?? null,
		createSession: () => ({ fileHadReadCall: false }),
		onEntry: (entry, session, sessionFile, sessionTimestampMs) => {
			if (entry?.type !== "message" || !entry.message) return;
			const message = entry.message;
			for (const block of assistantToolCalls(message)) {
				if (block?.type !== "toolCall" || block.name !== "read") continue;
				session.fileHadReadCall = true;
				records.push({
					sessionFile,
					toolCallId: typeof block.id === "string" ? block.id : "",
					timestampMs: Date.parse(entry.timestamp) || sessionTimestampMs || 0,
					...assistantRecordIdentity(entry, message),
					...classifyRead(block.arguments),
				});
			}
		},
		onSessionEnd: (session) => {
			if (session.fileHadReadCall) sessionFilesWithReadCalls++;
		},
	});
	const { malformedLines, ...scan } = meta;
	return { records, meta: { ...scan, sessionFilesWithReadCalls, since, malformedLines } };
}

runToolStatsCli({
	defaults: { autoSincePath: DEFAULT_ACTIVE_READ_TOOL_PATH, bucket: "week" },
	parseSpecific(arg, index, argv, options) {
		if (arg !== "--bucket") return null;
		const value = argv[++index];
		if (value !== "day" && value !== "week") throw new Error("--bucket must be day or week");
		options.bucket = value;
		return index;
	},
	printHelp, scanSessions, buildSummary,
	printHumanReport: (summary) => process.stdout.write(buildHumanReport(summary)),
	printHtmlReport: (summary) => printSessionReportHtml("Read tool stats", buildHumanReport(summary)),
});
