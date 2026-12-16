import type { GraphQLFormattedError } from 'graphql';
import { unwrapResolverError } from '@apollo/server/errors';
import { Error as MongooseError } from 'mongoose';
import { logger } from '../../logger';

// Errors the API means to send carry their own code. Anything else is a bug or an outage
const isUnexpected = (formatted: GraphQLFormattedError) => {
  const code = formatted.extensions?.code;
  return !code || code === 'INTERNAL_SERVER_ERROR';
};

// A value the database refused, like an id that isn't one or a field a model requires. The messages
// mongoose writes name models and echo values, so only a field and our own rule messages go out.
const badInputOf = (error: unknown) => {
  if (error instanceof MongooseError.CastError) {
    return { message: 'One of the values sent is not valid', field: error.path };
  }
  if (error instanceof MongooseError.ValidationError) {
    const [first] = Object.values(error.errors);
    const ownRule = first instanceof MongooseError.ValidatorError;
    return {
      message: ownRule ? first.message : 'One of the values sent is not valid',
      field: first?.path
    };
  }
  return null;
};

/*
 * Logs unexpected errors in full and sends the client a plain message instead, so database and
 * library messages (which can name ids and internals) never reach the browser. Errors with their
 * own code, like USER_EXISTS or BAD_USER_INPUT, pass through untouched.
 */
export const formatError = (
  formatted: GraphQLFormattedError,
  error: unknown
): GraphQLFormattedError => {
  if (!isUnexpected(formatted)) return formatted;

  // Bad input that got past the input checks is the caller's mistake, not an outage
  const badInput = badInputOf(unwrapResolverError(error));
  if (badInput) {
    logger.warn({ err: unwrapResolverError(error), path: formatted.path }, 'Invalid input');
    return {
      message: badInput.message,
      locations: formatted.locations,
      path: formatted.path,
      extensions: { code: 'BAD_USER_INPUT', field: badInput.field }
    };
  }

  logger.error({ err: unwrapResolverError(error), path: formatted.path }, 'Unexpected error');
  return {
    message: 'Something went wrong. Please try again.',
    locations: formatted.locations,
    path: formatted.path,
    extensions: { code: 'INTERNAL_SERVER_ERROR' }
  };
};
