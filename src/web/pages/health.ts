import type { Route } from "../server.ts";
import { isHealthy } from "../../ops/readiness.ts";

export const healthRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/healthz",
    access: "public",
    handle(ctx) {
      const healthy = isHealthy(ctx.db);
      ctx.text(healthy ? "ok\n" : "not ready\n", healthy ? 200 : 503);
    },
  },
];
