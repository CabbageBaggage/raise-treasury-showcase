import type { Route } from "./server.ts";
import { authRoutes } from "./pages/auth.ts";
import { dashboardRoutes } from "./pages/dashboard.ts";
import { ledgerRoutes } from "./pages/ledger.ts";
import { bankRoutes } from "./pages/bank.ts";
import { chaptersRoutes } from "./pages/chapters.ts";
import { settingsRoutes } from "./pages/settings.ts";
import { requestsRoutes } from "./pages/requests.ts";
import { portalRoutes } from "./pages/portal.ts";
import { reportsRoutes } from "./pages/reports.ts";
import { usersRoutes } from "./pages/users.ts";
import { receiptsRoutes } from "./pages/receipts.ts";
import { trainingRoutes } from "./pages/training.ts";
import { budgetRoutes } from "./pages/budget.ts";
import { healthRoutes } from "./pages/health.ts";
import { legalRoutes } from "./pages/legal.ts";
import { assetRoutes } from "./pages/assets.ts";
import { hubRoutes } from "./pages/hubs.ts";
import { helpRoutes } from "./pages/help.ts";
import { caseRoutes } from "./pages/cases.ts";
import { spendingRoutes } from "./pages/spending.ts";
import { resendWebhookRoutes } from "./pages/resend-webhook.ts";

/** Every page in the application, in match order. */
export const ROUTES: readonly Route[] = [
  ...assetRoutes,
  ...healthRoutes,
  ...resendWebhookRoutes,
  ...legalRoutes,
  ...helpRoutes,
  ...authRoutes,
  ...dashboardRoutes,
  ...spendingRoutes,
  ...hubRoutes,
  ...caseRoutes,
  ...ledgerRoutes,
  ...bankRoutes,
  ...chaptersRoutes,
  ...settingsRoutes,
  ...requestsRoutes,
  ...portalRoutes,
  ...reportsRoutes,
  ...usersRoutes,
  ...receiptsRoutes,
  ...trainingRoutes,
  ...budgetRoutes,
];
