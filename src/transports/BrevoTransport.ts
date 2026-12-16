import {
	E_INVALID_CONFIG,
	E_MAIL_FIELD_UNSUPPORTED,
	E_MAIL_INVALID_MESSAGE,
	E_MAIL_TRANSPORT_ERROR,
} from "../errors.js";
import { contactOf } from "../format.js";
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
import { apiBaseUrl } from "./baseUrl.js";
import { fetchWithTimeout, wrapFetchNetworkError } from "./fetchError.js";

const stripCrlf = (v: string): string => v.replace(/[\r\n]/g, "");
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

interface BrevoContact {
	email: string;
	name?: string;
}

interface BrevoBody {
	sender: BrevoContact;
	to: BrevoContact[];
	cc?: BrevoContact[];
	bcc?: BrevoContact[];
	replyTo?: BrevoContact;
	subject: string;
	htmlContent?: string;
	textContent?: string;
	headers?: Record<string, string>;
	attachment?: Array<{ name: string; content: string }>;
}

/**
 * Brevo (formerly Sendinblue) transactional email transport. Talks to the
 * `v3/smtp/email` REST API over `fetch`, mirroring the `@adonisjs/mail` Brevo
 * transport. Same conventions as the other fetch-based transports (Resend /
 * SES): CRLF stripping at the wire boundary, secret redaction, `retry-after`
 * surfacing.
 */
export class BrevoTransport implements MailTransport {
	#apiKey: string;
	#baseUrl: string;

	constructor(config: Record<string, unknown>) {
		const apiKey =
			typeof config.apiKey === "string"
				? normalizeConfig(config.apiKey)
				: typeof config.key === "string"
					? normalizeConfig(config.key)
					: "";
		if (!apiKey) {
			throw withHelp(
				new E_INVALID_CONFIG(
					'Invalid config for "brevo" transport. The "apiKey" property is missing',
				),
				"Set { apiKey } in your mail config.",
			);
		}
		this.#apiKey = apiKey;
		this.#baseUrl = apiBaseUrl(
			"Brevo",
			typeof config.baseUrl === "string" ? normalizeConfig(config.baseUrl) : "",
			"https://api.brevo.com",
		);
	}

	async send(message: MailMessage): Promise<MailSendOutcome> {
		assertNoEnvelope(message, "brevo");
		// NAMED DEVIATION: Brevo has no inline (cid) parts. Upstream sends an
		// embed() as a regular attachment, leaving a broken `cid:` image in the
		// body; rover refuses the message instead of changing what it shows.
		assertApiCarries(message, "brevo", {
			contentId: false,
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
		const replyTo = message.replyTo ?? [];
		if (replyTo.length > 1) {
			throw new E_MAIL_FIELD_UNSUPPORTED(
				"Brevo accepts a single Reply-To address",
				{ provider: "brevo", field: "replyTo" },
				{
					help: "Call replyTo() once for this mailer, or send through one that takes several.",
				},
			);
		}
		const body: BrevoBody = {
			sender: contactOf(message.from),
			to: (message.to.length > 0 ? message.to : [message.from]).map(contactOf),
			subject: stripCrlf(message.subject),
		};
		if (message.cc.length) body.cc = message.cc.map(contactOf);
		if (message.bcc.length) body.bcc = message.bcc.map(contactOf);
		const [firstReplyTo] = replyTo;
		if (firstReplyTo !== undefined) body.replyTo = contactOf(firstReplyTo);
		if (message.html) body.htmlContent = message.html;
		if (message.text) body.textContent = message.text;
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
		if (attachmentsFor(message).length > 0) {
			body.attachment = attachmentsFor(message).map((att) => ({
				name: stripCrlf(att.filename),
				content: attachmentBytes(att).toString("base64"),
			}));
		}

		let res: Response;
		try {
			res = await fetchWithTimeout("Brevo", `${this.#baseUrl}/v3/smtp/email`, {
				method: "POST",
				headers: {
					"api-key": this.#apiKey,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify(body),
			});
		} catch (err) {
			throw wrapFetchNetworkError("brevo", err);
		}
		if (!res.ok) {
			const providerMessage = redactSecrets(capMessage(await res.text()));
			const retryAfter = res.headers.get("retry-after") ?? undefined;
			const ctx: Record<string, string> = {
				provider: "brevo",
				upstreamStatus: String(res.status),
				providerMessage,
			};
			if (retryAfter) ctx.retryAfter = retryAfter;
			throw new E_MAIL_TRANSPORT_ERROR(`Brevo returned ${res.status}`, {
				context: ctx,
				help: "Inspect `context.upstreamStatus` to decide retry eligibility. `context.retryAfter` (when set) carries the provider's Retry-After hint: seconds or an HTTP date.",
			});
		}
		// Success: Brevo returns `{ messageId: "<id>" }`.
		try {
			const id = stringField(await res.json(), "messageId");
			if (id !== undefined && id.length > 0) return { providerId: id };
		} catch {
			// Empty / non-JSON body — fall back to generated id.
		}
		return undefined;
	}
}

registerTransport("brevo", (config) => new BrevoTransport(config));
