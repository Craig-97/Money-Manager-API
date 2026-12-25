// PaymentType and PaymentCategory are defined with the recurring payment types
export const oneOffPaymentTypeDefs = `
  type OneOffPayment {
    id: ID!
    name: String!
    amount: Float!
    dueDate: Date!
    type: PaymentType!
    category: PaymentCategory!
    """
    When it was marked paid. A paid one-off stays until the next payday, so it can be undone with
    markPaymentsUnpaid; payday clears it away.
    """
    paidAt: DateTime
    """
    What marking it paid did to its account's balance: negative for money out, 0 when the balance
    already allowed for it. Null while it's unpaid.
    """
    balanceChange: Float
    """
    The account balanceChange went on, which stays the same if where pay lands moves. Null while
    it's unpaid, or when marking it paid changed no balance.
    """
    paidAccount: ID
    """When the reminder before it's due goes off"""
    dueReminder: ReminderTiming!
    """The account it goes out of, or comes into. Null: the one pay lands in."""
    account: ID
    """A logo shown in place of its letter: a link to an image. Null: the letter."""
    iconUrl: String
  }

  input CreateOneOffPaymentInput {
    budgetId: ID!
    """
    An id for it made by the app, 24 hex characters. Sending the same id again adds nothing more and
    returns the payment already saved, so a retry can't add or pay it twice.
    """
    id: ID
    name: String!
    amount: Float!
    """The day it was paid, when it's already paid"""
    dueDate: String!
    """Adds it as already paid, rather than still to pay"""
    paid: Boolean
    """
    Whether adding it as already paid changes its account's balance, which it does unless this is
    false: for a balance that already allows for it
    """
    changeBalance: Boolean
    type: PaymentType!
    category: PaymentCategory!
    dueReminder: ReminderTimingInput
    """An account in the same budget: a spending one for an expense. Null: the one pay lands in."""
    account: ID
    """https:// only; blank or null shows the letter again"""
    iconUrl: String
  }

  """A one-off payment created alongside its budget, so it has no budgetId yet"""
  input OneOffPaymentInput {
    name: String!
    amount: Float!
    dueDate: String!
    type: PaymentType!
    category: PaymentCategory!
    dueReminder: ReminderTimingInput
    """An account in the same budget: a spending one for an expense. Null: the one pay lands in."""
    account: ID
  }

  input UpdateOneOffPaymentInput {
    name: String
    amount: Float
    dueDate: String
    type: PaymentType
    category: PaymentCategory
    dueReminder: ReminderTimingInput
    """An account in the same budget: a spending one for an expense. Null: the one pay lands in."""
    account: ID
    """https:// only; blank or null shows the letter again"""
    iconUrl: String
  }

  type CreateOneOffPaymentResponse {
    oneOffPayment: OneOffPayment!
    """With the balances as they are now, which adding it as already paid can change"""
    budget: Budget!
    success: Boolean!
  }

  type UpdateOneOffPaymentResponse {
    oneOffPayment: OneOffPayment
    """
    How far this moved the budget's balances, negative for down: a paid one-off's account is
    corrected when its amount, type or account changes. 0 when it left the balance alone in the
    first place, or the balance has been typed in since it was paid.
    """
    balanceChange: Float!
    """With the balances as they are now"""
    budget: Budget!
    success: Boolean!
  }

  type DeleteOneOffPaymentsResponse {
    success: Boolean!
    deletedCount: Int!
    ids: [ID!]!
    """
    How far this moved the budget's balances: what paying the deleted ones did is put back, unless
    the balance has been typed in since
    """
    balanceChange: Float!
    """With the balances as they are now"""
    budget: Budget!
  }

  type Mutation {
    createOneOffPayment(input: CreateOneOffPaymentInput!): CreateOneOffPaymentResponse!
    updateOneOffPayment(id: ID!, input: UpdateOneOffPaymentInput!): UpdateOneOffPaymentResponse!
    batchDeleteOneOffPayments(ids: [ID!]!): DeleteOneOffPaymentsResponse!
  }
`;
