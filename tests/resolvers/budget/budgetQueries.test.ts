import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  createUserWithBudget,
  gql
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

// What the app asks for when it loads the budget
const BUDGET = `query ($id: ID) {
  budget(id: $id) {
    id
    bankBalance
    accounts { id name balance }
    monthlyIncome
    payday { id }
    recurringPayments { id thisCycle { id } }
    oneOffPayments { id }
    notes { id }
    reminderSettings { __typename }
    reminderStates { __typename }
    calendarFeed { token }
  }
}`;

// The calls Mongoose makes to the database while `run` goes, as "collection.method"
const calls = async (run: () => Promise<unknown>) => {
  const made: string[] = [];
  mongoose.set('debug', (collection: string, method: string) => {
    made.push(`${collection}.${method}`);
  });
  try {
    await run();
  } finally {
    mongoose.set('debug', false);
  }
  return made;
};

describe('database calls for loading the budget', () => {
  // The app's own load: no id, so the user's default budget. It was 11 calls: the user, the
  // accounts and the budget were each read twice over.
  it('loads the default budget in 9 calls, reading the user and the accounts once', async () => {
    const { token } = await createUserWithBudget();
    const made = await calls(async () => {
      const body = await gql(BUDGET, {}, token);
      expect(body.errors).toBeUndefined();
      expect(body.data.budget.accounts).toBeDefined();
    });
    expect(made.filter(call => call.startsWith('users.'))).toHaveLength(1);
    expect(made.filter(call => call.startsWith('accounts.'))).toHaveLength(1);
    expect(made.filter(call => call.startsWith('budgets.'))).toHaveLength(1);
    expect(made).toHaveLength(9);
  });

  // The access check used to read the budget to see it was there, and the load read it again
  it('loads a budget by id in 9 calls, reading the budget once', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const made = await calls(async () => {
      const body = await gql(BUDGET, { id: budgetId }, token);
      expect(body.errors).toBeUndefined();
      expect(body.data.budget.id).toBe(budgetId);
    });
    expect(made.filter(call => call.startsWith('budgets.'))).toHaveLength(1);
    expect(made).toHaveLength(9);
  });

  it('still adds up the bank balance from the accounts that count', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      `query ($id: ID) { budget(id: $id) { bankBalance accounts { balance counts } } }`,
      { id: budgetId },
      token
    );
    const { bankBalance, accounts } = body.data.budget;
    const counted = accounts.filter((a: { counts: boolean }) => a.counts);
    expect(counted.length).toBeGreaterThan(0);
    expect(bankBalance).toBe(
      counted.reduce((sum: number, a: { balance: number }) => sum + a.balance, 0)
    );
  });
});
