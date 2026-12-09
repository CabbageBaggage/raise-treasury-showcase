import { mkdir, writeFile } from "node:fs/promises";
import { freezeTreasuryEmail, type FrozenEmail } from "../src/ops/email-templates.ts";
import {
  approvalOutcome,
  nationalApprovalRequest,
  paymentMade,
  slaBreachDigest,
  submissionConfirmation,
} from "../src/domain/notifications.ts";
import type { PaymentRequest, SlaBreach } from "../src/domain/requests.ts";
import { RAISE_LOGO_DATA_URI } from "../src/web/brand-logo.ts";

process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org";

const outputDirectory = new URL("../out/email-gallery/", import.meta.url);
const exampleRequest: PaymentRequest = {
  id: 126,
  ref: "REQ-2026-0126",
  chapterId: "durham",
  submittedAt: "2026-08-31T10:30:00.000Z",
  requesterName: "Alex Morgan",
  requesterEmail: "alex@example.org",
  payeeId: 1,
  paymentDestinationVersionId: 1,
  paymentDestinationRequired: true,
  amountPence: 25_000,
  purpose: "Accessible venue hire for the autumn fundraiser",
  receiptUrl: "",
  receiptSha256: "",
  receiptId: 1,
  receiptJudgement: "looks_valid",
  receiptJudgementReasons: "",
  receiptWarningAcknowledgedAt: undefined,
  receiptWarningExplanation: "",
  receiptOverrideBy: "",
  receiptOverrideAt: undefined,
  receiptOverrideReason: "",
  budgetLineId: 1,
  status: "under_review",
  approvedBy: "",
  approvedAt: undefined,
  directorApprovedBy: "",
  directorApprovedAt: undefined,
  firstApprovalUserId: undefined,
  secondApprovalUserId: undefined,
  rejectedReason: "The invoice needs to show the charity as the customer before payment can be approved.",
  paidOn: "2026-09-04",
  paidReference: "REQ-0126",
  bankTransactionId: undefined,
  notes: "",
};

type GalleryEntry = {
  readonly kind: string;
  readonly audience: string;
  readonly email: FrozenEmail;
};

function compose(message: { readonly subject: string; readonly body: string }): FrozenEmail {
  return freezeTreasuryEmail(message.subject, message.body);
}

const breach: SlaBreach = { ...exampleRequest, status: "approved", approvedAt: "2026-08-20T09:00:00.000Z", daysApproved: 11 };
const entries: readonly GalleryEntry[] = [
  { kind: "Request received", audience: "Requester", email: compose(submissionConfirmation(exampleRequest)) },
  { kind: "Second approval needed", audience: "National President", email: compose(nationalApprovalRequest(exampleRequest, { requestUrl: "https://treasury.example.org/requests/126", thresholdPence: 20_000 })) },
  { kind: "Request approved", audience: "Requester", email: compose(approvalOutcome(exampleRequest, "approved")) },
  { kind: "Request rejected", audience: "Requester", email: compose(approvalOutcome(exampleRequest, "rejected")) },
  { kind: "Payment made", audience: "Requester", email: compose(paymentMade(exampleRequest)) },
  { kind: "Payment SLA alert", audience: "Treasurer", email: compose(slaBreachDigest([breach], 7)) },
  { kind: "Chapter invitation", audience: "Invited chapter leader", email: freezeTreasuryEmail("Your Durham Raise chapter portal", "You have been invited to the Durham chapter portal. Sign in with alex@example.org: https://treasury.example.org/invite/example-token\n\nThis invitation expires in 7 days.") },
  { kind: "Annual access reminder", audience: "Chapter leader", email: freezeTreasuryEmail("Durham chapter access ends in 30 days", "Your Durham chapter portal access will be revoked automatically on 1 August. Ask the national team for a new invitation if you will remain an approved chapter leader.") },
  { kind: "Operations failure", audience: "Treasurer and President", email: freezeTreasuryEmail("Raise Treasury backup automation failed", "Sample alert: backup failed at 2026-08-31T02:00:00.000Z.\n\nThe encrypted off-volume backup could not be verified.\n\nThe app remains fail-closed; inspect Railway logs and the Operations health state.") },
];

function slug(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "");
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

await mkdir(outputDirectory, { recursive: true });
const logoBase64 = RAISE_LOGO_DATA_URI.slice(RAISE_LOGO_DATA_URI.indexOf(",") + 1);
await writeFile(new URL("raise-logo.png", outputDirectory), Buffer.from(logoBase64, "base64"));

const cards: string[] = [];
for (const entry of entries) {
  const filename = `${slug(entry.kind)}.html`;
  const sampleLabel = `<div style="background:#fff4d6;color:#4a3b00;font:14px/1.4 Arial,sans-serif;padding:8px 12px;text-align:center;border-bottom:1px solid #e8d48a">Fictional sample email rendered for preview. Not a real message.</div>`;
  const html = entry.email.html.replaceAll("cid:raise-logo", "raise-logo.png").replace(/<body([^>]*)>/i, (match) => `${match}${sampleLabel}`);
  await writeFile(new URL(filename, outputDirectory), html, "utf8");
  cards.push(`<article><header><span>${escapeHtml(entry.audience)}</span><h2>${escapeHtml(entry.kind)}</h2><p>${escapeHtml(entry.email.subject)}</p></header><iframe title="${escapeHtml(entry.kind)} HTML email" src="${filename}"></iframe><details><summary>Plain text</summary><pre>${escapeHtml(entry.email.text)}</pre></details></article>`);
}

const index = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Raise Treasury email gallery</title><style>
:root{font-family:"Nunito Sans",Arial,sans-serif;color:#29252d;background:#f6fafb}body{margin:0}.hero{padding:2rem max(1rem,calc((100% - 1180px)/2));background:#63c8d4;border-bottom:6px solid #5d215e}.hero h1{margin:.2rem 0;color:#5d215e}.hero p{max-width:760px}.grid{max-width:1180px;margin:0 auto;padding:1.2rem;display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:1rem}article{background:#fff;border:1px solid #d9e8ea;border-radius:14px;overflow:hidden;box-shadow:0 5px 20px rgba(50,72,78,.08)}article>header{padding:1rem 1.1rem;border-top:5px solid #e88452}article h2{margin:.25rem 0;color:#5d215e}article header p{margin:.2rem 0;color:#6f6973}article header span{font-size:.75rem;text-transform:uppercase;letter-spacing:.07em;color:#ad2e53;font-weight:800}iframe{width:100%;height:640px;border:0;border-top:1px solid #d9e8ea;background:#f6fafb}details{padding:.8rem 1rem}summary{color:#5d215e;font-weight:700;cursor:pointer}pre{white-space:pre-wrap;font:14px/1.5 ui-monospace,monospace;background:#f6fafb;padding:.8rem;border-radius:8px}@media(max-width:420px){.grid{grid-template-columns:1fr;padding:.7rem}iframe{height:600px}}
</style></head><body><section class="hero"><strong>Email experience inventory</strong><h1>Raise Treasury email gallery</h1><p>Representative, non-deliverable previews of every automatically queued email currently implemented. No real addresses, secrets, bank details, receipts or provider calls are used.</p></section><main class="grid">${cards.join("")}</main></body></html>`;
await writeFile(new URL("index.html", outputDirectory), index, "utf8");
console.log(`Rendered ${entries.length} email previews to out/email-gallery/index.html`);
