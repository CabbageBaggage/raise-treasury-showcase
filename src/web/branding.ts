import { activeMembershipsForUser, membershipForUser, membershipState } from "../domain/chapter-memberships.ts";
import { brandForChapter, type BrandMode } from "./html.ts";
import type { Ctx } from "./server.ts";

/**
 * Presentation only. Financial access is still enforced by route access and
 * membership queries; a chapter query can change colours/wording, never data.
 */
export function contextualBrand(ctx: Ctx, presentedChapter?: string): BrandMode {
  if (ctx.identity?.role === "treasurer" || ctx.identity?.role === "president" || ctx.identity?.role === "director") return "dual";

  const requestedChapter = (presentedChapter ?? ctx.query.get("chapter") ?? "").trim();
  if (ctx.identity?.role === "chapter_leader" && ctx.identity.userId !== undefined) {
    if (requestedChapter === "") {
      const membership = activeMembershipsForUser(ctx.db, ctx.identity.userId)[0];
      return membership === undefined ? "raise" : brandForChapter(membership.chapterId);
    }
    const membership = membershipForUser(ctx.db, ctx.identity.userId, requestedChapter);
    if (membership === undefined) return "raise";
    const state = membershipState(membership);
    if (state === "revoked" || state === "expired") return "raise";
    return brandForChapter(membership.chapterId);
  }

  if (ctx.identity === undefined && requestedChapter !== "") {
    const exists = ctx.db.prepare("SELECT 1 FROM chapters WHERE id = ?").get(requestedChapter);
    if (exists !== undefined) return brandForChapter(requestedChapter);
  }
  return "raise";
}
