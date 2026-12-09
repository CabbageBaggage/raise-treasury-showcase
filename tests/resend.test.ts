import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import { freezeTreasuryEmail, TREASURY_EMAIL_TEMPLATE_VERSION } from "../src/ops/email-templates.ts";
import { resendConfigured, sendResendMail, verifyResendWebhook } from "../src/ops/resend.ts";

const savedEnv = { ...process.env };
afterEach(() => {
  for (const key of [
    "RAISE_PUBLIC_URL",
    "RAISE_RESEND_API_KEY",
    "RAISE_EMAIL_DELIVERY_ENABLED",
    "RAISE_RESEND_WEBHOOK_SECRET",
    "RAISE_RESEND_FROM",
    "RAISE_RESEND_REPLY_TO",
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("versioned Treasury email rendering", () => {
  test("escapes dynamic content and links only to the configured Treasury origin", () => {
    process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org";
    const frozen = freezeTreasuryEmail(
      "Request <review>",
      "Hello <script>alert(1)</script>\nhttps://treasury.example.org/requests/7\nhttps://evil.example/phish",
    );
    assert.equal(frozen.templateVersion, TREASURY_EMAIL_TEMPLATE_VERSION);
    assert.match(frozen.html, /Request &lt;review&gt;/);
    assert.doesNotMatch(frozen.html, /<script>/);
    assert.match(frozen.html, /href="https:\/\/treasury\.example\.org\/requests\/7"/);
    assert.doesNotMatch(frozen.html, /href="https:\/\/evil\.example/);
    assert.match(frozen.html, /cid:raise-logo/);
    assert.ok(Buffer.byteLength(frozen.html, "utf8") < 30_000);
  });
});

describe("Resend transport controls", () => {
  test("delivery needs both the explicit switch and an API key", () => {
    process.env["RAISE_RESEND_API_KEY"] = "test-only";
    delete process.env["RAISE_EMAIL_DELIVERY_ENABLED"];
    assert.equal(resendConfigured(), false);
    process.env["RAISE_EMAIL_DELIVERY_ENABLED"] = "true";
    assert.equal(resendConfigured(), true);
  });

  test("header injection is rejected before configuration or network access", async () => {
    delete process.env["RAISE_EMAIL_DELIVERY_ENABLED"];
    await assert.rejects(
      () => sendResendMail({
        to: "victim@example.com\r\nBcc: attacker@example.com",
        subject: "hello",
        text: "hello",
        html: "<p>hello</p>",
        idempotencyKey: "test-1",
      }),
      /line break/i,
    );
  });

  test("accepts one fresh valid Svix signature and rejects replay-window drift", () => {
    const key = Buffer.from("webhook-test-key", "utf8");
    process.env["RAISE_RESEND_WEBHOOK_SECRET"] = `whsec_${key.toString("base64")}`;
    const body = Buffer.from('{"type":"email.delivered","data":{"email_id":"email_1"}}');
    const now = Date.UTC(2026, 7, 19, 12, 0, 0);
    const timestamp = String(now / 1_000);
    const id = "evt_test_1";
    const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body.toString("utf8")}`).digest("base64");
    const headers = { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` };
    assert.equal(verifyResendWebhook(body, headers, now), true);
    assert.equal(verifyResendWebhook(body, headers, now + 6 * 60_000), false);
    assert.equal(verifyResendWebhook(Buffer.from("tampered"), headers, now), false);
  });
});

describe("configurable sender identity", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** Capture the JSON body Resend would receive, without touching the network. */
  async function captureSend(): Promise<{ from: string; reply_to: string }> {
    let body = "";
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      body = init.body;
      return { ok: true, json: async () => ({ id: "email_test_1" }) };
    }) as unknown as typeof fetch;
    process.env["RAISE_RESEND_API_KEY"] = "test-only";
    process.env["RAISE_EMAIL_DELIVERY_ENABLED"] = "true";
    await sendResendMail({
      to: "leader@example.com",
      subject: "hello",
      text: "hello",
      html: "<p>hello</p>",
      idempotencyKey: "test-sender-1",
    });
    return JSON.parse(body) as { from: string; reply_to: string };
  }

  test("defaults to the Treasurer address for both sender and reply target", async () => {
    delete process.env["RAISE_RESEND_FROM"];
    delete process.env["RAISE_RESEND_REPLY_TO"];
    const sent = await captureSend();
    assert.equal(sent.from, "Raise Treasury <treasurer@joinraise.org>");
    assert.equal(sent.reply_to, "treasurer@joinraise.org");
  });

  test("can be repointed from configuration without a code change", async () => {
    process.env["RAISE_RESEND_FROM"] = "Raise Treasury <treasury@notify.joinraise.org>";
    process.env["RAISE_RESEND_REPLY_TO"] = "someone.else@example.org";
    const sent = await captureSend();
    assert.equal(sent.from, "Raise Treasury <treasury@notify.joinraise.org>");
    assert.equal(sent.reply_to, "someone.else@example.org");
  });

  test("rejects a configured sender carrying a header injection", async () => {
    process.env["RAISE_RESEND_API_KEY"] = "test-only";
    process.env["RAISE_EMAIL_DELIVERY_ENABLED"] = "true";
    process.env["RAISE_RESEND_FROM"] = "Raise <a@b.example>\r\nBcc: attacker@example.com";
    await assert.rejects(
      () => sendResendMail({
        to: "leader@example.com",
        subject: "hello",
        text: "hello",
        html: "<p>hello</p>",
        idempotencyKey: "test-sender-2",
      }),
      /line break/i,
    );
  });
});
