import { getIntrospectionQuery } from 'graphql';
import { MAX_DEPTH, MAX_FIELDS, MAX_ROOT_FIELDS } from '../../middleware/queryLimits';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gqlRaw,
  createUserWithBudget
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const messages = (body: { errors?: { message: string }[] }) =>
  (body.errors ?? []).map(error => error.message).join(' | ');

describe('query limits', () => {
  it('refuses a request that calls the same root field 200 times under aliases', async () => {
    const { token } = await createUserWithBudget();
    const aliases = Array.from({ length: 200 }, (_, i) => `b${i}: budget { id }`).join(' ');

    const res = await gqlRaw(`{ ${aliases} }`, undefined, token);

    expect(res.status).toBe(400);
    // Refused here, or earlier by the rate limiter's own count of operations
    expect(['GRAPHQL_VALIDATION_FAILED', 'BAD_REQUEST']).toContain(
      res.body.errors[0].extensions.code
    );
    expect(messages(res.body)).toMatch(
      new RegExp(`at most ${MAX_ROOT_FIELDS} (root fields|operations)`)
    );
  });

  it('counts root fields reached through fragments', async () => {
    const { token } = await createUserWithBudget();
    const aliases = Array.from({ length: 200 }, (_, i) => `b${i}: budget { id }`).join(' ');

    const res = await gqlRaw(
      `query { ...Spread ... on Query { ...Spread } } fragment Spread on Query { ${aliases} }`,
      undefined,
      token
    );

    expect(res.status).toBe(400);
    expect(messages(res.body)).toMatch(/root fields|operations/);
  });

  it('allows as many root fields as the limit', async () => {
    const { token } = await createUserWithBudget();
    const aliases = Array.from({ length: MAX_ROOT_FIELDS }, (_, i) => `b${i}: budget { id }`);

    const res = await gqlRaw(`{ ${aliases.join(' ')} }`, undefined, token);

    expect(res.status).toBe(200);
    expect(res.body.errors).toBeUndefined();
  });

  it('refuses fragments that make a request exponentially large, without hanging', async () => {
    const levels = 30;
    const fragments = Array.from(
      { length: levels },
      (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`
    );
    fragments.push(`fragment F${levels} on Query { budget { id } }`);

    const res = await gqlRaw(`{ ...F0 } ${fragments.join(' ')}`);

    expect(res.status).toBe(400);
  });

  it('refuses a field asked for hundreds of times under aliases below the root', async () => {
    const { token } = await createUserWithBudget();
    const aliases = Array.from({ length: 600 }, (_, i) => `p${i}: recurringPayments { id }`);

    const res = await gqlRaw(`{ budget { ${aliases.join(' ')} } }`, undefined, token);

    expect(res.status).toBe(400);
    expect(messages(res.body)).toContain(`at most ${MAX_FIELDS} fields in all`);
  });

  it('refuses deeply nested fields', async () => {
    const depth = MAX_DEPTH + 1;
    // Nesting a field the schema allows to repeat; the query is cut off as soon as it's too deep
    const nested = '{ a '.repeat(depth) + '}'.repeat(depth);

    const res = await gqlRaw(`query ${nested}`);

    expect(res.status).toBe(400);
    expect(messages(res.body)).toContain(`${MAX_DEPTH} levels deep`);
  });

  it("accepts an operation as large as the app's own budget query", async () => {
    const { token } = await createUserWithBudget();
    const query = `
      query Budget { budget { ...BudgetFields } }
      fragment BudgetFields on Budget {
        id bankBalance monthlyIncome cycleStartedOn nonWorkingDay
        accounts { id name balance interest { rate frequency } }
        payday { ...PaydayFields }
        recurringPayments { id name amount debt { balance } }
        oneOffPayments { id name amount }
        notes { id }
      }
      fragment PaydayFields on Payday { id }
    `;

    const res = await gqlRaw(query, undefined, token);

    expect(res.status).toBe(200);
    expect(res.body.data.budget.id).toBeDefined();
  });

  it('accepts the introspection query, however deep it goes', async () => {
    const res = await gqlRaw(getIntrospectionQuery());

    expect(res.status).toBe(200);
    expect(res.body.data.__schema).toBeDefined();
  });

  it('refuses an id list that is too long to delete in one go', async () => {
    const { token } = await createUserWithBudget();
    const ids = Array.from({ length: 501 }, (_, i) => `id${i}`);

    for (const mutation of ['batchDeleteOneOffPayments', 'batchDeleteRecurringPayments']) {
      const res = await gqlRaw(
        `mutation ($ids: [ID!]!) { ${mutation}(ids: $ids) { success } }`,
        { ids },
        token
      );

      expect(res.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
      expect(res.body.errors[0].message).toBe('Send no more than 500 items at once');
    }
  });

  it('refuses over-long lists in the other mutations', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const ids = Array.from({ length: 501 }, (_, i) => `id${i}`);
    const cases: [string, Record<string, unknown>][] = [
      [
        'markPaymentsPaid(input: $input) { success }',
        {
          budgetId,
          recurringPayments: ids.map(id => ({ recurringPaymentId: id, nextDueDate: '2030-01-31' })),
          oneOffPaymentIds: []
        }
      ],
      [
        'markPaymentsUnpaid(input: $input) { success }',
        { budgetId, recurringPaymentIds: ids, oneOffPaymentIds: [] }
      ],
      ['skipRecurringPayments(input: $input) { success }', { budgetId, recurringPaymentIds: ids }]
    ];
    const types = [
      'MarkPaymentsPaidInput',
      'MarkPaymentsUnpaidInput',
      'SkipRecurringPaymentsInput'
    ];

    for (const [i, [field, input]] of cases.entries()) {
      const res = await gqlRaw(`mutation ($input: ${types[i]}!) { ${field} }`, { input }, token);

      expect(res.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
    }
  });

  it('allows a long id list that is within the limit', async () => {
    const { token } = await createUserWithBudget();
    const ids = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(24, '0'));

    const res = await gqlRaw(
      'mutation ($ids: [ID!]!) { batchDeleteOneOffPayments(ids: $ids) { success } }',
      { ids },
      token
    );

    // Past the length check, the ids simply aren't payments
    expect(res.body.errors[0].extensions.code).not.toBe('BAD_USER_INPUT');
  });
});
