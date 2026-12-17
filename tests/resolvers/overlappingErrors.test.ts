import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const ACCOUNT = 'id name kind balance counts paidInto';
const BUDGET = `budget { bankBalance accounts { ${ACCOUNT} } }`;
const QUERY = `query { ${BUDGET} }`;
const REGISTER = `mutation ($input: RegisterInput!) {
  registerAndLogin(input: $input) { token user { id email } }
}`;
const CREATE_BUDGET = `mutation ($input: CreateBudgetInput!) {
  createBudget(input: $input) { budget { id } }
}`;
const CREATE_ACCOUNT = `mutation ($input: CreateAccountInput!) {
  createAccount(input: $input) { account { ${ACCOUNT} } ${BUDGET} }
}`;
const DELETE_ACCOUNT = `mutation ($id: ID!) { deleteAccount(id: $id) { success ${BUDGET} } }`;
const BALANCES = `mutation ($input: UpdateAccountBalancesInput!) {
  updateAccountBalances(input: $input) { success ${BUDGET} }
}`;

const balances = async (token: string) => {
  const body = await gql(QUERY, undefined, token);
  expect(body.errors).toBeUndefined();
  return body.data.budget as { bankBalance: number; accounts: { id: string; name: string }[] };
};

// The same request arriving twice at once: the data stays right, and the one that lost to the
// other is told what it would have been if it had arrived second, not that something went wrong
describe('the same request arriving more than once at once', () => {
  it('tells the second of two sign-ups for one email that it exists', async () => {
    const input = {
      email: 'twice@example.com',
      password: 'Password123!',
      firstName: 'A',
      surname: 'B'
    };
    const results = await Promise.all([gql(REGISTER, { input }), gql(REGISTER, { input })]);

    expect(results.filter(body => body.errors === undefined)).toHaveLength(1);
    expect(results.map(errorCode).filter(Boolean)).toEqual(['USER_EXISTS']);
    expect(await mongoose.model('User').countDocuments({ email: input.email })).toBe(1);
  });

  it('tells the second of two budget setups that the budget exists', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const input = { bankBalance: 100, monthlyIncome: 1 };
    const results = await Promise.all([
      gql(CREATE_BUDGET, { input }, token),
      gql(CREATE_BUDGET, { input }, token)
    ]);

    expect(results.filter(body => body.errors === undefined)).toHaveLength(1);
    expect(results.map(errorCode).filter(Boolean)).toEqual(['BUDGET_EXISTS']);
    expect(await mongoose.model('Budget').countDocuments()).toBe(1);
    expect((await balances(token)).accounts).toHaveLength(1);
  });

  it('accepts the same balances sent three times at once', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = (await balances(token)).accounts[0];
    const input = { budgetId, balances: [{ accountId: id, balance: -42.5 }] };
    const results = await Promise.all([
      gql(BALANCES, { input }, token),
      gql(BALANCES, { input }, token),
      gql(BALANCES, { input }, token)
    ]);

    expect(results.map(body => body.errors)).toEqual([undefined, undefined, undefined]);
    expect((await balances(token)).bankBalance).toBe(-42.5);
  });

  it('tells the second of two deletes of one account it is gone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const created = await gql(
      CREATE_ACCOUNT,
      { input: { budgetId, name: 'Joint', kind: 'SPENDING', balance: 300 } },
      token
    );
    const { id } = created.data.createAccount.account;

    const results = await Promise.all([
      gql(DELETE_ACCOUNT, { id }, token),
      gql(DELETE_ACCOUNT, { id }, token)
    ]);

    expect(results.filter(body => body.errors === undefined)).toHaveLength(1);
    expect(results.map(errorCode).filter(Boolean)).toEqual(['ACCOUNT_NOT_FOUND']);
    const budget = await balances(token);
    expect(budget.accounts.map(account => account.name)).toEqual(['Current account']);
    expect(budget.bankBalance).toBe(1000);
  });
});
