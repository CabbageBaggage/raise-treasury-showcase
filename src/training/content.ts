/**
 * Raise Expense Submission Training.
 *
 * Written by Bill for the app. Delivering the training inside the app means
 * that completing the training and being allowed to submit a claim are the
 * same system rather than two.
 *
 * The academic year runs from 1 August, matching the financial year, so
 * everyone re-certifies on the date the books roll over.
 *
 * To edit the training, edit this file. Questions are keyed by `id`; changing
 * an id invalidates nothing (completions record the year, not the questions),
 * but changing an `answer` after people have passed does not re-open their
 * completion — re-run the year if that matters.
 */

export type TrainingExample = {
  readonly file: string;
  readonly valid: boolean;
  readonly caption: string;
};

export type TrainingSection = {
  readonly id: string;
  readonly title: string;
  /** Paragraphs and bullet lists, in order. A leading "- " marks a bullet. */
  readonly body: readonly string[];
  /** Worked examples, served from src/training/assets/. */
  readonly examples?: readonly TrainingExample[];
};

export type TrainingQuestion = {
  readonly id: string;
  readonly sectionId: string;
  readonly prompt: string;
  readonly options: readonly { readonly key: string; readonly text: string }[];
  readonly answer: string;
  /** Shown after answering, right or wrong. */
  readonly explanation: string;
};

export const TRAINING_TITLE = "Raise Expense Submission Training";

export const TRAINING_INTRO: readonly string[] = [
  "As a UK registered charity, Raise has its accounts checked independently. This training makes sure you know how to submit a compliant expense claim with a valid receipt, and unlocks reimbursement for the academic year.",
  "It takes about 10 minutes. You can retake it as many times as you need.",
];

export const TRAINING_SECTIONS: readonly TrainingSection[] = [
  {
    id: "why",
    title: "Why proper receipts matter",
    body: [
      "Raise is registered with the Charity Commission. That means our accounts are checked independently, the reviewer can pick any transaction to verify, and every expense must have documentary evidence. We have to be able to prove money was spent on charitable purposes.",
      "Without valid receipts, we risk:",
      "- A qualified report on our accounts, which damages our reputation",
      "- A Charity Commission investigation",
      "- Loss of charitable status",
      "- Personal liability for trustees",
      "These obligations apply to all of us, because we jointly run a registered charity. Submitting proper receipts protects Raise, our giving community, and our global health impact.",
    ],
  },
  {
    id: "valid",
    title: "Valid versus invalid receipts",
    body: [
      "A valid receipt is a document from the seller proving what was purchased, when, how much was paid, and who sold it to you.",
      "Think of it this way: a bank statement shows that you made a payment. A receipt shows what you received in return. We need proof of what was bought — not just that money left your account.",
      "Every valid receipt must show:",
      "- Seller or vendor name",
      "- Date of purchase",
      "- An itemised list of what was bought",
      "- The total amount paid",
      "- Evidence the payment was completed",
      "Compare the four examples below. The Tesco receipt and the Barclays statement are the same £15.98 purchase — one proves what was bought, the other only proves money moved.",
    ],
    examples: [
      {
        file: "valid-amazon-invoice.png",
        valid: true,
        caption: "Amazon order confirmation: seller, date, itemised list, total and payment method.",
      },
      {
        file: "valid-tesco-receipt.png",
        valid: true,
        caption: "In-store till receipt: every item priced, with the total, date and card.",
      },
      {
        file: "invalid-bank-statement.png",
        valid: false,
        caption: "Bank statement for the same £15.98: shows the payment, not what was purchased.",
      },
      {
        file: "invalid-payment-notification.png",
        valid: false,
        caption: "Payment notification: confirms money left the account and nothing else.",
      },
    ],
  },
  {
    id: "getting",
    title: "How to get valid receipts",
    body: [
      "In person:",
      "- Always ask for a receipt at the till",
      "- If you forget, most shops can reprint using your card",
      "- Photograph it immediately — thermal receipts fade fast",
      "- Keep them in one folder on your phone",
      "Online:",
      "- Check your email for order confirmations",
      "- Log in to the retailer's site: Amazon is Your Orders, then Invoice Download",
      "- Most sites have a Download Receipt or View Invoice option",
      "Restaurants and cafés — this one catches people out:",
      "- Ask for the itemised bill, not just the card slip",
      "- The card machine receipt alone is not enough",
      "- Ask \"can I have the full bill please?\" before paying",
      "Get the receipt before you leave. It is much harder to get one later.",
    ],
  },
  {
    id: "responsibilities",
    title: "Your responsibilities",
    body: [
      "As part of the Raise team you are responsible for:",
      "- Making purchases that are genuinely for Raise activities",
      "- Obtaining a valid receipt at the time of purchase",
      "- Storing the receipt safely until you submit your claim",
      "- Completing the expense form accurately",
      "- Submitting claims promptly, within two weeks",
      "If you cannot provide a valid receipt, there is a real risk your expense will not be reimbursed. This is not strictness for its own sake: as a registered charity we legally cannot reimburse expenses we are unable to verify.",
    ],
  },
  {
    id: "support",
    title: "Support — you are not alone",
    body: [
      "Most Raise volunteers are students with no prior experience of expense claims. Help is always available.",
      "Email treasurer@joinraise.org before making a purchase if you are unsure whether something is eligible, you are planning a larger purchase, the vendor says they cannot provide a receipt, or you want to check how to handle a specific situation.",
      "Email afterwards if you have lost a receipt, you are unsure whether what you have counts as valid, or you have questions about the form. We aim to respond within 48 hours.",
      "Asking for help is a sign of good judgment. We would much rather help you get it right the first time than reject a claim later.",
    ],
  },
];

export const TRAINING_QUESTIONS: readonly TrainingQuestion[] = [
  {
    id: "q1",
    sectionId: "why",
    prompt: "Why does Raise need valid receipts for every expense?",
    options: [
      { key: "A", text: "Because the National Treasurer likes paperwork" },
      { key: "B", text: "Because we are a UK registered charity whose accounts are checked independently" },
      { key: "C", text: "Because banks require them" },
      { key: "D", text: "It's optional but preferred" },
    ],
    answer: "B",
    explanation: "Our accounts are checked independently, and the reviewer can pick any transaction to verify.",
  },
  {
    id: "q2",
    sectionId: "why",
    prompt: "What could happen if Raise cannot provide valid receipts when its accounts are checked?",
    options: [
      { key: "A", text: "Nothing, the reviewer will understand" },
      { key: "B", text: "A small fine" },
      { key: "C", text: "Regulatory investigation, damaged reputation, or loss of charitable status" },
      { key: "D", text: "The expense just gets written off" },
    ],
    answer: "C",
    explanation: "The consequences fall on the charity and its trustees, not on the individual transaction.",
  },
  {
    id: "q3",
    sectionId: "valid",
    prompt: "Which of the following is a valid receipt for expense submission?",
    options: [
      { key: "A", text: "A screenshot of your bank statement showing a £25 payment to 'Tesco'" },
      { key: "B", text: "An Apple Pay notification saying 'Payment: £25.00'" },
      { key: "C", text: "A Tesco till receipt showing items purchased, date, and total" },
      { key: "D", text: "A text message confirmation of payment" },
    ],
    answer: "C",
    explanation: "Only the till receipt shows what was actually bought.",
  },
  {
    id: "q4",
    sectionId: "valid",
    prompt:
      "Sarah bought supplies from WHSmith. She has a screenshot from her banking app showing 'WHSmith - £15.00'. Can she submit this as her receipt?",
    options: [
      { key: "A", text: "Yes, it clearly shows the payment was made" },
      { key: "B", text: "Yes, because it has the shop name and amount" },
      { key: "C", text: "No, it doesn't show what was actually purchased" },
      { key: "D", text: "Yes, if she writes what she bought in the form" },
    ],
    answer: "C",
    explanation: "A payment record is not a record of what was received in return.",
  },
  {
    id: "q5",
    sectionId: "valid",
    prompt: "What is the key difference between a bank statement and a valid receipt?",
    options: [
      { key: "A", text: "Bank statements are digital, receipts are paper" },
      { key: "B", text: "Bank statements show you paid; receipts show what you received" },
      { key: "C", text: "Bank statements are more official" },
      { key: "D", text: "There is no real difference" },
    ],
    answer: "B",
    explanation: "This is the whole distinction an accounts check turns on.",
  },
  {
    id: "q6",
    sectionId: "valid",
    prompt: "Which one of these documents would be accepted as a valid receipt?",
    options: [
      { key: "A", text: "Amazon order confirmation email showing items and prices" },
      { key: "B", text: "Google Pay 'Payment successful' notification" },
    ],
    answer: "A",
    explanation: "It itemises what was bought; the payment notification does not.",
  },
  {
    id: "q7",
    sectionId: "valid",
    prompt: "Which one of these documents would be accepted as a valid receipt?",
    options: [
      {
        key: "A",
        text: "An Uber 'thanks for riding with us' email showing the journey details without a payment amount",
      },
      {
        key: "B",
        text: "Restaurant itemised bill showing food ordered with a breakdown of each item purchased",
      },
    ],
    answer: "B",
    explanation: "A receipt with no amount cannot evidence what was spent.",
  },
  {
    id: "q8",
    sectionId: "valid",
    prompt: "Which one of these documents would be accepted as a valid receipt?",
    options: [
      { key: "A", text: "PDF invoice from a printing company showing the individual cost of each item" },
      {
        key: "B",
        text: "A Domino's 'order confirmation' email showing only the delivery address and total purchase price",
      },
    ],
    answer: "A",
    explanation: "A total with no itemisation does not show what was bought.",
  },
  {
    id: "q9",
    sectionId: "getting",
    prompt:
      "You've ordered from a restaurant or takeaway for a Raise event. What should you ask for when paying?",
    options: [
      { key: "A", text: "Just use contactless and go" },
      { key: "B", text: "The card machine receipt only" },
      { key: "C", text: "The itemised bill showing what was ordered" },
      { key: "D", text: "A bank statement later" },
    ],
    answer: "C",
    explanation: "The card slip proves payment but not what was ordered.",
  },
  {
    id: "q10",
    sectionId: "getting",
    prompt: "You ordered supplies from Amazon for a Raise event. Where can you find a valid receipt?",
    options: [
      { key: "A", text: "Your bank statement" },
      { key: "B", text: "The delivery notification email" },
      { key: "C", text: "Your Orders section on Amazon, then Invoice/Receipt" },
      { key: "D", text: "The package label" },
    ],
    answer: "C",
    explanation: "Amazon will generate a proper itemised invoice for any order.",
  },
  {
    id: "q11",
    sectionId: "responsibilities",
    prompt: "Who is responsible for obtaining and keeping a valid receipt when making a purchase for Raise?",
    options: [
      { key: "A", text: "The National Treasurer" },
      { key: "B", text: "Your Chapter Leader" },
      { key: "C", text: "You — the person making the purchase" },
      { key: "D", text: "The shop or vendor" },
    ],
    answer: "C",
    explanation: "Nobody else was there at the till.",
  },
  {
    id: "q12",
    sectionId: "responsibilities",
    prompt: "What happens if you submit an expense claim without a valid receipt?",
    options: [
      { key: "A", text: "It will be approved anyway since you're a volunteer" },
      { key: "B", text: "The treasurer will get the receipt for you" },
      {
        key: "C",
        text: "Your reimbursement may be delayed or denied until you provide valid documentation",
      },
      { key: "D", text: "Nothing — receipts are optional" },
    ],
    answer: "C",
    explanation: "We legally cannot reimburse an expense we are unable to verify.",
  },
  {
    id: "q13",
    sectionId: "support",
    prompt:
      "You're about to buy food for a Raise event, but you've struggled to get receipts from the place in the past. What should you do?",
    options: [
      { key: "A", text: "Buy it anyway and explain later" },
      { key: "B", text: "Skip the purchase — no receipt means no expense" },
      { key: "C", text: "Email treasurer@joinraise.org BEFORE buying to ask for advice" },
      { key: "D", text: "Use a screenshot from your bank's app" },
    ],
    answer: "C",
    explanation: "There is almost always a workable answer, but it is much easier to find beforehand.",
  },
  {
    id: "q14",
    sectionId: "support",
    prompt: "Which of these is a good reason to email treasurer@joinraise.org?",
    options: [
      { key: "A", text: "You already submitted a perfect claim with a valid receipt" },
      { key: "B", text: "You're unsure if your Deliveroo receipt counts as valid" },
      { key: "C", text: "A chapter committee member wants to find the best deals for venue hire" },
      { key: "D", text: "The summer party is going well and you're going to be under budget" },
    ],
    answer: "B",
    explanation: "Checking whether a receipt is valid is exactly what the treasurer is there for.",
  },
  {
    id: "q15",
    sectionId: "support",
    prompt: "Which statement best describes the right approach to expense responsibility?",
    options: [
      { key: "A", text: "\"I'll buy what I need and figure out the receipt situation later\"" },
      { key: "B", text: "\"If I can't get a receipt, I just won't claim the expense\"" },
      {
        key: "C",
        text: "\"I'll get receipts at the time of purchase, and ask the national treasurer if I'm ever unsure beforehand\"",
      },
      { key: "D", text: "\"Receipts are mainly the treasurer's problem to sort out\"" },
    ],
    answer: "C",
    explanation: "Get the receipt at the time, and ask early when you are not sure.",
  },
  {
    id: "q16",
    sectionId: "support",
    prompt:
      "True or false: asking the National Treasurer for advice before making an unusual purchase shows poor planning.",
    options: [
      { key: "A", text: "True — you should know everything already" },
      { key: "B", text: "False — asking for guidance shows good judgment and responsibility" },
    ],
    answer: "B",
    explanation: "Asking early is the behaviour we want, not a failure.",
  },
];

/** Every question is worth one point, as in the original form. */
export const TRAINING_TOTAL_QUESTIONS = TRAINING_QUESTIONS.length;
