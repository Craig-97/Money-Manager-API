import { GraphQLError } from 'graphql';
import mongoose from 'mongoose';
import { formatError } from '../../utils/errors';

const wrap = (original: Error) =>
  new GraphQLError('Unexpected', { originalError: original, path: ['somePayment'] });

const run = (original: Error) => {
  const error = wrap(original);
  return formatError(error.toJSON(), error);
};

describe('formatError', () => {
  it('turns a cast error into BAD_USER_INPUT without echoing the value or model', () => {
    const cast = new mongoose.Error.CastError('ObjectId', 'secret-value', '_id');
    const formatted = run(cast);
    expect(formatted.extensions).toEqual({ code: 'BAD_USER_INPUT', field: '_id' });
    expect(formatted.message).toBe('One of the values sent is not valid');
    expect(JSON.stringify(formatted)).not.toContain('secret-value');
  });

  it('turns a validation error into BAD_USER_INPUT with the rule that failed', () => {
    const invalid = new mongoose.Error.ValidationError();
    invalid.addError(
      'name',
      new mongoose.Error.ValidatorError({
        path: 'name',
        message: 'Name required',
        type: 'required'
      })
    );
    const formatted = run(invalid);
    expect(formatted.extensions).toEqual({ code: 'BAD_USER_INPUT', field: 'name' });
    expect(formatted.message).toBe('Name required');
  });

  it('does not repeat a cast error found inside a validation error', () => {
    const invalid = new mongoose.Error.ValidationError();
    invalid.addError('budget', new mongoose.Error.CastError('ObjectId', 'bad-value', 'budget'));
    const formatted = run(invalid);
    expect(formatted.extensions?.code).toBe('BAD_USER_INPUT');
    expect(formatted.message).toBe('One of the values sent is not valid');
  });

  it('still hides other unexpected errors', () => {
    const formatted = run(new Error('connection to db.internal:27017 lost'));
    expect(formatted.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
    expect(formatted.message).toBe('Something went wrong. Please try again.');
  });
});
