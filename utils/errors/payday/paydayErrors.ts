import { GraphQLError } from 'graphql';

export const PAYDAY_NOT_FOUND = (id: unknown) =>
  new GraphQLError(`Payday with id '${id}' does not exist`, {
    extensions: { code: 'PAYDAY_NOT_FOUND' }
  });

export const PAYDAY_OVERRIDE_INVALID = (reason: string) =>
  new GraphQLError(reason, { extensions: { code: 'PAYDAY_OVERRIDE_INVALID' } });

// The app asked to start a cycle for a payday that hasn't happened yet
export const PAYDAY_IN_FUTURE = () =>
  new GraphQLError("That payday hasn't happened yet", {
    extensions: { code: 'PAYDAY_IN_FUTURE', field: 'payday' }
  });

// That payday, or a later one, has already been started, perhaps from another tab
export const PAYDAY_ALREADY_STARTED = () =>
  new GraphQLError('This payday was already started. Refresh and try again.', {
    extensions: { code: 'PAYDAY_ALREADY_STARTED', field: 'payday' }
  });
