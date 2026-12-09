import type { Route } from "../server.ts";
import { nowIso, transact } from "../../db/index.ts";
import { verifyResendWebhook } from "../../ops/resend.ts";

type ResendEvent = {
  readonly type?: unknown;
  readonly created_at?: unknown;
  readonly data?: { readonly email_id?: unknown };
};

export const resendWebhookRoutes: readonly Route[] = [{
  method: "POST",
  path: "/webhooks/resend",
  access: "public",
  signedWebhook: true,
  async handle(ctx) {
    const raw = await ctx.rawBody();
    if (!verifyResendWebhook(raw, ctx.req.headers)) {
      ctx.text("invalid signature", 401);
      return;
    }
    let event: ResendEvent;
    try { event = JSON.parse(raw.toString("utf8")) as ResendEvent; } catch {
      ctx.text("invalid payload", 400);
      return;
    }
    const eventId = typeof ctx.req.headers["svix-id"] === "string" ? ctx.req.headers["svix-id"] : "";
    const eventType = typeof event.type === "string" ? event.type.slice(0, 100) : "";
    const providerEmailId = typeof event.data?.email_id === "string" ? event.data.email_id : "";
    if (eventId === "" || eventType === "" || providerEmailId === "") {
      ctx.text("invalid payload", 400);
      return;
    }
    const occurredAt = typeof event.created_at === "string" ? event.created_at : nowIso();
    transact(ctx.db, () => {
      const inserted = ctx.db.prepare(
        `INSERT OR IGNORE INTO notification_provider_events
           (provider_event_id,provider_email_id,event_type,occurred_at,received_at,payload_redacted)
         VALUES (?,?,?,?,?,?)`,
      ).run(eventId, providerEmailId, eventType, occurredAt, nowIso(), JSON.stringify({ type: eventType }));
      if (Number(inserted.changes) === 1) {
        ctx.db.prepare("UPDATE notifications SET provider_status=? WHERE provider_id=?")
          .run(eventType.replace(/^email\./, ""), providerEmailId);
      }
    });
    ctx.text("ok", 200);
  },
}];
