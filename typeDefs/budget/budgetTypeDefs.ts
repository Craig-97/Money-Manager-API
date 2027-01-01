import { LeftOverOutcome } from '../../constants/payday/leftOverOutcome';
import { gqlEnum } from '../../utils/helpers/enumHelpers';

export const budgetTypeDefs = `
  ${gqlEnum('LeftOverOutcome', LeftOverOutcome)}

  type Query {
    """One of the signed-in user's budgets; their default budget when no id is given"""
    budget(id: ID): Budget
  }

  type Budget {
    id: ID!
    """The bank balance on the dashboard: the accounts that count in free to spend, added up"""
    bankBalance: Float!
    """Where pay lands first, then the other spending accounts, then savings, each oldest first"""
    accounts: [Account!]!
    monthlyIncome: Float!
    oneOffPayments: [OneOffPayment!]!
    recurringPayments: [RecurringPayment!]!
    notes: [Note!]!
    payday: Payday
    """The payday the current cycle was started on"""
    cycleStartedOn: Date
    """
    When a payment that falls on a weekend or bank holiday goes out, unless it has its own
    choice. Uses the bank holidays of the payday's region.
    """
    nonWorkingDay: NonWorkingDay!
    """
    The pay cycles there are payments for, newest first, starting with the current one. At most 36,
    or fewer with a limit.
    """
    payCycles(limit: Int): [PayCycle!]!
  }

  """From one payday to the day before the next, and what was paid in between"""
  type PayCycle {
    """The payday it started on"""
    start: Date!
    """Its last day, before the next payday; null while it's the current cycle"""
    end: Date
    """
    The first payment recorded, on the cycle the history starts in, which may only be part of one.
    Null on the rest.
    """
    recordedFrom: Date
    """What went out and came in, newest first"""
    payments: [PaidPayment!]!
  }

  """
  One date of a payment that was marked paid, or an overpayment. It keeps the name and type the
  payment had then.
  """
  type PaidPayment {
    id: ID!
    """PAID or OVERPAYMENT"""
    kind: PaymentRecordKind!
    """Null for a one-off. The payment may have been deleted since."""
    recurringPaymentId: ID
    name: String!
    """
    The payment's category now, so changing that changes its past ones too. What it was then, once
    the payment is gone or has changed between income and expense.
    """
    category: PaymentCategory!
    type: PaymentType!
    """The day it went out: its date, or the day it was marked paid when that was earlier"""
    date: Date!
    """Null when it wasn't recorded, on some one-offs from before 2027"""
    amount: Float
    """The amount is the payment's amount today, as what was paid wasn't recorded"""
    estimated: Boolean!
    """How often the payment repeats now; null for a one-off"""
    frequency: PaymentFrequency
    iconUrl: String
    """The account it went out of or came into. Null when that's not known: the one pay lands in."""
    account: ID
    """Whether that account was kept out of free to spend, when it's been deleted since"""
    keptOut: Boolean!
    """The account it moved money into, which may have been deleted since"""
    paysInto: ID
  }

  """An account made with the budget. Payments set up alongside it name it by its key."""
  input BudgetAccountInput {
    key: String!
    name: String!
    kind: AccountKind
    balance: Float!
    counts: Boolean
    interest: AccountInterestInput
    purpose: String
  }

  """
  A new budget for the signed-in user, with its accounts, payments and payday set up alongside
  it. In its payments, account and paysInto are account keys, "paid-into" being the account pay
  lands in.
  """
  input CreateBudgetInput {
    """The opening balance of the account pay lands in, which is made with the budget"""
    bankBalance: Float!
    """Its name; "Current account" when left out"""
    paidIntoName: String
    """The budget's other accounts"""
    accounts: [BudgetAccountInput!]
    monthlyIncome: Float!
    oneOffPayments: [OneOffPaymentInput!]
    recurringPayments: [RecurringPaymentInput!]
    payday: PaydayInput
  }

  """Balances are set on the accounts, with updateAccount"""
  input UpdateBudgetInput {
    monthlyIncome: Float
    nonWorkingDay: NonWorkingDay
  }

  """A recurring payment to mark paid, and the date being paid"""
  input PayRecurringPaymentInput {
    recurringPaymentId: ID!
    """
    The date being paid, as YYYY-MM-DD: the payment's nextDueDate as the app last read it. That's
    the date its schedule gives, not the day it goes out after moving off a weekend or bank
    holiday. Once that date has been paid or skipped, nothing changes, so sending it again is safe.
    """
    nextDueDate: String!
  }

  input MarkPaymentsPaidInput {
    budgetId: ID!
    """Each has the date given paid, if it hasn't been already, and moves on to the date after"""
    recurringPayments: [PayRecurringPaymentInput!]
    """Marked paid; they stay until the next payday, so paying can be undone"""
    oneOffPaymentIds: [ID!]!
  }

  """A recurring payment, and the pay or skip being undone"""
  input UndoRecurringPaymentInput {
    recurringPaymentId: ID!
    """
    The record being undone: the payment's latest pay or skip this cycle as the app last read it
    (the last of thisCycle). Once it's been undone, nothing changes, so sending it again is safe.
    If a later pay or skip has been made since, it's refused with PAYMENT_DATE_CHANGED.
    """
    recordId: ID!
  }

  input MarkPaymentsUnpaidInput {
    budgetId: ID!
    """Each has the pay or skip given undone, if it hasn't been already"""
    recurringPayments: [UndoRecurringPaymentInput!]!
    """Paid this cycle, made unpaid again"""
    oneOffPaymentIds: [ID!]
  }

  input UndoDebtOverpaymentInput {
    budgetId: ID!
    """An overpayment record from this cycle"""
    recordId: ID!
  }

  """A recurring payment to skip, and the date the skip starts from"""
  input SkipRecurringPaymentInput {
    recurringPaymentId: ID!
    """
    The date the skip starts from, as YYYY-MM-DD: the payment's nextDueDate as the app last read
    it. Once that date has been paid or skipped, nothing changes, so sending it again is safe. A
    later date than the next one is refused with PAYMENT_DATE_CHANGED.
    """
    nextDueDate: String!
  }

  input SkipRecurringPaymentsInput {
    budgetId: ID!
    recurringPayments: [SkipRecurringPaymentInput!]!
    """
    Skips every date before this day (YYYY-MM-DD), usually the next payday. Without it, only the
    next date is skipped.
    """
    until: String
  }

  input LogDebtOverpaymentInput {
    budgetId: ID!
    """The recurring payment tracked as a debt"""
    recurringPaymentId: ID!
    """Paid on top of the usual payments; no more than is left to pay"""
    amount: Float!
    """
    The debt's balance as the app has it. If it's changed since, nothing is paid, so sending the
    same request twice pays once.
    """
    balance: Float!
  }

  """A recurring payment with dates left over from the last cycle, and what happened to them"""
  input LeftOverPaymentInput {
    recurringPaymentId: ID!
    outcome: LeftOverOutcome!
  }

  """Payments due from payday to today that have already gone out"""
  input AlreadyPaidInput {
    recurringPaymentIds: [ID!]!
    oneOffPaymentIds: [ID!]!
  }

  input StartPaydayCycleInput {
    budgetId: ID!
    """The payday being started, as YYYY-MM-DD"""
    payday: String!
    """The balance of the account pay lands in, as the user confirmed it"""
    paidIntoBalance: Float!
    """Savings balances the user checked at the same time"""
    accountBalances: [AccountBalanceInput!]
    """
    PAID and SKIPPED are recorded and move the payment on; DUE leaves it overdue. One that isn't
    listed stays due too.
    """
    leftOver: [LeftOverPaymentInput!]!
    """
    Recorded as paid in the new cycle without changing the confirmed balance, which allows for
    them
    """
    alreadyPaid: AlreadyPaidInput
  }

  type BudgetResponse {
    budget: Budget
    success: Boolean!
    """
    The recurring payments the request named, as they are now, for the app to update just those.
    Empty for mutations that don't name payments.
    """
    changedRecurringPayments: [RecurringPayment!]!
    """The one-off payments the request named, as they are now; empty unless the request named some"""
    changedOneOffPayments: [OneOffPayment!]!
  }

  type LogDebtOverpaymentResponse {
    budget: Budget
    success: Boolean!
    """The record of the overpayment just made, which undoDebtOverpayment takes back"""
    recordId: ID
    """
    The recurring payments the request named, as they are now, for the app to update just those.
    Empty for mutations that don't name payments.
    """
    changedRecurringPayments: [RecurringPayment!]!
  }

  type Mutation {
    createBudget(input: CreateBudgetInput!): BudgetResponse!
    updateBudget(id: ID!, input: UpdateBudgetInput!): BudgetResponse!
    startPaydayCycle(input: StartPaydayCycleInput!): BudgetResponse!
    """
    Takes the payments off (or adds income to) the bank balance: recurring ones have their next
    date paid and one-offs are marked paid
    """
    markPaymentsPaid(input: MarkPaymentsPaidInput!): BudgetResponse!
    """
    Undoes the pay or skip given on each recurring payment (its latest this cycle), bringing its
    dates back, and makes paid one-offs unpaid. Whatever paying did to the bank balance and debts
    is put back.
    """
    markPaymentsUnpaid(input: MarkPaymentsUnpaidInput!): BudgetResponse!
    """
    Leaves recurring payments' dates unpaid without touching the balance: the date given, or
    every one from it before until
    """
    skipRecurringPayments(input: SkipRecurringPaymentsInput!): BudgetResponse!
    """Pays extra off a debt: it comes off the debt's balance and off the bank balance"""
    logDebtOverpayment(input: LogDebtOverpaymentInput!): LogDebtOverpaymentResponse!
    """
    Takes back an overpayment from this cycle, putting it back on the debt and the bank balance
    """
    undoDebtOverpayment(input: UndoDebtOverpaymentInput!): BudgetResponse!
    """
    Changes the category of payments already paid, by PaidPayment id, from any pay cycle. A
    recurring payment has one category, so this changes it on the payment and all it's paid. So
    does a one-off that payday hasn't cleared away yet.
    """
    updatePaidCategory(ids: [ID!]!, category: PaymentCategory!): BudgetResponse!
  }
`;
