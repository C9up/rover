import { E_MAIL_RETRY_CONFIG, E_MAIL_TRANSPORT_ERROR } from "./errors.js";
import { field, stringField } from "./guards.js";
import { withHelp } from "./help.js";

export interface RetryConfig {
	maxAttempts: number;
	baseDelayMs: number;
	factor: number;
	maxDelayMs?: number;
}

export const DEFAULT_RETRY_CONFIG: Required<RetryConfig> = {
	maxAttempts: 3,
	baseDelayMs: 500,
	factor: 2,
	maxDelayMs: 10_000,
};

const RETRYABLE_ERRNO = new Set([
	"ETIMEDOUT",
	"ECONNRESET",
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
]);

/**
 * A failure is retryable when:
 *   - it's a `E_MAIL_TRANSPORT_ERROR` with `upstreamStatus` 429 or ≥ 500
 *   - or it's a `E_MAIL_TRANSPORT_ERROR` whose `context.networkCode` is a known
 *     retryable Node errno (SDK wrappers surface the original errno this way
 *     when the HTTP layer never produced a status)
 *   - or it's a raw Error with a matching Node networking errno on `.code`
 * 4xx (non-429) is treated as permanent: retrying won't help.
 * SMTP replies are classified the other way round, see {@link isRetryableSmtp}.
 */
export function isRetryableError(err: unknown): boolean {
	if (err instanceof E_MAIL_TRANSPORT_ERROR) {
		const statusStr = err.context.upstreamStatus;
		const status = Number(statusStr);
		if (err.context.provider === "smtp") return isRetryableSmtp(err, status);
		if (Number.isFinite(status)) {
			if (status === 429) return true;
			if (status >= 500 && status < 600) return true;
		}
		const networkCode = err.context.networkCode;
		if (networkCode && RETRYABLE_ERRNO.has(networkCode)) return true;
		return false;
	}
	if (err instanceof Error) {
		const code = stringField(err, "code");
		if (code !== undefined && RETRYABLE_ERRNO.has(code)) return true;
		// Node 18+ `fetch` (undici) wraps the underlying socket error in
		// `cause` and surfaces `TypeError: fetch failed` at the top level —
		// the original errno is on `err.cause.code`, not `err.code`. Without
		// this branch transient ECONNRESET/ENOTFOUND/etc. from raw fetch
		// look indistinguishable from a permanent failure and never retry.
		const causeCode = stringField(field(err, "cause"), "code");
		if (causeCode !== undefined && RETRYABLE_ERRNO.has(causeCode)) return true;
	}
	return false;
}

/**
 * SMTP reply classes are not HTTP's (RFC 5321 §4.2.1): 4yz is transient and
 * worth repeating (greylisting, rate limits), 5yz is permanent and MUST NOT be
 * repeated, so a hard bounce is not hammered. A rejected login is never
 * retried whatever its code: repeating it only helps lock the account.
 */
function isRetryableSmtp(err: E_MAIL_TRANSPORT_ERROR, status: number): boolean {
	const code = err.context.networkCode;
	if (code === "EAUTH") return false;
	if (Number.isFinite(status) && status >= 400 && status < 500) return true;
	if (Number.isFinite(status) && status >= 500) return false;
	return code !== undefined && RETRYABLE_ERRNO.has(code);
}

export function computeBackoffMs(
	attempt: number,
	config: Required<RetryConfig>,
	err?: unknown,
): number {
	// Honour the provider's Retry-After hint when present (Mailgun/SendGrid/
	// SES/Resend transports capture it into `context.retryAfter`). RFC 9110
	// section 10.2.3 allows a number of seconds or an HTTP date; we cap at
	// `maxDelayMs` so a malicious or mistaken provider can't force a
	// very-long wait.
	if (err instanceof E_MAIL_TRANSPORT_ERROR) {
		const hint = err.context.retryAfter;
		if (hint) {
			const delayMs = retryAfterMs(hint, Date.now());
			if (delayMs !== undefined) {
				return Math.min(config.maxDelayMs, Math.max(50, delayMs));
			}
		}
	}
	const raw = config.baseDelayMs * config.factor ** (attempt - 1);
	return Math.min(config.maxDelayMs, Math.max(50, raw));
}

/**
 * The wait a Retry-After value asks for, in milliseconds from `now`, or
 * `undefined` when it is neither a number of seconds nor an HTTP date. A date
 * already past asks for no wait.
 */
function retryAfterMs(hint: string, now: number): number | undefined {
	const seconds = Number(hint);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const at = httpDate(hint.trim(), now);
	return at === undefined ? undefined : Math.max(0, at - now);
}

const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
const DAY_NAMES = "Mon|Tue|Wed|Thu|Fri|Sat|Sun";
const LONG_DAY_NAMES =
	"Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday";
const TIME = "(\\d{2}):(\\d{2}):(\\d{2})";
/** `Sun, 06 Nov 1994 08:49:37 GMT`, the form a sender must use. */
const IMF_FIXDATE = new RegExp(
	`^(?:${DAY_NAMES}), (\\d{2}) (${MONTHS}) (\\d{4}) ${TIME} GMT$`,
);
/** `Sunday, 06-Nov-94 08:49:37 GMT`, obsolete, still to be read. */
const RFC850_DATE = new RegExp(
	`^(?:${LONG_DAY_NAMES}), (\\d{2})-(${MONTHS})-(\\d{2}) ${TIME} GMT$`,
);
/** `Sun Nov  6 08:49:37 1994`, C's asctime, obsolete, still to be read. */
const ASCTIME_DATE = new RegExp(
	`^(?:${DAY_NAMES}) (${MONTHS}) ( \\d|\\d{2}) ${TIME} (\\d{4})$`,
);

/**
 * The epoch milliseconds of an HTTP date (RFC 9110 section 5.6.7), in any of
 * its three forms, or `undefined`. Not `Date.parse`: it reads far more than
 * these forms, and reads asctime's zoneless time as local time.
 */
function httpDate(value: string, now: number): number | undefined {
	let day: string | undefined;
	let month: string | undefined;
	let year: number;
	let time: (string | undefined)[];
	const imf = IMF_FIXDATE.exec(value);
	const rfc850 = RFC850_DATE.exec(value);
	const asctime = ASCTIME_DATE.exec(value);
	if (imf) {
		day = imf[1];
		month = imf[2];
		year = Number(imf[3]);
		time = imf.slice(4, 7);
	} else if (rfc850) {
		day = rfc850[1];
		month = rfc850[2];
		// A two-digit year more than 50 years ahead is the latest past year
		// ending in those digits.
		const current = new Date(now).getUTCFullYear();
		year = current - (current % 100) + Number(rfc850[3]);
		if (year > current + 50) year -= 100;
		time = rfc850.slice(4, 7);
	} else if (asctime) {
		month = asctime[1];
		day = asctime[2];
		year = Number(asctime[6]);
		time = asctime.slice(3, 6);
	} else {
		return undefined;
	}
	const monthIndex = MONTHS.split("|").indexOf(month ?? "");
	const date = Number(day?.trim());
	const [hours, minutes, secs] = time.map(Number);
	if (
		hours === undefined ||
		minutes === undefined ||
		secs === undefined ||
		hours > 23 ||
		minutes > 59 ||
		secs > 60
	) {
		return undefined;
	}
	const at = new Date(0);
	at.setUTCFullYear(year, monthIndex, date);
	// A day the month does not have rolls over into the next one.
	if (at.getUTCDate() !== date) return undefined;
	at.setUTCHours(hours, minutes, secs);
	return at.getTime();
}

/**
 * Global and per-transport overrides, merged over the defaults.
 *
 * `Partial`, because that is what the function does: it spreads whatever it is
 * given over {@link DEFAULT_RETRY_CONFIG}, so `{ maxAttempts: 1 }` is a
 * complete answer. Declared as the full `RetryConfig`, a config file writing
 * exactly that was a type error for doing the supported thing — and every
 * caller had to spell `baseDelayMs` and `factor` it did not want to change.
 */
export function resolveRetryConfig(
	globalConfig: Partial<RetryConfig> | undefined,
	transportConfig: Partial<RetryConfig> | undefined,
): Required<RetryConfig> {
	// Per field, the most specific value that is set wins; an explicit
	// `undefined` does not clobber a default or global value.
	const pick = <K extends keyof RetryConfig>(key: K) =>
		transportConfig?.[key] ?? globalConfig?.[key] ?? DEFAULT_RETRY_CONFIG[key];
	const merged: Required<RetryConfig> = {
		maxAttempts: pick("maxAttempts"),
		baseDelayMs: pick("baseDelayMs"),
		factor: pick("factor"),
		maxDelayMs: pick("maxDelayMs"),
	};
	if (!Number.isInteger(merged.maxAttempts) || merged.maxAttempts < 1) {
		throw withHelp(
			new E_MAIL_RETRY_CONFIG([
				"maxAttempts",
				"an integer >= 1",
				merged.maxAttempts,
			]),
			"Set retry.maxAttempts to a positive integer.",
		);
	}
	if (
		typeof merged.baseDelayMs !== "number" ||
		!Number.isFinite(merged.baseDelayMs) ||
		merged.baseDelayMs < 0
	) {
		throw withHelp(
			new E_MAIL_RETRY_CONFIG([
				"baseDelayMs",
				"a non-negative finite number",
				merged.baseDelayMs,
			]),
			"Use 0 or a positive number; the 50 ms floor kicks in anyway.",
		);
	}
	if (
		typeof merged.factor !== "number" ||
		!Number.isFinite(merged.factor) ||
		merged.factor <= 0
	) {
		throw withHelp(
			new E_MAIL_RETRY_CONFIG([
				"factor",
				"a positive finite number",
				merged.factor,
			]),
			"Use >= 1 for exponential growth; 1 means constant delay.",
		);
	}
	return merged;
}
