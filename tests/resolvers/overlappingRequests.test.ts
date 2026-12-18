import mongoose from 'mongoose';
import * as mailer from '../../utils/email/mailer';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  waitFor,
  payingNext,
  undoingLatest
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const sendEmail = jest.spyOn(mailer, 'sendEmail').mockResolvedValue(undefined);
beforeEach(() => sendEmail.mockClear());

const ACCOUNT = 'id name kind balance counts paidInto';
const BUDGET = `budget { bankBalance accounts { ${ACCOUNT} } }`;
const QUERY = `query { ${BUDGET} }`;
const CREATE_ACCOUNT = `mutation ($input: CreateAccountInput!) {
  createAccount(input: $input) { account { ${ACCOUNT} } ${BUDGET} }
}`;
const UPDATE_ACCOUNT = `mutation ($id: ID!, $input: UpdateAccountInput!) {
  updateAccount(id: $id, input: $input) { account { ${ACCOUNT} } ${BUDGET} }
}`;
const DELETE_ACCOUNT = `mutation ($id: ID!) { deleteAccount(id: $id) { success ${BUDGET} } }`;
const CREATE_PAYMENT = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { id } }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { ${BUDGET} } }`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) { markPaymentsUnpaid(input: $input) { ${BUDGET} } }`;
const REQUEST_RESET = `mutation ($email: String!) { requestPasswordReset(email: $email) { success } }`;
const RESET = `mutation ($token: String!, $password: String!) {
  resetPassword(token: $token, password: $password) { token user { id } }
}`;

const balances = async (token: string) => {
  const body = await gql(QUERY, undefined, token);
  expect(body.errors).toBeUndefined();
  return body.data.budget as {
    bankBalance: number;
    accounts: { id: string; name: string; balance: number; paidInto: boolean }[];
  };
};

const addPayment = async (token: string, budgetId: string, extra: Record<string, unknown> = {}) =>
  (
    await gql(
      CREATE_PAYMENT,
      {
        input: {
          budgetId,
          name: 'Energy',
          amount: 150,
          category: 'BILLS',
          frequency: 'MONTHLY',
          type: 'EXPENSE',
          firstPaymentDate: '2030-01-25',
          ...extra
        }
      },
      token
    )
  ).data.createRecurringPayment.recurringPayment.id as string;

describe('accounts changed at once', () => {
  it('adds every account when several are added together, and counts them all', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const names = ['A', 'B', 'C', 'D'];
    const results = await Promise.all(
      names.map(name =>
        gql(CREATE_ACCOUNT, { input: { budgetId, name, kind: 'SPENDING', balance: 10 } }, token)
      )
    );
    expect(results.map(body => body.errors)).toEqual([undefined, undefined, undefined, undefined]);
    const budget = await balances(token);
    expect(budget.accounts.map(account => account.name).sort()).toEqual([
      'A',
      'B',
      'C',
      'Current account',
      'D'
    ]);
    expect(budget.bankBalance).toBe(1040);
  });

  it('leaves one account that pay lands in when two are made it together', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const input = (name: string) => ({
      budgetId,
      name,
      kind: 'SPENDING',
      balance: 5,
      paidInto: true
    });
    const results = await Promise.all([
      gql(CREATE_ACCOUNT, { input: input('First') }, token),
      gql(CREATE_ACCOUNT, { input: input('Second') }, token)
    ]);

    // Whatever the other said, the budget is never left with two (or none)
    expect(results.some(body => body.errors === undefined)).toBe(true);
    const budget = await balances(token);
    expect(budget.accounts.filter(account => account.paidInto)).toHaveLength(1);
    expect(await mongoose.model('Account').countDocuments({ paidInto: true })).toBe(1);
  });

  it('ends on one of the balances when the same one is typed twice at once', async () => {
    const { token } = await createUserWithBudget();
    const { id } = (await balances(token)).accounts[0];
    await Promise.all([
      gql(UPDATE_ACCOUNT, { id, input: { balance: 111 } }, token),
      gql(UPDATE_ACCOUNT, { id, input: { balance: 222 } }, token)
    ]);
    const after = await balances(token);
    expect([111, 222]).toContain(after.accounts[0].balance);
    expect(after.bankBalance).toBe(after.accounts[0].balance);
  });

  it('tells a repeated delete the account is gone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const created = await gql(
      CREATE_ACCOUNT,
      { input: { budgetId, name: 'Joint', kind: 'SPENDING', balance: 300 } },
      token
    );
    const { id } = created.data.createAccount.account;
    expect((await gql(DELETE_ACCOUNT, { id }, token)).errors).toBeUndefined();
    expect(errorCode(await gql(DELETE_ACCOUNT, { id }, token))).toBe('ACCOUNT_NOT_FOUND');
  });
});

describe('undoing payments more than once', () => {
  it('puts the money back once when an undo is sent twice at the same moment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const energy = await addPayment(token, budgetId);
    await gql(
      PAID,
      { input: { budgetId, recurringPayments: await payingNext([energy]), oneOffPaymentIds: [] } },
      token
    );
    expect((await balances(token)).bankBalance).toBe(850);

    const input = { budgetId, recurringPayments: await undoingLatest([energy]) };
    await Promise.all([gql(UNPAID, { input }, token), gql(UNPAID, { input }, token)]);
    expect((await balances(token)).bankBalance).toBe(1000);
  });

  it('puts the money back once when an undo is sent again afterwards', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const energy = await addPayment(token, budgetId);
    await gql(
      PAID,
      { input: { budgetId, recurringPayments: await payingNext([energy]), oneOffPaymentIds: [] } },
      token
    );

    const input = { budgetId, recurringPayments: await undoingLatest([energy]) };
    await gql(UNPAID, { input }, token);
    await gql(UNPAID, { input }, token);
    expect((await balances(token)).bankBalance).toBe(1000);
  });

  it('does not let a payment and an undo at the same moment both happen', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const energy = await addPayment(token, budgetId);
    const payNext = async () =>
      gql(
        PAID,
        {
          input: { budgetId, recurringPayments: await payingNext([energy]), oneOffPaymentIds: [] }
        },
        token
      );
    await payNext();
    // Two screens that both saw January paid: one pays February, the other undoes January
    const february = await payingNext([energy]);
    const january = await undoingLatest([energy]);
    const bodies = await Promise.all([
      gql(PAID, { input: { budgetId, recurringPayments: february, oneOffPaymentIds: [] } }, token),
      gql(UNPAID, { input: { budgetId, recurringPayments: january } }, token)
    ]);
    // Whichever goes first, the other finds the dates changed under it: February paid on top of
    // January (700), or January undone (1000), never one undone and the other paid
    expect(bodies.filter(body => errorCode(body) === 'PAYMENT_DATE_CHANGED')).toHaveLength(1);
    expect([700, 1000]).toContain((await balances(token)).bankBalance);
  });
});

describe('password reset used twice', () => {
  it('keeps only the last link when several are asked for at the same moment', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    sendEmail.mockClear();
    await Promise.all([1, 2, 3].map(() => gql(REQUEST_RESET, { email })));
    await waitFor(() => sendEmail.mock.calls.length === 3);
    expect(sendEmail).toHaveBeenCalledTimes(3);
    const tokens = sendEmail.mock.calls.map(
      ([mail]) => mail.text.match(/reset-password\?token=([a-f0-9]+)/)![1]
    );
    const valid = await Promise.all(
      tokens.map(async token => {
        const body = await gql(RESET, { token, password: 'Whichever1' });
        return body.errors === undefined;
      })
    );
    // Whichever was stored last works, once; the others are replaced
    expect(valid.filter(Boolean)).toHaveLength(1);
  });
});
