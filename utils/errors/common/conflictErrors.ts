import { GraphQLError } from 'graphql';

// A change clashed with another made at the same moment, and still did after trying again
export const CHANGED_AT_SAME_TIME = () =>
  new GraphQLError(
    'That was changed at the same moment by something else. Refresh and try again.',
    {
      extensions: { code: 'CHANGED_AT_SAME_TIME' }
    }
  );
