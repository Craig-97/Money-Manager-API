import { GraphQLError } from 'graphql';

export const RECURRING_PAYMENT_NOT_FOUND = (id: unknown) =>
  new GraphQLError(`Recurring payment with id '${id}' does not exist`, {
    extensions: { code: 'RECURRING_PAYMENT_NOT_FOUND' }
  });

export const RECURRING_PAYMENTS_NOT_FOUND = (ids: unknown) =>
  new GraphQLError(`One or more of the recurring payments with IDs '${ids}' do not exist`, {
    extensions: { code: 'RECURRING_PAYMENTS_NOT_FOUND' }
  });

export const RECURRING_PAYMENT_UPDATE_FAILED = () =>
  new GraphQLError('Recurring payment cannot be updated', {
    extensions: { code: 'RECURRING_PAYMENT_UPDATE_FAILED' }
  });

export const RECURRING_PAYMENT_DELETE_FAILED = () =>
  new GraphQLError('Recurring payment cannot be deleted', {
    extensions: { code: 'RECURRING_PAYMENT_DELETE_FAILED' }
  });

export const DEBT_NOT_TRACKED = (id: unknown) =>
  new GraphQLError(`Recurring payment with id '${id}' isn't tracked as a debt`, {
    extensions: { code: 'DEBT_NOT_TRACKED' }
  });

// A field error like BAD_USER_INPUT, as the form shows it against the amount
export const OVERPAYMENT_TOO_LARGE = () =>
  new GraphQLError("That's more than is left to pay", {
    extensions: { code: 'BAD_USER_INPUT', field: 'amount' }
  });

// An overpayment says what the debt owed when it was made. It's changed since, e.g. the same request
// has already gone through.
export const DEBT_BALANCE_CHANGED = () =>
  new GraphQLError("This debt's balance has changed since you opened it. Refresh and try again.", {
    extensions: { code: 'DEBT_BALANCE_CHANGED' }
  });

// The app asked to pay a date after the payment's next one: what it showed is out of date
export const PAYMENT_DATE_CHANGED = () =>
  new GraphQLError(
    "This payment's dates have changed since you opened it. Refresh and try again.",
    {
      extensions: { code: 'PAYMENT_DATE_CHANGED' }
    }
  );
