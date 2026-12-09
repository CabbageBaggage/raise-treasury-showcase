/**
 * Ten sample open items, carried as data so unresolved questions cannot be
 * forgotten between sessions.
 *
 * SYNTHETIC DATA: every scenario, amount, date and answer is illustrative,
 * chosen to match the sample books in src/reconstruction/*.ts. None of it
 * describes a real decision, document or person.
 *
 * `answer` records the sample resolution. `status` is:
 *   answered  — decided, and the decision is reflected in the ledger or settings
 *   open      — still needs a human decision or a document that does not exist yet
 *   resolved  — closed out, nothing further to do
 */

export type OpenItemSeed = {
  readonly ref: string;
  readonly title: string;
  readonly detail: string;
  readonly answer: string;
  readonly status: "open" | "answered" | "resolved" | "wont_fix";
  readonly amountPence?: number;
};

export const OPEN_ITEMS: readonly OpenItemSeed[] = [
  {
    ref: "OI-1",
    title: "Sample: duplicate warnings reviewed (£68.40 and £13.25 pairs)",
    detail:
      "The duplicate heuristic found two same-payee/same-amount pairs: £68.40 on 20/10/2025 and " +
      "05/12/2025, and £13.25 on 02/04/2026 and 19/05/2026. All four payments are distinct bank movements in the sample " +
      "in the sample export, posted against Cambridge chapter funds.",
    answer:
      "Sample resolution: on review the funds were distributed correctly. The two warnings are " +
      "false positives from the deliberately cautious duplicate heuristic; all four payments remain valid " +
      "chapter expenditure and no recovery or write-off is required.",
    status: "resolved",
    amountPence: 8_165,
  },
  {
    ref: "OI-2",
    title: "Durham £65 matching receipt redesignated to national funds",
    detail:
      "Sample scenario: £11,574.10 is transferred to AMF on 19/05/2026 (£8,574.10 student donations plus " +
      "£3,000 Cambridge-funded matching). The drive plan also lists a £162.62 fees reimbursement and " +
      "£12,450.00 of matching.",
    answer:
      "Sample resolution: written payer consent to redesignate the unused £65 to national funds is the " +
      "retained evidence. A balanced internal transfer releases the Durham AMF liability and increases " +
      "National unrestricted funds by £65; no bank transaction is created.",
    status: "resolved",
    amountPence: 6_500,
  },
  {
    ref: "OI-3",
    title: "£150 gap between the opening figures, and August 2025 activity",
    detail:
      "The sample prior-year accounts, 2025/26 budget and hand-kept ledger all say £14,933.04 at 01/08/2025. " +
      "One sample workbook says £15,083.04. The sample bank export starts 01/09/2025, so " +
      "August 2025 is unobserved.",
    answer:
      "Sample resolution: the sample Co-op export is treated as complete coverage, with no August 2025 " +
      "transactions. The sample £14,933.04 opening agrees across the sample prior-year accounts, budget and " +
      "hand-kept ledger; the lone £15,083.04 figure in one sample workbook is treated as a £150 transcription error.",
    status: "resolved",
    amountPence: 15_000,
  },
  {
    ref: "OI-4",
    title: "Cambridge reserve transfer of £3,500, of which £3,000 was used",
    detail:
      "Sample scenario: £3,500 is moved from Cambridge chapter funds to a 'Misc - Pending Donation' pot on " +
      "12/05/2026; £3,000 of it is paid to AMF on 19/05/2026 as matching.",
    answer:
      "Sample resolution: the bank payment and AMF credit support one £3,000 Cambridge-to-AMF " +
      "pass-through reclassification. The unsupported legacy £3,500 line and assumed £500 return are " +
      "preserved only in the audit note; the other £500 stays in Cambridge funds.",
    status: "resolved",
    amountPence: 50_000,
  },
  {
    ref: "OI-5",
    title: "Reserves policy: stated totals versus summed components",
    detail:
      "The sample reserves policy states a £1,600 target and £500 minimum. Its components sum to £2,800 " +
      "and £850. Neither total is derivable from the other.",
    answer:
      "Made a setting rather than a constant. Seeded with the stated £1,600/£500, with the six " +
      "components stored separately and a switch to derive the total from them instead.",
    status: "answered",
  },
  {
    ref: "OI-6",
    title: "FY2025/26 £380 of unallocated budget authority lapsed",
    detail:
      "The sample budget sets aside £1,100 of national funding for chapters; £720 is transferred on " +
      "30/09/2025. A further £380 sits in the budget as 'Surplus' and is never allocated.",
    answer:
      "Sample resolution: only £720 of the £1,100 chapter-funding budget was allocated. The remaining " +
      "£380 never left National unrestricted funds, so year-end closes the unused budget authority and " +
      "records the lapse in the budget history. No return transaction is posted because that would " +
      "double-count money which never moved.",
    status: "resolved",
    amountPence: 38_000,
  },
  {
    ref: "OI-7",
    title: "Chapters to treat as active in FY26/27",
    detail:
      "Sample scenario: the sample budget marks some chapters dormant, the sample hand-kept ledger marks all of them " +
      "active, and one further chapter name appears in only one sample file.",
    answer:
      "Handled by the chapter lifecycle in the app. Seeded from the sample budget: National, Cambridge, " +
      "Durham, Edinburgh, UCL, Oxford and Alumni active; Glasgow, Leeds, Warwick, Sheffield, Bristol, LSE " +
      "and Workplaces dormant. The one-file chapter is not seeded. Status is editable, and closing a " +
      "chapter forces a decision about any residual balance.",
    status: "answered",
  },
  {
    ref: "OI-8",
    title: "Sample unsupported legacy note (£52.18) retired",
    detail:
      "Sample scenario: a £52.18 receivable appears in one sample workbook only. It is not in the sample " +
      "prior-year accounts or the £14,933.04 opening position, so it is not in the ledger anywhere.",
    answer:
      "Sample resolution: the amount appears in only one sample workbook and is absent from the sample " +
      "prior-year accounts, the opening position and the bank-backed ledger. The unsupported note is " +
      "retired with no receivable, write-off expense or cash-ledger entry.",
    status: "resolved",
    amountPence: 5_218,
  },
  {
    ref: "OI-9",
    title: "Approval threshold for second national-officer approval",
    detail: "Candidate rules: £50 dual approval, £100-or-30%-of-chapter-funds, or a budget-line limit.",
    answer:
      "Sample default: a member may submit any positive amount. At or above £200, two distinct " +
      "National Treasurer or President accounts must approve; this is a control, not a request cap.",
    status: "answered",
    amountPence: 20_000,
  },
  {
    ref: "OI-10",
    title: "Rehearse the annual payee-data purge",
    detail:
      "Sample item: payee bank details are encrypted at rest and purged annually. The first purge should " +
      "be rehearsed on a copy of the books before it runs for real.",
    answer:
      "Open until the rehearsal confirms that, after the purge, only the last-4 hint and the audit trail " +
      "remain for each payee.",
    status: "open",
  },
];
