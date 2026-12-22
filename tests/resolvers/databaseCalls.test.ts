import mongoose from 'mongoose';
import {
  clearDatabase,
  createUserWithBudget,
  gql,
  payingNext,
  setupTestApp,
  teardownTestApp
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

/*
 * Each database call takes a round trip to the database, and those in a transaction wait for each
 * other. So an operation on several payments or accounts reads them once and writes them together,
 * rather than making calls for each one.
 */

const payments = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    name: `Payment ${i}`,
    amount: 10,
    category: 'BILLS',
    type: 'EXPENSE',
    frequency: 'MONTHLY',
    firstPaymentDate: '2026-01-15',
    account: 'joint',
    ...(i < count / 2 ? { debt: { balance: 500, apr: 10 } } : {})
  }));

const setup = (count: number) => ({
  accounts: Array.from({ length: count }, (_, i) => ({
    key: i ? `other-${i}` : 'joint',
    name: `Account ${i}`,
    kind: 'SPENDING',
    balance: 100
  })),
  oneOffPayments: Array.from({ length: count }, (_, i) => ({
    name: `One-off ${i}`,
    amount: 5,
    dueDate: '2026-06-01',
    type: 'EXPENSE',
    category: 'GENERAL'
  })),
  recurringPayments: payments(count)
});

/* How many calls the operation makes to the database */
const callsMade = async (operation: () => Promise<{ errors?: unknown }>) => {
  let calls = 0;
  mongoose.set('debug', () => {
    calls += 1;
  });
  try {
    expect((await operation()).errors).toBeUndefined();
  } finally {
    mongoose.set('debug', false);
  }
  return calls;
};

/* The calls each operation makes on a budget with this many payments and accounts */
const callsWith = async (count: number) => {
  const { token } = await createUserWithBudget({ withBudget: false });
  const createBudget = await callsMade(() =>
    gql(
      `mutation ($input: CreateBudgetInput!) { createBudget(input: $input) { success } }`,
      { input: { bankBalance: 1000, monthlyIncome: 2000, ...setup(count) } },
      token
    )
  );
  const { data } = await gql(
    `query { budget { id accounts { id paidInto } recurringPayments { id } } }`,
    undefined,
    token
  );
  const { id: budgetId, accounts, recurringPayments } = data.budget;
  const ids = recurringPayments.map((payment: { id: string }) => payment.id);
  const paidInto = accounts.find((account: { paidInto: boolean }) => account.paidInto);

  const assignPaymentAccounts = await callsMade(() =>
    gql(
      `mutation ($input: AssignPaymentAccountsInput!) { assignPaymentAccounts(input: $input) { success } }`,
      {
        input: {
          budgetId,
          payments: ids.map((id: string) => ({ recurringPaymentId: id, accountId: paidInto.id }))
        }
      },
      token
    )
  );
  const updateAccountBalances = await callsMade(() =>
    gql(
      `mutation ($input: UpdateAccountBalancesInput!) { updateAccountBalances(input: $input) { success } }`,
      {
        input: {
          budgetId,
          balances: accounts.map((account: { id: string }) => ({
            accountId: account.id,
            balance: 250
          }))
        }
      },
      token
    )
  );
  const paying = await payingNext(ids);
  const markPaymentsPaid = await callsMade(() =>
    gql(
      `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`,
      { input: { budgetId, recurringPayments: paying, oneOffPaymentIds: [] } },
      token
    )
  );
  const batchDeleteRecurringPayments = await callsMade(() =>
    gql(
      `mutation ($ids: [ID!]!) { batchDeleteRecurringPayments(ids: $ids) { success } }`,
      { ids },
      token
    )
  );
  return {
    createBudget,
    assignPaymentAccounts,
    updateAccountBalances,
    markPaymentsPaid,
    batchDeleteRecurringPayments
  };
};

it('makes the same number of database calls however many payments and accounts there are', async () => {
  expect(await callsWith(12)).toEqual(await callsWith(2));
});
