import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  createUserWithBudget,
  gql,
  payingNext,
  skippingNext,
  undoingLatest
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { id } }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) {
  markPaymentsPaid(input: $input) { budget { bankBalance } }
}`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) {
  markPaymentsUnpaid(input: $input) { budget { bankBalance } }
}`;

// Counts the calls Mongoose makes to the database while `run` goes
const countCalls = async (run: () => Promise<unknown>) => {
  let calls = 0;
  mongoose.set('debug', () => {
    calls += 1;
  });
  try {
    await run();
  } finally {
    mongoose.set('debug', false);
  }
  return calls;
};

const setUp = async (count: number, extra: Record<string, unknown> = {}) => {
  const { token, budgetId } = await createUserWithBudget();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const body = await gql(
      CREATE,
      {
        input: {
          budgetId,
          name: `Payment ${i}`,
          amount: 10,
          category: 'BILLS',
          frequency: 'MONTHLY',
          type: 'EXPENSE',
          firstPaymentDate: '2030-01-31',
          ...extra
        }
      },
      token
    );
    ids.push(body.data.createRecurringPayment.recurringPayment.id);
  }
  return { token, budgetId, ids };
};

describe('database calls for paying and undoing payments', () => {
  it('does not grow with the number of payments marked paid', async () => {
    const counts: number[] = [];
    for (const size of [1, 10, 20]) {
      await clearDatabase();
      const { token, budgetId, ids } = await setUp(size);
      const recurringPayments = await payingNext(ids);
      counts.push(
        await countCalls(async () => {
          const body = await gql(
            PAID,
            { input: { budgetId, recurringPayments, oneOffPaymentIds: [] } },
            token
          );
          expect(body.errors).toBeUndefined();
        })
      );
    }
    // The same number of calls for 1, 10 or 20 payments (the reads after it add a few more)
    expect(counts[1]).toBe(counts[0]);
    expect(counts[2]).toBe(counts[0]);
  });

  it('does not grow with the number of payments marked unpaid', async () => {
    const counts: number[] = [];
    for (const size of [1, 10, 20]) {
      await clearDatabase();
      const { token, budgetId, ids } = await setUp(size);
      await gql(
        PAID,
        { input: { budgetId, recurringPayments: await payingNext(ids), oneOffPaymentIds: [] } },
        token
      );
      const recurringPayments = await undoingLatest(ids);
      counts.push(
        await countCalls(async () => {
          const body = await gql(
            UNPAID,
            { input: { budgetId, recurringPayments, oneOffPaymentIds: [] } },
            token
          );
          expect(body.errors).toBeUndefined();
        })
      );
    }
    expect(counts[1]).toBe(counts[0]);
    expect(counts[2]).toBe(counts[0]);
  });

  it('does not grow when the reply has each payment and its records', async () => {
    const counts: number[] = [];
    for (const size of [1, 10]) {
      await clearDatabase();
      const { token, budgetId, ids } = await setUp(size, { debt: { balance: 5000, apr: 0 } });
      const recurringPayments = await payingNext(ids);
      counts.push(
        await countCalls(async () => {
          const body = await gql(
            `mutation ($input: MarkPaymentsPaidInput!) {
              markPaymentsPaid(input: $input) {
                changedRecurringPayments { id thisCycle { kind } debt { paidOffThisCycle } }
              }
            }`,
            { input: { budgetId, recurringPayments, oneOffPaymentIds: [] } },
            token
          );
          const changed = body.data.markPaymentsPaid.changedRecurringPayments;
          expect(changed).toHaveLength(size);
          for (const payment of changed) {
            expect(payment.thisCycle).toEqual([{ kind: 'PAID' }]);
            expect(payment.debt.paidOffThisCycle).toBe(10);
          }
        })
      );
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it('skips a payment once when it is sent twice with the same date', async () => {
    const { token, budgetId, ids } = await setUp(1);
    const body = await gql(
      `mutation ($input: SkipRecurringPaymentsInput!) {
        skipRecurringPayments(input: $input) {
          budget { recurringPayments { nextDueDate thisCycle { kind dates } } }
        }
      }`,
      { input: { budgetId, recurringPayments: await skippingNext([ids[0], ids[0]]) } },
      token
    );
    const [payment] = body.data.skipRecurringPayments.budget.recurringPayments;
    expect(payment.thisCycle).toHaveLength(1);
    expect(payment.nextDueDate).toBe('2030-02-28');
  });

  it('still finds a payment when its id is sent in capitals', async () => {
    const { token, budgetId, ids } = await setUp(1);
    const body = await gql(
      `mutation ($input: SkipRecurringPaymentsInput!) {
        skipRecurringPayments(input: $input) {
          budget { recurringPayments { nextDueDate } }
        }
      }`,
      {
        input: {
          budgetId,
          recurringPayments: (await skippingNext(ids)).map(sent => ({
            ...sent,
            recurringPaymentId: sent.recurringPaymentId.toUpperCase()
          }))
        }
      },
      token
    );
    expect(body.errors).toBeUndefined();
    const [payment] = body.data.skipRecurringPayments.budget.recurringPayments;
    expect(payment.nextDueDate).toBe('2030-02-28');
  });
});
