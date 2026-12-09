/**
 * Versioned Treasury port of CabbageBaggage/Raise at
 * 25a9023e8576869889c921f43e668a71f88f9db3 (pieces/build.js and
 * 03_reimbursement.html). It intentionally shares no runtime, auth or data.
 */
export const TREASURY_EMAIL_TEMPLATE_VERSION = "treasury-raise-v1-2026-08-19";

export type FrozenEmail = {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly templateVersion: string;
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function configuredOrigin(): string | undefined {
  const raw = process.env["RAISE_PUBLIC_URL"]?.trim() ?? "";
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function renderLine(line: string): string {
  const escaped = escapeHtml(line);
  const origin = configuredOrigin();
  if (origin === undefined) return escaped;
  return escaped.replaceAll(/https:\/\/[^\s<]+/g, (candidate) => {
    try {
      const decoded = candidate.replaceAll("&amp;", "&");
      const url = new URL(decoded);
      return url.origin === origin
        ? `<a href="${escapeHtml(url.href)}" style="color:#5D215E;font-weight:700">${candidate}</a>`
        : candidate;
    } catch {
      return candidate;
    }
  });
}

/** Freeze a complete text/HTML pair when the outbox row is created. */
export function freezeTreasuryEmail(subject: string, text: string): FrozenEmail {
  const lines = text.split(/\r?\n/);
  const preview = escapeHtml(lines.find((line) => line.trim() !== "")?.slice(0, 140) ?? subject);
  const content = lines
    .map((line) => line.trim() === "" ? `<div style="height:12px;line-height:12px">&nbsp;</div>` : `<p style="margin:0 0 10px;line-height:1.55">${renderLine(line)}</p>`)
    .join("");
  const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;background:#f6fafb;color:#29252d;font-family:'Nunito Sans',Helvetica,Arial,sans-serif"><div style="display:none;max-height:0;overflow:hidden;opacity:0">${preview}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6fafb"><tr><td align="center" style="padding:20px 10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:580px;background:#fff;border:1px solid #d9e8ea;border-radius:12px;overflow:hidden"><tr><td style="background:#63C8D4;padding:22px 28px;color:#5D215E"><img src="cid:raise-logo" width="88" alt="Raise" style="display:block;width:88px;height:auto"><strong style="display:block;margin-top:8px;font-size:16px">Raise Treasury</strong></td></tr><tr><td aria-hidden="true"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td height="6" bgcolor="#5D215E"></td><td height="6" bgcolor="#AD2E53"></td><td height="6" bgcolor="#E88452"></td><td height="6" bgcolor="#F2CA1A"></td></tr></table></td></tr><tr><td style="padding:28px"><h1 style="margin:0 0 20px;color:#5D215E;font-size:24px;line-height:1.25">${escapeHtml(subject)}</h1>${content}</td></tr><tr><td style="background:#63C8D4;padding:18px 28px;color:#5D215E;font-size:13px;line-height:1.45"><strong>Raise: A Celebration of Giving</strong><br>Registered charity number 1202899</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html, templateVersion: TREASURY_EMAIL_TEMPLATE_VERSION };
}
