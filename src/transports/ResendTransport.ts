import {
	E_INVALID_CONFIG,
	E_MAIL_INVALID_MESSAGE,
	E_MAIL_TRANSPORT_ERROR,
} from "../errors.js";
import { formatRecipient, type Recipient } from "../format.js";
import { stringField } from "../guards.js";
import { withHelp } from "../help.js";
import {
	type MailMessage,
	type MailSendOutcome,
	type MailTransport,
	registerTransport,
} from "../Mail.js";
import {
	assertApiCarries,
	assertNoEnvelope,
	attachmentBytes,
	attachmentsFor,
	headersForApi,
	headerValue,
} from "../MessageBuilder.js";
import { fetchWithTimeout, wrapFetchNetworkError } from "./fetchError.js";

const stripCrlf = (v: string): string => v.replace(/[\r\n]/g, "");
const display = (r: Recipient): string => stripCrlf(formatRecipient(r));
const normalizeConfig = (v: string): string => stripCrlf(v).trim();
const MAX_PROVIDER_MESSAGE = 16 * 1024;
const capMessage = (s: string): string =>
	s.length <= MAX_PROVIDER_MESSAGE
		? s
		: `${s.slice(0, MAX_PROVIDER_MESSAGE)}...[truncated]`;
/** Redact Basic/Bearer tokens if the upstream echoes our own request headers. */
const redactSecrets = (s: string): string =>
	s
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [REDACTED]")
		.replace(/Basic\s+[A-Za-z0-9+/=]+/g, "Basic [REDACTED]");

interface ResendBody {
	from: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	reply_to?: string[];
	subject: string;
	html?: string;
	text?: string;
	attachments?: Array<{
		filename: string;
		content: string;
		content_type?: string;
		content_id?: string;
	}>;
	headers?: Record<string, string>;
}

export class ResendTransport implements MailTransport {
	#apiKey: string;

	constructor(config: Record<string, unknown>) {
		const apiKey =
			typeof config.apiKey === "string" ? normalizeConfig(config.apiKey) : "";
		if (!apiKey) {
			throw withHelp(
				new E_INVALID_CONFIG(
					'Invalid config for "resend" transport. The "apiKey" property is missing',
				),
				"Set { apiKey } in your mail config.",
			);
		}
		this.#apiKey = apiKey;
	}

	async send(message: MailMessage): Promise<MailSendOutcome> {
		assertNoEnvelope(message, "resend");
		assertApiCarries(message, "resend", {
			contentId: true,
			disposition: false,
		});
		if (
			message.to.length === 0 &&
			message.cc.length === 0 &&
			message.bcc.length === 0
		) {
			throw withHelp(
				new E_MAIL_INVALID_MESSAGE(["Mail message has no recipients"]),
				"Set at least one `to`, `cc`, or `bcc` before sending.",
			);
		}
		const body: ResendBody = {
			from: display(message.from),
			to: message.to.map(display),
			subject: stripCrlf(message.subject),
		};
		if (message.cc.length) body.cc = message.cc.map(display);
		if (message.bcc.length) body.bcc = message.bcc.map(display);
		if (message.replyTo?.length) body.reply_to = message.replyTo.map(display);
		if (message.html) body.html = message.html;
		if (message.text) body.text = message.text;
		if (attachmentsFor(message).length > 0) {
			body.attachments = attachmentsFor(message).map((att) => ({
				filename: stripCrlf(att.filename),
				content: attachmentBytes(att).toString("base64"),
				content_type: att.contentType ? stripCrlf(att.contentType) : undefined,
				// An embed()'s cid, so `<img src="cid:…">` resolves inline.
				content_id: att.cid ? stripCrlf(att.cid) : undefined,
			}));
		}
		const customHeaders = Object.entries(headersForApi(message));
		if (customHeaders.length > 0) {
			body.headers = {};
			for (const [k, raw] of customHeaders) {
				const v = headerValue(raw);
				body.headers[stripCrlf(k)] = Array.isArray(v)
					? v.map(stripCrlf).join(", ")
					: stripCrlf(v);
			}
		}

		// fetch() rejections (DNS / TCP / TLS / socket reset) bypass the
		// !res.ok branch entirely. Wrap them so retry classification can
		// pick up the underlying errno (top-level `.code` for legacy
		// shims, `.cause.code` for Node's built-in undici).
		let res: Response;
		try {
			res = await fetchWithTimeout("Resend", "https://api.resend.com/emails", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.#apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});
		} catch (err) {
			throw wrapFetchNetworkError("resend", err);
		}
		if (!res.ok) {
			const providerMessage = redactSecrets(capMessage(await res.text()));
			const retryAfter = res.headers.get("retry-after") ?? undefined;
			const ctx: Record<string, string> = {
				provider: "resend",
				upstreamStatus: String(res.status),
				providerMessage,
			};
			if (retryAfter) ctx.retryAfter = retryAfter;
			throw new E_MAIL_TRANSPORT_ERROR(`Resend returned ${res.status}`, {
				context: ctx,
				help: "Inspect `context.upstreamStatus` to decide retry eligibility. `context.retryAfter` (when set) carries the provider's Retry-After hint: seconds or an HTTP date.",
			});
		}
		// Success: Resend returns `{ id: "<uuid>" }` per API docs.
		try {
			const id = stringField(await res.json(), "id");
			if (id !== undefined && id.length > 0) return { providerId: id };
		} catch {
			// Empty body or non-JSON — fall back to generated id.
		}
		return;
	}
}

registerTransport("resend", (config) => new ResendTransport(config));
