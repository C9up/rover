import {
	E_INVALID_CONFIG,
	E_MAIL_INVALID_MESSAGE,
	E_MAIL_TRANSPORT_ERROR,
} from "../errors.js";
import { contactOf } from "../format.js";
import { field, numberField, stringField } from "../guards.js";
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
import { apiBaseUrl } from "./baseUrl.js";
import { fetchWithTimeout, wrapFetchNetworkError } from "./fetchError.js";

const stripCrlf = (v: string): string => v.replace(/[\r\n]/g, "");
const normalizeConfig = (v: string): string => stripCrlf(v).trim();
const MAX_PROVIDER_MESSAGE = 16 * 1024;
const capMessage = (s: string): string =>
	s.length <= MAX_PROVIDER_MESSAGE
		? s
		: `${s.slice(0, MAX_PROVIDER_MESSAGE)}...[truncated]`;

const redactSecrets = (s: string): string =>
	s
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [REDACTED]")
		.replace(/Basic\s+[A-Za-z0-9+/=]+/g, "Basic [REDACTED]");

export class SendGridTransport implements MailTransport {
	#apiKey: string;
	#baseUrl: string;

	constructor(config: Record<string, unknown>) {
		const apiKey =
			typeof config.apiKey === "string" ? normalizeConfig(config.apiKey) : "";
		if (!apiKey) {
			throw withHelp(
				new E_INVALID_CONFIG(
					'Invalid config for "sendgrid" transport. The "apiKey" property is missing',
				),
				"Set { apiKey } in your mail config.",
			);
		}

		this.#apiKey = apiKey;
		this.#baseUrl = apiBaseUrl(
			"SendGrid",
			typeof config.baseUrl === "string" ? normalizeConfig(config.baseUrl) : "",
			"https://api.sendgrid.com",
		);
	}

	async send(message: MailMessage): Promise<MailSendOutcome> {
		assertNoEnvelope(message, "sendgrid");
		assertApiCarries(message, "sendgrid", {
			contentId: true,
			disposition: true,
		});
		assertHasRecipients(message);

		// v3 wants the bare address in `email` and the display name apart;
		// `"Name" <addr>` in `email` is a 400.
		const address = contactOf;
		const personalization: Record<string, unknown> = {
			// `to` may be empty when a message is bcc-only, which SendGrid allows.
			to: message.to.map(address),
		};
		if (message.cc.length) personalization.cc = message.cc.map(address);
		if (message.bcc.length) personalization.bcc = message.bcc.map(address);

		const body: Record<string, unknown> = {
			// The v3 API groups recipients under `personalizations`; the SDK's
			// flat shape was its own, and this is what actually goes on the wire.
			personalizations: [personalization],
			from: address(message.from),
			subject: stripCrlf(message.subject),
			content: buildSendGridContent(message),
		};
		const replyTo = message.replyTo ?? [];
		if (replyTo.length === 1 && replyTo[0] !== undefined) {
			body.reply_to = address(replyTo[0]);
		} else if (replyTo.length > 1) {
			body.reply_to_list = replyTo.map(address);
		}
		if (Object.keys(headersForApi(message)).length) {
			body.headers = Object.fromEntries(
				Object.entries(headersForApi(message)).map(([k, raw]) => {
					const v = headerValue(raw);
					return [
						stripCrlf(k),
						Array.isArray(v) ? v.map(stripCrlf).join(", ") : stripCrlf(v),
					];
				}),
			);
		}
		const attachments = attachmentsFor(message);
		if (attachments.length > 0) {
			body.attachments = attachments.map((att) => {
				const entry: Record<string, string> = {
					filename: stripCrlf(att.filename),
					content: attachmentBytes(att).toString("base64"),
					// An embed()'s cid is inline, so `<img src="cid:…">` resolves.
					disposition:
						att.contentDisposition ?? (att.cid ? "inline" : "attachment"),
				};
				if (att.contentType) entry.type = stripCrlf(att.contentType);
				if (att.cid) entry.content_id = stripCrlf(att.cid);
				return entry;
			});
		}

		let res: Response;
		try {
			res = await fetchWithTimeout(
				"SendGrid",
				`${this.#baseUrl}/v3/mail/send`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${this.#apiKey}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(body),
				},
			);
		} catch (err) {
			throw wrapFetchNetworkError("sendgrid", err);
		}

		if (!res.ok) {
			// Shaped as the mapper already reads it, so the mapping stays one
			// piece of logic rather than two that can drift.
			throw wrapSendGridError({
				response: {
					statusCode: res.status,
					body: await res.text(),
					headers: Object.fromEntries(res.headers.entries()),
				},
			});
		}
		// A 202 carries no body; the id is in the header.
		const id = res.headers.get("x-message-id");
		return id !== null && id.length > 0 ? { providerId: id } : undefined;
	}
}

type SendGridContent = { type: string; value: string };

function assertHasRecipients(message: MailMessage): void {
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
}

/**
 * Build the SendGrid v3 `content[]`: text/plain when text is set, text/html when
 * html is set, always at least one entry (SendGrid rejects empty content). The
 * At least one entry always: SendGrid refuses a message with empty content.
 */
function buildSendGridContent(
	message: MailMessage,
): [SendGridContent, ...SendGridContent[]] {
	const first: SendGridContent = message.text
		? { type: "text/plain", value: message.text }
		: message.html
			? { type: "text/html", value: message.html }
			: { type: "text/plain", value: "" };
	const rest: SendGridContent[] = [];
	if (message.text && message.html) {
		rest.push({ type: "text/html", value: message.html });
	}
	return [first, ...rest];
}

function wrapSendGridError(err: unknown): E_MAIL_TRANSPORT_ERROR {
	if (err instanceof E_MAIL_TRANSPORT_ERROR) return err;
	// Built from the HTTP response here, but the older SDK shape
	// (`{ code, message, response: { body, headers, statusCode } }`) is still
	// accepted so an injected fake or a wrapped error maps the same way.
	const response = field(err, "response");
	const statusFromResponse = numberField(response, "statusCode");
	const statusFromCode = Number(field(err, "code"));
	const status =
		statusFromResponse !== undefined && Number.isFinite(statusFromResponse)
			? statusFromResponse
			: Number.isFinite(statusFromCode)
				? statusFromCode
				: 0;
	const body = field(response, "body");
	const providerMessage = redactSecrets(
		capMessage(
			typeof body === "string"
				? body
				: body !== undefined
					? JSON.stringify(body)
					: (stringField(err, "message") ?? "unknown"),
		),
	);
	const ctx: Record<string, string> = {
		provider: "sendgrid",
		upstreamStatus: String(status),
		providerMessage,
	};
	const code = stringField(err, "code");
	if (code !== undefined) ctx.networkCode = code;
	const retryAfter = stringField(field(response, "headers"), "retry-after");
	if (retryAfter) ctx.retryAfter = retryAfter;
	return new E_MAIL_TRANSPORT_ERROR(
		`SendGrid returned ${status || "unknown"}`,
		{
			context: ctx,
			help: "Inspect `context.upstreamStatus` (HTTP) or `context.networkCode` (ECONNRESET/etc.) to decide retry eligibility. `context.retryAfter` (when set) carries the provider's Retry-After hint: seconds or an HTTP date.",
		},
	);
}

registerTransport("sendgrid", (config) => new SendGridTransport(config));
