import { GraphQLError } from 'graphql';

export const PAYMENT_RECORD_NOT_FOUND = (id: unknown) =>
  new GraphQLError(`Payment record with id '${id}' does not exist`, {
    extensions: { code: 'PAYMENT_RECORD_NOT_FOUND' }
  });

// Payday confirmed the bank balance since, so taking it back would make that balance wrong
export const PAYMENT_RECORD_CLOSED = () =>
  new GraphQLError("This is from before the last payday, so it can't be undone", {
    extensions: { code: 'PAYMENT_RECORD_CLOSED' }
  });

// A debt's later changes have to be taken back first: the interest it earned was on their balance
export const PAYMENT_RECORD_NOT_LATEST = () =>
  new GraphQLError('A later change to this debt has to be undone first', {
    extensions: { code: 'PAYMENT_RECORD_NOT_LATEST' }
  });
