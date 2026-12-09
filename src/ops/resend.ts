import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const RESEND_ENDPOINT = "https://api.resend.com/emails";

/**
 * Sender identity, deliberately configurable rather than hardcoded.
 *
 * Resend will only accept a From: whose domain publishes this account's DKIM
 * and SPF records, so the usable sender depends on DNS rather than on the code.
 * Keeping it in configuration means the address can be repointed from the host
 * the moment DNS lands, with no code change and no redeploy.
 *
 * The default is the Treasurer address, so a single address serves as both
 * sender and reply target. Note the deliberately distinct variable names: the
 * retired SMTP era left an inert RAISE_MAIL_FROM behind, and reusing that name
 * would silently resurrect a stale value as the live sender.
 */
const DEFAULT_FROM = "Raise Treasury <treasurer@joinraise.org>";
const DEFAULT_REPLY_TO = "treasurer@joinraise.org";

function from(): string {
  return process.env["RAISE_RESEND_FROM"]?.trim() || DEFAULT_FROM;
}

function replyTo(): string {
  return process.env["RAISE_RESEND_REPLY_TO"]?.trim() || DEFAULT_REPLY_TO;
}

export type ResendMessage = {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly idempotencyKey: string;
};

export type ResendResult = { readonly providerId: string; readonly providerStatus: "submitted" };

function apiKey(): string {
  return process.env["RAISE_RESEND_API_KEY"]?.trim() ?? "";
}

/** Delivery is deliberately off until GO LIVE even when a key is present. */
export function resendConfigured(): boolean {
  return process.env["RAISE_EMAIL_DELIVERY_ENABLED"] === "true" && apiKey() !== "";
}

function assertHeader(field: string, value: string): void {
  if (/[\r\n]/.test(value)) throw new Error(`Refusing to send: ${field} contains a line break.`);
}

export async function sendResendMail(message: ResendMessage): Promise<ResendResult> {
  assertHeader("to", message.to);
  assertHeader("subject", message.subject);
  // from and reply-to are configuration, so they get the same header-injection
  // check as the caller-supplied fields rather than being trusted implicitly.
  assertHeader("from", from());
  assertHeader("reply-to", replyTo());
  if (!resendConfigured()) throw new Error("Resend delivery is disabled or not configured.");
  const logo = readFileSync(new URL("../web/assets/neutral-logo.png", import.meta.url)).toString("base64");
  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey()}`,
      "content-type": "application/json",
      "idempotency-key": message.idempotencyKey,
    },
    body: JSON.stringify({
      from: from(),
      to: [message.to],
      reply_to: replyTo(),
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachments: [{ filename: "raise-logo.png", content: logo, content_id: "raise-logo" }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => ({})) as { id?: unknown; message?: unknown };
  if (!response.ok || typeof payload.id !== "string" || payload.id === "") {
    const detail = typeof payload.message === "string" ? payload.message.slice(0, 500) : `HTTP ${response.status}`;
    throw new Error(`Resend rejected the message: ${detail}`);
  }
  return { providerId: payload.id, providerStatus: "submitted" };
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Verify Resend/Svix signatures over the exact raw request body. */
export function verifyResendWebhook(
  rawBody: Buffer,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  now = Date.now(),
): boolean {
  const secret = process.env["RAISE_RESEND_WEBHOOK_SECRET"]?.trim() ?? "";
  const id = typeof headers["svix-id"] === "string" ? headers["svix-id"] : "";
  const timestamp = typeof headers["svix-timestamp"] === "string" ? headers["svix-timestamp"] : "";
  const signature = typeof headers["svix-signature"] === "string" ? headers["svix-signature"] : "";
  if (!secret.startsWith("whsec_") || id === "" || timestamp === "" || signature === "") return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(now - seconds * 1_000) > 5 * 60_000) return false;
  let key: Buffer;
  try { key = Buffer.from(secret.slice(6), "base64"); } catch { return false; }
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody.toString("utf8")}`).digest("base64");
  return signature.split(" ").some((part) => part.startsWith("v1,") && safeEqual(part.slice(3), expected));
}
