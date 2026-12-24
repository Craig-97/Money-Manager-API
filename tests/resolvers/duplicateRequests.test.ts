import mongoose from 'mongoose';
import {
  clearDatabase,
  createUserWithBudget,
  errorCode,
  gql,
  payingNext,
  setupTestApp,
  teardownTestApp,
  undoingLatest,
  type Variables
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

/*
 * The same request sent twice, by a double tap or a retry on a slow connection. What's saved has to
 * be the same as sending it once, whether they arrive together or one after the other.
 */

const monthly = {
  category: 'BILLS',
  type: 'EXPENSE',
  frequency: 'MONTHLY',
  firstPaymentDate: '2030-01-25'
};
const oneOff = { amount: 40, dueDate: '2030-01-20', type: 'EXPENSE', category: 'GENERAL' };
const SETUP = {
  bankBalance: 1000,
  monthlyIncome: 2000,
  accounts: [
    { key: 'joint', name: 'Joint', kind: 'SPENDING', balance: 500 },
    { key: 'isa', name: 'ISA', kind: 'SAVINGS', balance: 50 }
  ],
  oneOffPayments: [
    { ...oneOff, name: 'Tyres' },
    { ...oneOff, name: 'Gift' }
  ],
  recurringPayments: [
    { ...monthly, name: 'Rent', amount: 600, account: 'joint' },
    { ...monthly, name: 'Top up', amount: 25, paysInto: 'isa' },
    { ...monthly, name: 'Card', amount: 50, category: 'FINANCES', debt: { balance: 900, apr: 20 } }
  ]
};

type Request = [query: string, variables: Variables];
const CREATE_BUDGET: Request = [
  `mutation ($input: CreateBudgetInput!) { createBudget(input: $input) { success } }`,
  { input: SETUP }
];

// The ids of what's in the budget, by name
type Ids = Record<string, string>;
interface Budget {
  budgetId: string;
  accounts: Ids;
  recurring: Ids;
  oneOffs: Ids;
}

const setUpBudget = async (token: string): Promise<Budget> => {
  await gql(...CREATE_BUDGET, token);
  const { data } = await gql(
    `query { budget { id accounts { id name } recurringPayments { id name } oneOffPayments { id name } } }`,
    undefined,
    token
  );
  const byName = (items: { id: string; name: string }[]): Ids =>
    Object.fromEntries(items.map(({ id, name }) => [name, id]));
  return {
    budgetId: data.budget.id,
    accounts: byName(data.budget.accounts),
    recurring: byName(data.budget.recurringPayments),
    oneOffs: byName(data.budget.oneOffPayments)
  };
};

const paying = async ({ budgetId, recurring, oneOffs }: Budget): Promise<Request> => [
  `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`,
  {
    input: {
      budgetId,
      recurringPayments: await payingNext(Object.values(recurring)),
      oneOffPaymentIds: [oneOffs.Tyres]
    }
  }
];

// Each action, and the error the second request gets, if it isn't accepted with nothing to change
const ACTIONS: [string, string | null, (token: string) => Request | Promise<Request>][] = [
  ['finishing setup', 'BUDGET_EXISTS', () => CREATE_BUDGET],
  [
    'assigning accounts',
    null,
    async token => {
      const { budgetId, accounts, recurring } = await setUpBudget(token);
      const payments = [recurring.Card, recurring['Top up']].map(id => ({
        recurringPaymentId: id,
        accountId: accounts.Joint
      }));
      return [
        `mutation ($input: AssignPaymentAccountsInput!) { assignPaymentAccounts(input: $input) { success } }`,
        { input: { budgetId, payments } }
      ];
    }
  ],
  [
    'setting several balances',
    null,
    async token => {
      const { budgetId, accounts } = await setUpBudget(token);
      const balances = Object.values(accounts).map(accountId => ({ accountId, balance: 75 }));
      return [
        `mutation ($input: UpdateAccountBalancesInput!) { updateAccountBalances(input: $input) { success } }`,
        { input: { budgetId, balances } }
      ];
    }
  ],
  ['paying', null, async token => paying(await setUpBudget(token))],
  [
    'undoing',
    null,
    async token => {
      const budget = await setUpBudget(token);
      await gql(...(await paying(budget)), token);
      return [
        `mutation ($input: MarkPaymentsUnpaidInput!) { markPaymentsUnpaid(input: $input) { success } }`,
        {
          input: {
            budgetId: budget.budgetId,
            recurringPayments: await undoingLatest(Object.values(budget.recurring)),
            oneOffPaymentIds: [budget.oneOffs.Tyres]
          }
        }
      ];
    }
  ],
  [
    'skipping',
    null,
    async token => {
      const { budgetId, recurring } = await setUpBudget(token);
      return [
        `mutation ($input: SkipRecurringPaymentsInput!) { skipRecurringPayments(input: $input) { success } }`,
        {
          input: { budgetId, recurringPayments: await payingNext([recurring.Rent, recurring.Card]) }
        }
      ];
    }
  ],
  [
    'overpaying a debt',
    'DEBT_BALANCE_CHANGED',
    async token => {
      const { budgetId, recurring } = await setUpBudget(token);
      return [
        `mutation ($input: LogDebtOverpaymentInput!) { logDebtOverpayment(input: $input) { success } }`,
        { input: { budgetId, recurringPaymentId: recurring.Card, amount: 100, balance: 900 } }
      ];
    }
  ],
  [
    'adding an account',
    'ACCOUNT_EXISTS',
    async token => {
      const { budgetId } = await setUpBudget(token);
      return [
        `mutation ($input: CreateAccountInput!) { createAccount(input: $input) { success } }`,
        { input: { budgetId, name: 'Bills', kind: 'SPENDING', balance: 10, paidInto: true } }
      ];
    }
  ],
  [
    'adding a one-off already paid',
    null,
    async token => {
      const { budgetId } = await setUpBudget(token);
      const id = String(new mongoose.Types.ObjectId());
      return [
        `mutation ($input: CreateOneOffPaymentInput!) { createOneOffPayment(input: $input) { success } }`,
        { input: { ...oneOff, budgetId, id, name: 'Tesco', paid: true } }
      ];
    }
  ],
  [
    'editing a one-off payment',
    null,
    async token => {
      const { oneOffs } = await setUpBudget(token);
      return [
        `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) { updateOneOffPayment(id: $id, input: $input) { success } }`,
        { id: oneOffs.Gift, input: { name: 'Present', amount: 55 } }
      ];
    }
  ],
  [
    'deleting recurring payments',
    'RECURRING_PAYMENTS_NOT_FOUND',
    async token => {
      const { recurring } = await setUpBudget(token);
      return [
        `mutation ($ids: [ID!]!) { batchDeleteRecurringPayments(ids: $ids) { success } }`,
        { ids: [recurring.Rent, recurring.Card] }
      ];
    }
  ]
];

/* Everything saved, without what's different each run: ids and times */
const saved = async () => {
  const contents: Record<string, string[]> = {};
  const models = ['Budget', 'Account', 'AccountRecord', 'OneOffPayment', 'RecurringPayment'];
  for (const name of [...models, 'PaymentRecord']) {
    const documents = await mongoose.model(name).find().lean();
    contents[name] = documents
      .map(document =>
        JSON.stringify(document, (key, value) =>
          key === '__v' || /(At|Id)$/.test(key) || mongoose.isObjectIdOrHexString(value)
            ? undefined
            : value
        )
      )
      .sort();
  }
  return contents;
};

describe('the same request sent twice', () => {
  it.each(ACTIONS)('%s saves the same as sending it once', async (_, error, request) => {
    const run = async (send: (once: () => ReturnType<typeof gql>) => Promise<unknown[]>) => {
      await clearDatabase();
      const { token } = await createUserWithBudget({ withBudget: false });
      const [query, variables] = await request(token);
      const codes = await send(() => gql(query, variables, token));
      return { codes, contents: await saved() };
    };

    const once = await run(async send => [errorCode(await send())]);
    const together = await run(async send =>
      (await Promise.all([send(), send()])).map(errorCode).sort()
    );
    const after = await run(async send => [errorCode(await send()), errorCode(await send())]);

    expect(once.codes).toEqual([undefined]);
    // sort() puts undefined last, whichever of the two was accepted
    expect(together.codes).toEqual([error ?? undefined, undefined]);
    expect(after.codes).toEqual([undefined, error ?? undefined]);
    expect(together.contents).toEqual(once.contents);
    expect(after.contents).toEqual(once.contents);
  });
});
