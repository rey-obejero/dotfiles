/**
 * Command Code: ZDR, quota and usage
 *
 * Command Code's Provider API enforces zero data retention per request with
 * `x-cmd-zdr: 1`. The header is injected at the `fetch` layer so it also
 * covers subagents, title generation, compaction, cache warming, and usage
 * probes, not just the active chat model.
 *
 * ZDR state is per session: `CMD_ZDR=1` seeds a new session as enabled and an
 * unset/`0` value seeds it disabled. A `/cmd zdr` change overrides that choice
 * for the current session only; nothing is written to disk. Subagent requests
 * inherit the root session's choice.
 *
 * ZDR is not free: a model with no ZDR-capable upstream fails with HTTP 422
 * (`cmd_zdr_no_providers`) rather than falling back, and routing may change
 * cost.
 *
 * `/cmd` is the single Command Code command:
 *
 *   /cmd usage           transcript account view: 5-hour, weekly and monthly
 *                        limits, balance and period, then the billing period's
 *                        requests, tokens and spend
 *   /cmd zdr on|off      change this session's ZDR choice
 *   /cmd zdr status      show the current state (bare `/cmd zdr` works too)
 *
 * `usage` reads the account's `/alpha/*` routes with the stored Command Code
 * key and reports the account's billing period, not this session's tokens.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";


const HEADER = "x-cmd-zdr";
const HOST = "commandcode.ai";
const WRAPPER = Symbol.for("omp.commandcode-zdr.fetch");
const USAGE_MESSAGE_TYPE = "Command Code usage";

const API_ORIGIN = "https://api.commandcode.ai";
const FETCH_TIMEOUT_MS = 20_000;
const MEMO_MS = 30_000;
const SEP = " · ";
const NUMBER = new Intl.NumberFormat("en-US");
const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

interface ZdrState {
	enabled: boolean;
}

const bySession = new Map<string, ZdrState>();
const sessionByAgent = new Map<string, string>();
const parentByAgent = new Map<string, string | undefined>();
let activeSessionId: string | undefined;

function stateFor(sessionId: string): ZdrState {
	let state = bySession.get(sessionId);
	if (!state) {
		state = { enabled: process.env.CMD_ZDR === "1" };
		bySession.set(sessionId, state);
	}
	return state;
}

function rootSessionId(ctx: ExtensionContext): string {
	const own = ctx.sessionManager.getSessionId();
	sessionByAgent.set(ctx.agent.id, own);
	parentByAgent.set(ctx.agent.id, ctx.agent.parentId);

	let sessionId = own;
	let agentId = ctx.agent.id;
	const seen = new Set<string>();
	while (true) {
		const parent = parentByAgent.get(agentId);
		if (!parent || seen.has(parent)) break;
		seen.add(parent);
		const parentSession = sessionByAgent.get(parent);
		if (!parentSession) break;
		sessionId = parentSession;
		agentId = parent;
	}
	return sessionId;
}

function activate(ctx: ExtensionContext): ZdrState {
	activeSessionId = rootSessionId(ctx);
	return stateFor(activeSessionId);
}

function statusLine(state: ZdrState): string {
	return `Command Code ZDR: ${state.enabled ? "On" : "Off"}.`;
}

function installFetchWrapper(): void {
	const root = globalThis as typeof globalThis & { [WRAPPER]?: true };
	if (root[WRAPPER]) return;

	const original = globalThis.fetch;
	const wrapper = ((input: RequestInfo | URL, init?: RequestInit) => {
		const state = activeSessionId ? bySession.get(activeSessionId) : undefined;
		const enabled = state ? state.enabled : process.env.CMD_ZDR === "1";
		if (!enabled) return original(input, init);

		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (!url.includes(HOST)) return original(input, init);

		const baseHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const headers = new Headers(baseHeaders);
		headers.set(HEADER, "1");
		return original(input, { ...(init ?? {}), headers });
	}) as typeof fetch;

	(wrapper as unknown as Record<symbol, unknown>)[WRAPPER] = true;
	globalThis.fetch = wrapper;
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

type ApiResult<T> = { ok: true; body: T } | { ok: false; status?: number; error: string };

async function apiGet<T>(key: string, path: string): Promise<ApiResult<T>> {
	try {
		const response = await fetch(`${API_ORIGIN}${path}`, {
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) {
			return {
				ok: false,
				status: response.status,
				error:
					response.status === 401 || response.status === 403
						? `key rejected (HTTP ${response.status})`
						: `HTTP ${response.status}`,
			};
		}
		return { ok: true, body: (await response.json()) as T };
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") {
			return { ok: false, error: "timeout after 20s" };
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function settled<T>(result: PromiseSettledResult<ApiResult<T>>): ApiResult<T> {
	return result.status === "fulfilled" ? result.value : { ok: false, error: String(result.reason) };
}

/**
 * The stored omp credential is the normal source. The environment and the
 * Command Code CLI's own `auth.json` are fallbacks for setups that never ran
 * `/login`.
 */
async function resolveApiKey(ctx: ExtensionContext): Promise<string | undefined> {
	try {
		const stored = await ctx.modelRegistry.authStorage.keys.get("commandcode");
		if (stored) return stored;
	} catch {
		// Fall through to the environment and the CLI's credential file.
	}
	const fromEnv = process.env.COMMAND_CODE_API_KEY ?? process.env.COMMANDCODE_API_KEY;
	if (fromEnv) return fromEnv;
	try {
		const parsed = JSON.parse(readFileSync(join(homedir(), ".commandcode/auth.json"), "utf8")) as {
			apiKey?: unknown;
		};
		if (typeof parsed.apiKey === "string" && parsed.apiKey) return parsed.apiKey;
	} catch {
		// No CLI credential file; the caller reports the miss.
	}
	return undefined;
}

// ─── Dashboard ──────────────────────────────────────────────────────────────

interface WindowLimit {
	used?: number;
	cap?: number;
	resetAt?: number;
	exceeded?: boolean;
}

interface Dashboard {
	fetchedAt: number;
	whoami?: { id?: string; email?: string; orgId?: string };
	credits?: {
		monthly?: number;
		purchased?: number;
		free?: number;
		planId?: string;
		fiveHour?: WindowLimit;
		weekly?: WindowLimit;
	};
	subscription?: {
		planId?: string;
		status?: string;
		periodStart?: number;
		periodEnd?: number;
		cancelAtPeriodEnd?: boolean;
	};
	usage?: {
		totalCount?: number;
		completedCount?: number;
		failedCount?: number;
		successRate?: number;
		tokensIn?: number;
		tokensOut?: number;
		credits?: number;
		averageCost?: number;
		periodBasis?: string;
	};
	errors: { endpoint: "whoami" | "credits" | "subscriptions" | "usage"; message: string }[];
}

let memo: { at: number; key: string; data: Dashboard } | undefined;

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Bodies arrive either bare or wrapped in `{ data: … }`. */
function payload(body: unknown): Record<string, unknown> {
	const record = asRecord(body);
	return record.data !== undefined && record.data !== null ? asRecord(record.data) : record;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Window timestamps are epoch milliseconds, but ISO strings are accepted too. */
function epoch(value: unknown): number | undefined {
	const parsed =
		typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function windowOf(value: unknown): WindowLimit | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = asRecord(value);
	const used = num(record.used);
	const cap = num(record.cap);
	if (used === undefined && cap === undefined) return undefined;
	return { used, cap, resetAt: epoch(record.resetAt), exceeded: record.exceeded === true };
}

async function loadDashboard(ctx: ExtensionContext): Promise<Dashboard | undefined> {
	const key = await resolveApiKey(ctx);
	if (key === undefined) {
		ctx.ui.notify(
			"No Command Code API key. Set it with /login or COMMAND_CODE_API_KEY.",
			"error",
		);
		return undefined;
	}
	if (memo !== undefined && memo.key === key && Date.now() - memo.at < MEMO_MS) return memo.data;

	const errors: Dashboard["errors"] = [];
	const dashboard: Dashboard = { fetchedAt: Date.now(), errors };

	// whoami first: its `org.id` scopes the two billing reads.
	const whoami = await apiGet<unknown>(key, "/alpha/whoami");
	let orgId: string | undefined;
	if (whoami.ok) {
		const body = payload(whoami.body);
		const user = asRecord(body.user);
		const org = asRecord(body.org);
		orgId = str(org.id);
		dashboard.whoami = { id: str(user.id), email: str(user.email), orgId };
	} else {
		errors.push({ endpoint: "whoami", message: whoami.error });
	}

	const query = orgId === undefined ? "" : `?orgId=${encodeURIComponent(orgId)}`;
	const [creditsResult, subscriptionResult, usageResult] = await Promise.allSettled([
		apiGet<unknown>(key, `/alpha/billing/credits${query}`),
		apiGet<unknown>(key, `/alpha/billing/subscriptions${query}`),
		apiGet<unknown>(key, "/alpha/usage/summary"),
	]);

	const credits = settled(creditsResult);
	if (credits.ok) {
		const body = payload(credits.body);
		const pool = asRecord(body.credits);
		const limits = asRecord(body.windowLimits);
		dashboard.credits = {
			monthly: num(pool.monthlyCredits),
			purchased: num(pool.purchasedCredits),
			free: num(pool.freeCredits),
			planId: str(pool.planId),
			fiveHour: windowOf(limits.fiveHour),
			weekly: windowOf(limits.weekly),
		};
	} else {
		errors.push({ endpoint: "credits", message: credits.error });
	}

	const subscription = settled(subscriptionResult);
	if (subscription.ok) {
		const body = payload(subscription.body);
		dashboard.subscription = {
			planId: str(body.planId),
			status: str(body.status),
			periodStart: epoch(body.currentPeriodStart),
			periodEnd: epoch(body.currentPeriodEnd),
			cancelAtPeriodEnd: body.cancelAtPeriodEnd === true,
		};
	} else {
		errors.push({ endpoint: "subscriptions", message: subscription.error });
	}

	const usage = settled(usageResult);
	if (usage.ok) {
		const body = payload(usage.body);
		dashboard.usage = {
			totalCount: num(body.totalCount),
			completedCount: num(body.completedCount),
			failedCount: num(body.failedCount),
			successRate: num(body.successRate),
			tokensIn: num(body.totalTokensIn),
			tokensOut: num(body.totalTokensOut),
			credits: num(body.totalCredits),
			averageCost: num(body.averageCost),
			periodBasis: str(body.periodBasis),
		};
	} else {
		errors.push({ endpoint: "usage", message: usage.error });
	}

	memo = { at: Date.now(), key, data: dashboard };
	return dashboard;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

/** Style for account rows: terminal renderer passes the theme, plain fallback drops color. */
type Style = {
	fg(color: "muted" | "text" | "success" | "warning" | "error", text: string): string;
};

const PLAIN_STYLE: Style = { fg: (_color, text) => text };
const SHEET_BAR_MAX = 12;
const SHEET_BAR_MIN = 4;
const PCT_WIDTH = 5;

const PLAN_LABELS: readonly (readonly [string, string])[] = [
	["individual-provider", "provider"],
	["individual-pro-v1", "pro"],
	["individual-goat", "goat"],
	["individual-go", "go"],
	["individual-ultra", "ultra"],
	["individual-max", "max"],
	["individual-pro", "pro"],
	["teams-pro", "teams pro"],
];

/** Longest matching prefix wins; an unrecognised id prints raw. */
function planLabel(planId: string | undefined): string | undefined {
	if (!planId) return undefined;
	const normalized = planId.toLowerCase().replaceAll("_", "-");
	const match = PLAN_LABELS.find(([prefix]) => normalized.startsWith(prefix));
	return match ? match[1] : planId;
}

/** Same ladder as `status-line.ts`'s `formatTokens`; duplicated deliberately. */
function tokens(value: number | undefined): string {
	if (value === undefined) return "—";
	const rounded = Math.max(0, Math.round(value));
	if (rounded < 1000) return String(rounded);
	if (rounded < 10_000) return `${(rounded / 1000).toFixed(1)}k`;
	if (rounded < 1_000_000) return `${Math.round(rounded / 1000)}k`;
	if (rounded < 10_000_000) return `${(rounded / 1_000_000).toFixed(1)}M`;
	return `${Math.round(rounded / 1_000_000)}M`;
}

function until(ts: number | undefined): string {
	if (ts === undefined) return "no reset time";
	const minutes = Math.floor((ts - Date.now()) / 60_000);
	if (!Number.isFinite(minutes) || minutes < 1) return "<1m";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 > 0 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	return hours % 24 > 0 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** `YYYY-MM-DD HH:MM` in the local zone, independent of locale. */
function stamp(ts: number): string {
	const date = new Date(ts);
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function bar(
	ratio: number,
	width: number,
	style: Style,
	tone: "success" | "warning" | "error",
): string {
	const bounded = Math.min(1, Math.max(0, ratio));
	const filled = Math.round(bounded * width);
	return style.fg(tone, "█".repeat(filled)) + style.fg("muted", "░".repeat(width - filled));
}

type AccountWindow = {
	short: string;
	label: string;
	used: number;
	cap: number;
	reset: string;
	plainReset: string;
	exceeded: boolean;
};

function accountWindows(data: Dashboard): AccountWindow[] {
	const windows: AccountWindow[] = [];
	const { credits, subscription, usage } = data;
	const pushLimit = (short: string, label: string, limit: WindowLimit | undefined): void => {
		const cap = limit?.cap;
		if (limit === undefined || cap === undefined || cap <= 0) return;
		const duration = until(limit.resetAt);
		windows.push({
			short,
			label,
			used: limit.used ?? 0,
			cap,
			reset: duration,
			plainReset: `resets in ${duration}`,
			exceeded: limit.exceeded === true,
		});
	};
	pushLimit("5h", "5-hour limit", credits?.fiveHour);
	pushLimit("7d", "Weekly limit", credits?.weekly);
	// Neither omp nor the API exposes a monthly window object: derive it the
	// way Command Code's Studio Usage page does — billed ÷ (billed + remaining).
	const remaining = (credits?.monthly ?? 0) + (credits?.purchased ?? 0) + (credits?.free ?? 0);
	const billed = usage?.credits;
	if (credits !== undefined && billed !== undefined && billed > 0) {
		const reset =
			subscription?.periodEnd === undefined ? "no reset time" : SHORT_DATE.format(subscription.periodEnd);
		windows.push({
			short: "month",
			label: "Monthly limit",
			used: billed,
			cap: billed + remaining,
			reset,
			plainReset: `resets ${reset}`,
			exceeded: false,
		});
	}
	return windows;
}

function accountBody(data: Dashboard, style: Style): string[] {
	const lines: string[] = [];
	const failures = new Map(data.errors.map(error => [error.endpoint, error.message]));
	const { credits, subscription, usage } = data;
	const muted = (text: string): string => style.fg("muted", text);
	const value = (text: string): string => style.fg("text", text);
	const sep = muted(SEP);

	const subtitle = [
		planLabel(subscription?.planId ?? credits?.planId),
		subscription?.status,
		data.whoami?.email,
	]
		.filter(part => part !== undefined)
		.join(SEP);
	if (subtitle) lines.push(muted(subtitle));

	for (const window of accountWindows(data)) {
		const ratio = window.used / window.cap;
		const tone: "success" | "warning" | "error" = ratio >= 0.9 ? "error" : ratio >= 0.75 ? "warning" : "success";
		const percent = `${Math.round(ratio * 100)}%`;
		const warning = window.exceeded ? `${sep}${style.fg("error", "EXCEEDED")}` : "";
		lines.push(
			`${muted(`${window.short} `)}${style.fg(tone, percent)} ${value(`${window.used.toFixed(2)}/${window.cap.toFixed(2)} cr`)}${warning}${sep}${muted(window.plainReset)}`,
		);
	}

	const remaining = (credits?.monthly ?? 0) + (credits?.purchased ?? 0) + (credits?.free ?? 0);
	if (credits !== undefined) {
		lines.push(
			`${muted("bal ")}${value(`${remaining.toFixed(2)} cr`)}${sep}${muted(`monthly ${(credits.monthly ?? 0).toFixed(2)} · purchased ${(credits.purchased ?? 0).toFixed(2)} · free ${(credits.free ?? 0).toFixed(2)}`)}`,
		);
	}

	if (subscription?.periodStart !== undefined && subscription.periodEnd !== undefined) {
		const left = Math.max(0, Math.ceil((subscription.periodEnd - Date.now()) / 86_400_000));
		const tail = subscription.cancelAtPeriodEnd ? `${SEP}cancels at period end` : "";
		lines.push(
			`${muted("period ")}${value(`${SHORT_DATE.format(subscription.periodStart)} → ${SHORT_DATE.format(subscription.periodEnd)}`)}${sep}${muted(`${left}d left${tail}`)}`,
		);
	}

	if (lines.length > 0) lines.push("");
	const usageError = failures.get("usage");
	if (usageError !== undefined) {
		lines.push(muted(`usage unavailable (${usageError})`));
	} else if (usage !== undefined) {
		const total = usage.totalCount;
		if (total !== undefined) {
			const parts: string[] = [];
			if (usage.completedCount !== undefined) parts.push(`${NUMBER.format(usage.completedCount)} ok`);
			if (usage.failedCount !== undefined) parts.push(`${NUMBER.format(usage.failedCount)} failed`);
			if (usage.successRate !== undefined) {
				const percent = usage.successRate > 1 ? usage.successRate : usage.successRate * 100;
				parts.push(`${percent.toFixed(1)}% success`);
			}
			lines.push(
				`${muted("requests ")}${value(NUMBER.format(total))}${parts.length > 0 ? `${sep}${muted(parts.join(SEP))}` : ""}`,
			);
		}

		if (usage.tokensIn !== undefined || usage.tokensOut !== undefined) {
			lines.push(`${muted("tokens ")}${value(`${tokens(usage.tokensIn)} in${SEP}${tokens(usage.tokensOut)} out`)}`);
		}

		if (usage.credits !== undefined) {
			const average =
				usage.averageCost === undefined
					? undefined
					: `avg ${usage.averageCost < 0.01 ? usage.averageCost.toFixed(4) : usage.averageCost.toFixed(2)} cr/request`;
			lines.push(
				`${muted("spend ")}${value(`${usage.credits.toFixed(2)} cr`)}${average === undefined ? "" : `${sep}${muted(average)}`}`,
			);
		}

		if (usage.periodBasis !== undefined) lines.push(`${muted("basis ")}${value(usage.periodBasis)}`);
	}

	for (const [endpoint, message] of failures) {
		if (endpoint === "usage") continue;
		lines.push("");
		lines.push(muted(`${endpoint} unavailable (${message})`));
	}
	return lines;
}

function accountLines(data: Dashboard, style: Style): string[] {
	return [...accountBody(data, style), style.fg("muted", `as of ${stamp(data.fetchedAt)}`)];
}

/** Stacked terminal sheet body mirroring `/usage`: label lines over a shared bar/percent/amount/reset grid. */
function accountSheetBody(data: Dashboard, style: Style, inner: number): string[] | undefined {
	const blocks: string[][] = [];
	const { credits, subscription, usage } = data;
	const failures = new Map(data.errors.map(error => [error.endpoint, error.message]));
	const muted = (text: string): string => style.fg("muted", text);
	const value = (text: string): string => style.fg("text", text);
	const sep = muted(SEP);

	const subtitle = [
		planLabel(subscription?.planId ?? credits?.planId),
		subscription?.status,
		data.whoami?.email,
	]
		.filter(part => part !== undefined)
		.join(SEP);
	if (subtitle) blocks.push([muted(subtitle)]);

	const windows = accountWindows(data);
	if (windows.length > 0) {
		const amounts = windows.map(window => `${window.used.toFixed(2)}/${window.cap.toFixed(2)} cr`);
		const amountWidth = Math.max(...amounts.map(amount => visibleWidth(amount)));
		const resetWidth = Math.max(...windows.map(window => visibleWidth(window.reset)));
		const exceededWidth = windows.some(window => window.exceeded) ? visibleWidth(`${SEP}EXCEEDED`) : 0;
		const fixed = 2 + PCT_WIDTH + 2 + amountWidth + 2 + resetWidth + exceededWidth;
		const barWidth = Math.min(SHEET_BAR_MAX, inner - fixed);
		if (barWidth < SHEET_BAR_MIN) return undefined;

		const windowLines: string[] = [];
		for (const [index, window] of windows.entries()) {
			const ratio = window.used / window.cap;
			const tone: "success" | "warning" | "error" = ratio >= 0.9 ? "error" : ratio >= 0.75 ? "warning" : "success";
			const percent = `${Math.round(ratio * 100)}%`;
			const amount = amounts[index] ?? "";
			const paddedPercent = `${" ".repeat(Math.max(0, PCT_WIDTH - visibleWidth(percent)))}${percent}`;
			const paddedAmount = `${" ".repeat(Math.max(0, amountWidth - visibleWidth(amount)))}${value(amount)}`;
			const paddedReset = `${" ".repeat(Math.max(0, resetWidth - visibleWidth(window.reset)))}${muted(window.reset)}`;
			const warning = window.exceeded ? `${sep}${style.fg("error", "EXCEEDED")}` : "";
			windowLines.push(muted(window.label));
			windowLines.push(
				`${bar(ratio, barWidth, style, tone)}  ${style.fg(tone, paddedPercent)}  ${paddedAmount}  ${paddedReset}${warning}`,
			);
		}
		blocks.push(windowLines);
	}

	const remaining = (credits?.monthly ?? 0) + (credits?.purchased ?? 0) + (credits?.free ?? 0);
	if (credits !== undefined) {
		blocks.push([
			muted("Credit balance"),
			value(`${remaining.toFixed(2)} cr left`),
			muted(
				`monthly ${(credits.monthly ?? 0).toFixed(2)} · purchased ${(credits.purchased ?? 0).toFixed(2)} · free ${(credits.free ?? 0).toFixed(2)}`,
			),
		]);
	}

	if (subscription?.periodStart !== undefined && subscription.periodEnd !== undefined) {
		const left = Math.max(0, Math.ceil((subscription.periodEnd - Date.now()) / 86_400_000));
		const tail = subscription.cancelAtPeriodEnd ? `${SEP}cancels at period end` : "";
		blocks.push([
			muted("Billing period"),
			`${value(`${SHORT_DATE.format(subscription.periodStart)} → ${SHORT_DATE.format(subscription.periodEnd)}`)}${sep}${muted(`${left}d left${tail}`)}`,
		]);
	}

	const summaryLines: string[] = [];
	const summaryError = failures.get("usage");
	if (summaryError !== undefined) {
		summaryLines.push(muted(`usage unavailable (${summaryError})`));
	} else if (usage !== undefined) {
		const rows: [string, string][] = [];
		const total = usage.totalCount;
		if (total !== undefined) {
			const parts: string[] = [];
			if (usage.completedCount !== undefined) parts.push(`${NUMBER.format(usage.completedCount)} ok`);
			if (usage.failedCount !== undefined) parts.push(`${NUMBER.format(usage.failedCount)} failed`);
			if (usage.successRate !== undefined) {
				const percent = usage.successRate > 1 ? usage.successRate : usage.successRate * 100;
				parts.push(`${percent.toFixed(1)}% success`);
			}
			rows.push([
				"Requests",
				`${value(NUMBER.format(total))}${parts.length > 0 ? `${sep}${muted(parts.join(SEP))}` : ""}`,
			]);
		}
		if (usage.tokensIn !== undefined || usage.tokensOut !== undefined) {
			rows.push(["Tokens", value(`${tokens(usage.tokensIn)} in${SEP}${tokens(usage.tokensOut)} out`)]);
		}
		if (usage.credits !== undefined) {
			const average =
				usage.averageCost === undefined
					? undefined
					: `avg ${usage.averageCost < 0.01 ? usage.averageCost.toFixed(4) : usage.averageCost.toFixed(2)} cr/request`;
			rows.push([
				"Spend",
				`${value(`${usage.credits.toFixed(2)} cr`)}${average === undefined ? "" : `${sep}${muted(average)}`}`,
			]);
		}
		if (usage.periodBasis !== undefined) rows.push(["Basis", value(usage.periodBasis)]);
		for (const [label, text] of rows) summaryLines.push(`${muted(label.padEnd(8))}  ${text}`);
	}
	if (summaryLines.length > 0) blocks.push(summaryLines);

	for (const [endpoint, message] of failures) {
		if (endpoint === "usage") continue;
		blocks.push([muted(`${endpoint} unavailable (${message})`)]);
	}

	return blocks.flatMap((block, index) => (index === 0 ? block : ["", ...block]));
}

/** Boxed sheet matching the `/btw` view, inset one cell like transcript nodes (rows canvases are flush-left). */
function accountBoxRows(data: Dashboard, theme: ExtensionTheme, width: number): string[] {
	const inset = width > 4 ? 1 : 0;
	const boxWidth = Math.max(1, width - inset);
	if (boxWidth < 10) {
		return accountLines(data, theme).flatMap(line => wrap(line, boxWidth)).map(line => (inset ? ` ${line}` : line));
	}
	const glyphs = theme.symbols.box;
	const edge = (text: string): string => theme.fg("border", text);
	const inner = Math.max(1, boxWidth - 4);
	const styled: Style = { fg: (color, text) => theme.fg(color, text) };
	const sheet = accountSheetBody(data, styled, inner);
	const body = (sheet ?? accountBody(data, styled)).flatMap(line => wrap(line, inner));
	const content = ["", ...body, ""];
	const footer = theme.fg("muted", `as of ${stamp(data.fetchedAt)}${SEP}/cmd usage to refresh`);
	content.push(...wrap(footer, inner));
	const title = truncate(` Command Code usage `, inner, theme.symbols.ellipsis);
	const fill = Math.max(0, boxWidth - 3 - visibleWidth(title));
	const pad = " ".repeat(inset);
	const rows = [
		`${pad}${edge(`${glyphs.topLeft}${glyphs.horizontal}`)}${theme.style("strong", theme.fg("accent", title))}${edge(`${glyphs.horizontal.repeat(fill)}${glyphs.topRight}`)}`,
	];
	for (const row of content) rows.push(`${pad}${edge(glyphs.vertical)} ${padTo(truncate(row, inner, ""), inner)} ${edge(glyphs.vertical)}`);
	rows.push(`${pad}${edge(`${glyphs.bottomLeft}${glyphs.horizontal.repeat(Math.max(0, boxWidth - 2))}${glyphs.bottomRight}`)}`);
	return rows;
}

async function showAccountView(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const data = await loadDashboard(ctx);
	if (data === undefined) return;

	const content = accountLines(data, PLAIN_STYLE).join("\n");
	if (!ctx.hasUI) {
		ctx.ui.notify([USAGE_MESSAGE_TYPE, content].join("\n"), "info");
		return;
	}
	pi.sendMessage({
		customType: USAGE_MESSAGE_TYPE,
		content,
		details: data,
		display: true,
		excludeFromContext: true,
	});
}


// ─── Command ────────────────────────────────────────────────────────────────

const USAGE = [
	"Usage: /cmd <subcommand>",
	"  usage       account view: limits, balance and spend for the current billing period",
	"  zdr on      enforce zero-data-retention headers for this session",
	"  zdr off     send untagged requests (default)",
	"  zdr status  show the current state",
].join("\n");

const ZDR_USAGE = [
	"Usage: /cmd zdr [on|off|status]",
	"  on      enforce zero-data-retention headers for this session",
	"  off     send untagged requests (default)",
	"  status  show the current state",
].join("\n");

/**
 * omp's argument completion is prefix-of-the-whole-args: the provider gets
 * `commandText` after `"/cmd "` verbatim (`""`, `"zdr"`, `"zdr o"`), and on
 * acceptance the editor replaces *that whole string* with the item's `value`
 * (see `autocomplete.ts` `applyCompletion` → `beforePrefix + item.value`).
 *
 * So the completion model is: match the current arguments as a filter, but
 * hand back the **complete text to type** — `usage`, `zdr on`, `zdr off`,
 * `zdr status` — never a word-level suffix like `on`. `label` is display-only.
 */
function argumentCompletions(prefix: string) {
	const query = prefix.trim().toLowerCase();
	const options = [
		{ value: "usage", description: "account view: limits, balance, spend" },
		{ value: "zdr on", description: "enforce ZDR on Command Code requests" },
		{ value: "zdr off", description: "send Command Code requests untagged" },
		{ value: "zdr status", description: "show this session's ZDR state" },
	];
	const matches = options
		.filter(option => option.value.startsWith(query))
		.map(option => ({ value: option.value, label: option.value, description: option.description }));
	return matches.length > 0 ? matches : null;
}

function handleZdr(argument: string, ctx: ExtensionContext): void {
	const state = activate(ctx);
	switch (argument) {
		case "":
		case "status":
			ctx.ui.notify(statusLine(state), "info");
			return;
		case "on":
			state.enabled = true;
			ctx.ui.notify(statusLine(state), "warning");
			return;
		case "off":
			state.enabled = false;
			ctx.ui.notify(statusLine(state), "info");
			return;
		default:
			ctx.ui.notify(ZDR_USAGE, "warning");
	}
}

export default function commandcode(pi: ExtensionAPI): void {
	installFetchWrapper();
	pi.registerMessageRenderer<Dashboard>(USAGE_MESSAGE_TYPE, (message, _options, theme) => {
		const data = message.details;
		if (data === undefined) return undefined;
		return {
			render: width => accountBoxRows(data, theme, width),
		};
	});

	pi.on("session_start", (_event, ctx) => {
		activate(ctx);
	});
	pi.on("session_switch", (_event, ctx) => {
		activate(ctx);
	});
	pi.on("session_branch", (_event, ctx) => {
		activate(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		activate(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		sessionByAgent.delete(ctx.agent.id);
		parentByAgent.delete(ctx.agent.id);
		if (ctx.agent.kind === "main") {
			bySession.delete(ctx.sessionManager.getSessionId());
			activeSessionId = undefined;
		}
	});

	pi.registerCommand("cmd", {
		description: "Command Code: session ZDR state and account usage",
		getArgumentCompletions: argumentCompletions,
		handler: async (args, ctx) => {
			const [sub = "", ...rest] = args
				.trim()
				.toLowerCase()
				.split(/\s+/)
				.filter(Boolean);
			switch (sub) {
				case "zdr":
					handleZdr(rest.join(" "), ctx);
					return;
				case "usage":
				case "quota":
					await showAccountView(pi, ctx);
					return;
				default:
					ctx.ui.notify(USAGE, "info");
			}
		},
	});
}
