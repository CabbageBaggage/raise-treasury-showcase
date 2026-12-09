import type { Db } from "../db/index.ts";
import { isRealDate } from "../core/dates.ts";

/**
 * The canonical chapter registry.
 *
 * Source files can name the same chapter differently: an accounts workbook
 * might say "MWA", a budget "Cambridge" and the fundraising platform "Raise
 * Cambridge 2026". The aliases below map every spelling to one id, and every
 * importer normalises through `resolveChapter`, so one chapter cannot split
 * into two balances.
 *
 * "Misc - Pending Donation" is deliberately absent: a pot of that name is not a
 * chapter. In the sample books its money is owed to another charity and is
 * modelled as a designated liability.
 */

export type ChapterStatus = "active" | "dormant" | "closed";

export type ChapterSeed = {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly status: ChapterStatus;
  readonly isNational?: boolean;
  readonly notes?: string;
};

export type ChapterRecord = {
  readonly id: string;
  readonly name: string;
  readonly status: ChapterStatus;
  readonly isNational: boolean;
  readonly startedOn: string | undefined;
  readonly notes: string;
};

export const CHAPTERS: readonly ChapterSeed[] = [
  {
    id: "national",
    name: "National",
    aliases: ["National Team", "NT", "Raise National"],
    status: "active",
    isNational: true,
    notes: "Unrestricted operating fund and the counterparty for internal transfers.",
  },
  {
    id: "cambridge",
    name: "Cambridge",
    aliases: ["MWA", "May Week Alternative", "MayWeekAlt", "Raise Cambridge"],
    status: "active",
    notes: "MWA (May Week Alternative) is an alias for the Cambridge chapter.",
  },
  { id: "durham", name: "Durham", aliases: ["Raise Durham"], status: "active" },
  { id: "edinburgh", name: "Edinburgh", aliases: ["Raise Edinburgh"], status: "active" },
  {
    id: "ucl",
    name: "UCL",
    aliases: ["University College London", "University College London (UCL)"],
    status: "active",
  },
  { id: "oxford", name: "Oxford", aliases: ["Raise Oxford"], status: "active" },
  { id: "alumni", name: "Alumni", aliases: ["Alumni Chapter"], status: "active" },
  { id: "glasgow", name: "Glasgow", aliases: [], status: "dormant" },
  { id: "leeds", name: "Leeds", aliases: [], status: "dormant" },
  { id: "warwick", name: "Warwick", aliases: [], status: "dormant" },
  { id: "sheffield", name: "Sheffield", aliases: [], status: "dormant" },
  { id: "bristol", name: "Bristol", aliases: [], status: "dormant" },
  { id: "lse", name: "LSE", aliases: ["London School of Economics"], status: "dormant" },
  {
    id: "workplaces",
    name: "Workplaces",
    aliases: ["Workplace"],
    status: "dormant",
    notes: "Accepts both the singular and plural spelling.",
  },
];

/**
 * Platform fundraiser ids for the 2026 drive.
 *
 * SYNTHETIC: these ULIDs are made up for the public showcase and match the
 * sample Stripe export in examples/. Demo fundraisers on the platform are
 * intentionally excluded: they are not chapters.
 */
export const FUNDRAISERS_2026: readonly { id: string; chapterId: string; internalName: string }[] = [
  { id: "01HV7QK3M2N8P4R6T9W1XYZ0AB", chapterId: "cambridge", internalName: "Cambridge drive 2026" },
  { id: "01HV7QK5C8D2F4G6H9J1KMN3PQ", chapterId: "durham", internalName: "Durham drive 2026" },
  { id: "01HV7QK7R3S5T8V0W2X4Y6Z9AC", chapterId: "edinburgh", internalName: "Edinburgh drive 2026" },
  { id: "01HV7QK9B1C3D5E7F9G2H4J6KM", chapterId: "ucl", internalName: "UCL drive 2026" },
];

const BY_ALIAS: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const chapter of CHAPTERS) {
    map.set(normalise(chapter.id), chapter.id);
    map.set(normalise(chapter.name), chapter.id);
    for (const alias of chapter.aliases) map.set(normalise(alias), chapter.id);
  }
  return map;
})();

/** Resolve any spelling seen in a legacy file to a canonical chapter id. */
export function resolveChapter(name: string): string | undefined {
  return BY_ALIAS.get(normalise(name));
}

/** Resolve, or throw — importers should never silently invent a chapter. */
export function requireChapter(name: string): string {
  const id = resolveChapter(name);
  if (id === undefined) {
    throw new Error(
      `Unknown chapter ${JSON.stringify(name)}. Add it to src/domain/chapters.ts or correct the import.`,
    );
  }
  return id;
}

export function chapterName(id: string): string {
  return CHAPTERS.find((chapter) => chapter.id === id)?.name ?? id;
}

/** Live registry used by the web app, including chapters added after launch. */
export function listChapterRecords(
  db: Db,
  options: { readonly includeClosed?: boolean; readonly includeNational?: boolean } = {},
): ChapterRecord[] {
  const clauses: string[] = [];
  if (options.includeClosed !== true) clauses.push("status <> 'closed'");
  if (options.includeNational === false) clauses.push("is_national = 0");
  const rows = db.prepare(
    `SELECT id, name, status, is_national AS isNational, started_on AS startedOn, notes
       FROM chapters${clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`}
      ORDER BY CASE WHEN is_national = 1 THEN 0 ELSE 1 END, name`,
  ).all() as unknown as Array<{
    id: string; name: string; status: ChapterStatus; isNational: number; startedOn: string | null; notes: string;
  }>;
  return rows.map((row) => ({
    ...row,
    isNational: row.isNational === 1,
    startedOn: row.startedOn ?? undefined,
  }));
}

export function chapterNameFromDb(db: Db, id: string): string {
  const row = db.prepare("SELECT name FROM chapters WHERE id = ?").get(id) as { name: string } | undefined;
  return row?.name ?? chapterName(id);
}

function chapterSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Create a normal chapter account. National remains a protected singleton. */
export function createChapter(
  db: Db,
  input: { readonly name: string; readonly status?: ChapterStatus; readonly startedOn?: string; readonly notes?: string },
): ChapterRecord {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) throw new Error("Enter a chapter name between 2 and 80 characters.");
  if (name.toLowerCase() === "national") throw new Error("National is a protected account, not a chapter.");
  const status = input.status ?? "active";
  if (status !== "active" && status !== "dormant") throw new Error("A new chapter must be active or dormant.");
  const id = chapterSlug(name);
  if (id === "" || id === "national") throw new Error("Use a chapter name containing letters or numbers.");
  const duplicate = db.prepare("SELECT id FROM chapters WHERE lower(name) = lower(?) OR id = ?").get(name, id);
  if (duplicate !== undefined) throw new Error("A chapter with that name already exists.");
  const startedOn = (input.startedOn ?? "").trim();
  if (startedOn !== "" && !isRealDate(startedOn)) throw new Error("Enter a valid start date.");
  const notes = (input.notes ?? "").trim();
  if (notes.length > 1000) throw new Error("Keep notes under 1,000 characters.");
  db.prepare(
    `INSERT INTO chapters (id, name, aliases, status, is_national, started_on, notes)
     VALUES (?, ?, '', ?, 0, ?, ?)`,
  ).run(id, name, status, startedOn === "" ? null : startedOn, notes);
  return { id, name, status, isNational: false, startedOn: startedOn || undefined, notes };
}

function normalise(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}
