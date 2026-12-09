import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RAISE_LOGO_DATA_URI } from "../brand-logo.ts";
import type { Route } from "../server.ts";

const LOGO = Buffer.from(RAISE_LOGO_DATA_URI.slice(RAISE_LOGO_DATA_URI.indexOf(",") + 1), "base64");
const HERE=dirname(fileURLToPath(import.meta.url));
const RECEIPT_UPLOAD=readFileSync(join(HERE,"../assets/receipt-upload.js"));
const TRAINING=readFileSync(join(HERE,"../assets/training.js"));
const SHARE_LINKS=readFileSync(join(HERE,"../assets/share-links.js"));
const INVITATION_STATUS=readFileSync(join(HERE,"../assets/invitation-status.js"));
const BUDGET_PLAN=readFileSync(join(HERE,"../assets/budget-plan.js"));
const NEUTRAL_LOGO=readFileSync(join(HERE,"../assets/neutral-logo.png"));
const MWA_LOGO=readFileSync(join(HERE,"../assets/mwa-logo.png"));
const HEIC_TO=readFileSync(join(process.cwd(),"node_modules/heic-to/dist/csp/heic-to.min.js"));

/** Self-contained public brand assets. */
export const assetRoutes: readonly Route[] = [
  {method:"GET",path:"/assets/invitation-status.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"});ctx.res.end(INVITATION_STATUS);}},
  {method:"GET",path:"/assets/budget-plan.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"});ctx.res.end(BUDGET_PLAN);}},
  {
    method: "GET",
    path: "/assets/raise-logo.png",
    access: "public",
    handle: (ctx) => {
      ctx.res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(LOGO.byteLength),
        "cache-control": "public, max-age=31536000, immutable",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      ctx.res.end(LOGO);
    },
  },
  {method:"GET",path:"/assets/neutral-logo.png",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"image/png","content-length":String(NEUTRAL_LOGO.byteLength),"cache-control":"public, max-age=31536000, immutable","content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer","x-content-type-options":"nosniff"});ctx.res.end(NEUTRAL_LOGO);}},
  {method:"GET",path:"/assets/mwa-logo.png",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"image/png","content-length":String(MWA_LOGO.byteLength),"cache-control":"public, max-age=31536000, immutable","content-security-policy":"default-src 'none'; frame-ancestors 'none'","referrer-policy":"no-referrer","x-content-type-options":"nosniff"});ctx.res.end(MWA_LOGO);}},
  {method:"GET",path:"/assets/receipt-upload.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"});ctx.res.end(RECEIPT_UPLOAD);}},
  {method:"GET",path:"/assets/training.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"});ctx.res.end(TRAINING);}},
  {method:"GET",path:"/assets/share-links.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=86400","x-content-type-options":"nosniff"});ctx.res.end(SHARE_LINKS);}},
  {method:"GET",path:"/assets/heic-to.js",access:"public",handle(ctx){ctx.res.writeHead(200,{"content-type":"text/javascript; charset=utf-8","cache-control":"public, max-age=31536000, immutable","x-content-type-options":"nosniff"});ctx.res.end(HEIC_TO);}},
];
