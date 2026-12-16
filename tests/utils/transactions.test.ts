import { setupTestApp, teardownTestApp } from '../helpers';
import { withTransaction } from '../../utils/helpers/transactionHelpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);

describe('withTransaction', () => {
  it('says the change clashed when a document changed since it was read', async () => {
    const error = await withTransaction(async () => {
      throw Object.assign(new Error('No matching document'), { name: 'VersionError' });
    }).catch(e => e);

    expect(error.extensions.code).toBe('CHANGED_AT_SAME_TIME');
  });

  it('says the change clashed when saving documents together found one changed', async () => {
    const incomplete = await withTransaction(async () => {
      throw Object.assign(new Error('incomplete'), { name: 'MongooseBulkSaveIncompleteError' });
    }).catch(e => e);
    const writeConflict = await withTransaction(async () => {
      throw Object.assign(new Error('bulk'), { writeErrors: [{ code: 112 }] });
    }).catch(e => e);

    expect(incomplete.extensions.code).toBe('CHANGED_AT_SAME_TIME');
    expect(writeConflict.extensions.code).toBe('CHANGED_AT_SAME_TIME');
  });

  it('passes other errors on as they are', async () => {
    await expect(
      withTransaction(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});
