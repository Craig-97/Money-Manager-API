import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  payingNext,
  undoingLatest
} from '../../helpers';
import { gqlWithPaydaysOn } from '../../helpers/today';

jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const ACCOUNT = 'id name kind balance counts paidInto';
const BUDGET = `budget { bankBalance accounts { ${ACCOUNT} history { kind change balanceAfter name } } }`;
const QUERY = `query { ${BUDGET} }`;
const CREATE = `mutation ($input: CreateAccountInput!) {
  createAccount(input: $input) { account { ${ACCOUNT} } ${BUDGET} }
}`;
const UPDATE = `mutation ($id: ID!, $input: UpdateAccountInput!) {
  updateAccount(id: $id, input: $input) { account { ${ACCOUNT} } ${BUDGET} }
}`;
const BALANCES = `mutation ($input: UpdateAccountBalancesInput!) {
  updateAccountBalances(input: $input) { success ${BUDGET} }
}`;
const CREATE_BUDGET = `mutation ($input: CreateBudgetInput!) {
  createBudget(input: $input) { budget { bankBalance accounts { ${ACCOUNT} } } }
}`;
const CREATE_PAYMENT = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { id } }
}`;
const CREATE_ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { oneOffPayment { id } }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) {
  markPaymentsPaid(input: $input) { ${BUDGET} }
}`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) {
  markPaymentsUnpaid(input: $input) { ${BUDGET} }
}`;
const START = `mutation ($input: StartPaydayCycleInput!) {
  startPaydayCycle(input: $input) { ${BUDGET} }
}`;
const OVERPAY = `mutation ($input: LogDebtOverpaymentInput!) {
  logDebtOverpayment(input: $input) { ${BUDGET} }
}`;
const UNDO_OVERPAY = `mutation ($input: UndoDebtOverpaymentInput!) {
  undoDebtOverpayment(input: $input) { ${BUDGET} }
}`;
const CATCH_UP = `mutation ($budgetId: ID!) {
  catchUpInterest(budgetId: $budgetId) { budget { accounts { name balance interest { nextDate added { amount } } } } }
}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const byName = (accounts: any[]): Record<string, any> =>
  Object.fromEntries(accounts.map(account => [account.name, account]));

const accountsOf = async (token: string) => {
  const body = await gql(QUERY, undefined, token);
  expect(body.errors).toBeUndefined();
  return {
    bankBalance: body.data.budget.bankBalance as number,
    ...byName(body.data.budget.accounts)
  } as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};

const addAccount = async (token: string, budgetId: string, extra: Record<string, unknown> = {}) => {
  const body = await gql(
    CREATE,
    { input: { budgetId, name: 'Cash ISA', balance: 500, ...extra } },
    token
  );
  expect(body.errors).toBeUndefined();
  return body.data.createAccount.account;
};

const addPayment = async (token: string, budgetId: string, extra: Record<string, unknown> = {}) => {
  const body = await gql(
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
  );
  expect(body.errors).toBeUndefined();
  return body.data.createRecurringPayment.recurringPayment.id as string;
};

const pay = async (token: string, budgetId: string, ids: string[], oneOffs: string[] = []) =>
  gql(
    PAID,
    { input: { budgetId, recurringPayments: await payingNext(ids), oneOffPaymentIds: oneOffs } },
    token
  );
const unpay = async (token: string, budgetId: string, ids: string[], oneOffs: string[] = []) =>
  gql(
    UNPAID,
    { input: { budgetId, recurringPayments: await undoingLatest(ids), oneOffPaymentIds: oneOffs } },
    token
  );

const setBalance = (token: string, id: string, balance: number) =>
  gql(UPDATE, { id, input: { balance } }, token);

describe('overdrawn balances: entering and editing', () => {
  it('opens a budget already overdrawn', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      CREATE_BUDGET,
      { input: { bankBalance: -250.5, monthlyIncome: 1 } },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.createBudget.budget.bankBalance).toBe(-250.5);
    expect(body.data.createBudget.budget.accounts[0]).toMatchObject({ balance: -250.5 });
  });

  it('adds an account that is overdrawn, and lets it be renamed without touching the balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const joint = await addAccount(token, budgetId, {
      name: 'Joint',
      kind: 'SPENDING',
      balance: -120
    });
    expect(joint.balance).toBe(-120);

    const renamed = await gql(UPDATE, { id: joint.id, input: { name: 'Joint bills' } }, token);
    expect(renamed.errors).toBeUndefined();
    expect(renamed.data.updateAccount.account).toMatchObject({
      name: 'Joint bills',
      balance: -120
    });
    expect(renamed.data.updateAccount.budget.bankBalance).toBe(880);
  });

  it('takes an account into overdraft, and back out, by typing the balance in', async () => {
    const { token } = await createUserWithBudget();
    const { id } = (await accountsOf(token))['Current account'];

    const over = await setBalance(token, id, -75.25);
    expect(over.errors).toBeUndefined();
    expect(over.data.updateAccount.account.balance).toBe(-75.25);
    expect(over.data.updateAccount.budget.bankBalance).toBe(-75.25);

    const back = await setBalance(token, id, 40);
    expect(back.data.updateAccount.budget.bankBalance).toBe(40);

    // The history keeps each change with its sign
    const history = (await accountsOf(token))['Current account'].history;
    expect(history).toEqual([
      { kind: 'BALANCE_SET', change: 115.25, balanceAfter: 40, name: null },
      { kind: 'BALANCE_SET', change: -1075.25, balanceAfter: -75.25, name: null },
      { kind: 'OPENING', change: 1000, balanceAfter: 1000, name: null }
    ]);
  });

  it('sets several balances at once, overdrawn ones included', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const isa = await addAccount(token, budgetId, { counts: true });
    const { 'Current account': current } = await accountsOf(token);

    const body = await gql(
      BALANCES,
      {
        input: {
          budgetId,
          balances: [
            { accountId: current.id, balance: -300 },
            { accountId: isa.id, balance: 120.5 }
          ]
        }
      },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.updateAccountBalances.budget.bankBalance).toBe(-179.5);
  });

  it('counts an overdrawn account that counts against the others in free to spend', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await addAccount(token, budgetId, { name: 'Joint', kind: 'SPENDING', balance: -400 });
    // Savings that don't count are left out, however much is in them
    await addAccount(token, budgetId, { name: 'Pot', balance: 9000 });
    expect((await accountsOf(token)).bankBalance).toBe(600);
  });

  it('keeps the limit a billion either side of zero', async () => {
    const { token } = await createUserWithBudget();
    const { id } = (await accountsOf(token))['Current account'];
    expect((await setBalance(token, id, -1_000_000_000)).errors).toBeUndefined();
    expect(errorCode(await setBalance(token, id, -1_000_000_000.01))).toBe('BAD_USER_INPUT');
    expect((await accountsOf(token))['Current account'].balance).toBe(-1_000_000_000);
  });

  it('rejects an overdrawn balance in a batch as a whole, changing none of them', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { 'Current account': current } = await accountsOf(token);
    const isa = await addAccount(token, budgetId);
    const body = await gql(
      BALANCES,
      {
        input: {
          budgetId,
          balances: [
            { accountId: isa.id, balance: -5 },
            { accountId: current.id, balance: -2e9 }
          ]
        }
      },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    const after = await accountsOf(token);
    expect(after['Current account'].balance).toBe(1000);
    expect(after['Cash ISA'].balance).toBe(500);
  });
});

describe('overdrawn balances: paying', () => {
  it('takes an expense off an account that is already overdrawn, and undoes it exactly', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = (await accountsOf(token))['Current account'];
    await setBalance(token, id, -50);
    const energy = await addPayment(token, budgetId);

    const paid = await pay(token, budgetId, [energy]);
    expect(paid.errors).toBeUndefined();
    expect(paid.data.markPaymentsPaid.budget.bankBalance).toBe(-200);

    const undone = await unpay(token, budgetId, [energy]);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(-50);
  });

  it('lets a payment take a healthy account below zero, then back up when undone', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: 100 } });
    const energy = await addPayment(token, budgetId);

    const paid = await pay(token, budgetId, [energy]);
    expect(paid.errors).toBeUndefined();
    expect(paid.data.markPaymentsPaid.budget.bankBalance).toBe(-50);
    expect(
      byName(paid.data.markPaymentsPaid.budget.accounts)['Current account'].history[0]
    ).toEqual({
      kind: 'PAYMENT',
      change: -150,
      balanceAfter: -50,
      name: 'Energy'
    });

    const undone = await unpay(token, budgetId, [energy]);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(100);
  });

  it('brings an overdrawn account up with income, through zero', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: -100 } });
    const wages = await addPayment(token, budgetId, {
      name: 'Wages',
      type: 'INCOME',
      amount: 400,
      category: 'GENERAL'
    });
    const paid = await pay(token, budgetId, [wages]);
    expect(paid.data.markPaymentsPaid.budget.bankBalance).toBe(300);
    const undone = await unpay(token, budgetId, [wages]);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(-100);
  });

  it('keeps pence exact below zero', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: -10.1 } });
    const first = await addPayment(token, budgetId, { name: 'A', amount: 20.2 });
    const second = await addPayment(token, budgetId, { name: 'B', amount: 0.07 });

    const paid = await pay(token, budgetId, [first, second]);
    expect(paid.errors).toBeUndefined();
    expect(paid.data.markPaymentsPaid.budget.bankBalance).toBe(-30.37);
    const undone = await unpay(token, budgetId, [first, second]);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(-10.1);
  });

  it('pays and undoes a one-off from an overdrawn account', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: -20 } });
    const created = await gql(
      CREATE_ONE_OFF,
      {
        input: {
          budgetId,
          name: 'Repair',
          amount: 80,
          category: 'GENERAL',
          type: 'EXPENSE',
          dueDate: '2030-01-25'
        }
      },
      token
    );
    expect(created.errors).toBeUndefined();
    const id = created.data.createOneOffPayment.oneOffPayment.id;

    const paid = await pay(token, budgetId, [], [id]);
    expect(paid.errors).toBeUndefined();
    expect(paid.data.markPaymentsPaid.budget.bankBalance).toBe(-100);
    const undone = await unpay(token, budgetId, [], [id]);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(-20);
  });

  it('moves money into savings from an overdrawn current account, and back again', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: -30 } });
    const isa = await addAccount(token, budgetId);
    const topUp = await addPayment(token, budgetId, {
      name: 'Top-up',
      amount: 100,
      category: 'SAVINGS',
      paysInto: isa.id
    });

    const paid = await pay(token, budgetId, [topUp]);
    expect(paid.errors).toBeUndefined();
    expect(byName(paid.data.markPaymentsPaid.budget.accounts)).toMatchObject({
      'Current account': { balance: -130 },
      'Cash ISA': { balance: 600 }
    });
    const undone = await unpay(token, budgetId, [topUp]);
    expect(byName(undone.data.markPaymentsUnpaid.budget.accounts)).toMatchObject({
      'Current account': { balance: -30 },
      'Cash ISA': { balance: 500 }
    });
  });

  it('takes an overdrawn savings account lower, and puts a top-up toward zero', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const isa = await addAccount(token, budgetId, { balance: -200 });
    const topUp = await addPayment(token, budgetId, {
      name: 'Top-up',
      amount: 50,
      category: 'SAVINGS',
      paysInto: isa.id
    });
    const paid = await pay(token, budgetId, [topUp]);
    expect(byName(paid.data.markPaymentsPaid.budget.accounts)['Cash ISA'].balance).toBe(-150);
  });

  it('pays a debt overpayment from an overdrawn account, and undoes it', async () => {
    const { token, budgetId } = await createUserWithBudget({ budget: { bankBalance: -10 } });
    const card = await addPayment(token, budgetId, {
      name: 'Card',
      amount: 25,
      category: 'FINANCES',
      debt: { balance: 500, apr: 0 }
    });
    const over = await gql(
      OVERPAY,
      { input: { budgetId, recurringPaymentId: card, amount: 100, balance: 500 } },
      token
    );
    expect(over.errors).toBeUndefined();
    expect(over.data.logDebtOverpayment.budget.bankBalance).toBe(-110);

    const record = await mongoose.model('PaymentRecord').findOne({ recurringPayment: card });
    const undone = await gql(
      UNDO_OVERPAY,
      { input: { budgetId, recordId: String(record?._id) } },
      token
    );
    expect(undone.errors).toBeUndefined();
    expect(undone.data.undoDebtOverpayment.budget.bankBalance).toBe(-10);
  });
});

describe('overdrawn balances: payday', () => {
  it('starts a cycle on a confirmed balance below zero', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gqlWithPaydaysOn(
      START,
      { input: { budgetId, payday: '2030-01-01', paidIntoBalance: -75.5, leftOver: [] } },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.startPaydayCycle.budget.bankBalance).toBe(-75.5);
    expect(body.data.startPaydayCycle.budget.accounts[0].history[0]).toMatchObject({
      change: -1075.5,
      balanceAfter: -75.5
    });
  });

  it('takes overdrawn balances for the other accounts checked at the same time', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const joint = await addAccount(token, budgetId, {
      name: 'Joint',
      kind: 'SPENDING',
      balance: 300
    });
    const body = await gqlWithPaydaysOn(
      START,
      {
        input: {
          budgetId,
          payday: '2030-01-01',
          paidIntoBalance: 2000,
          accountBalances: [{ accountId: joint.id, balance: -42 }],
          leftOver: []
        }
      },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.startPaydayCycle.budget.bankBalance).toBe(1958);
  });

  it('rejects a confirmed balance beyond a billion overdrawn, starting nothing', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gqlWithPaydaysOn(
      START,
      { input: { budgetId, payday: '2030-01-01', paidIntoBalance: -1_000_000_001, leftOver: [] } },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect((await accountsOf(token)).bankBalance).toBe(1000);
  });
});

describe('overdrawn savings', () => {
  it('earns no interest while overdrawn, and the date still moves on', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const isa = await addAccount(token, budgetId, {
      balance: -500,
      interest: { rate: 5, frequency: 'MONTHLY', day: 1 }
    });
    const day = (offset: number) =>
      new Date(
        `${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`
      );
    await mongoose.model('Account').updateOne(
      { _id: isa.id },
      {
        $set: {
          'interest.nextDate': day(-3),
          'interest.accrued': 0,
          'interest.accruedTo': day(-33)
        }
      }
    );

    const body = await gql(CATCH_UP, { budgetId: budgetId }, token);
    expect(body.errors).toBeUndefined();
    const account = byName(body.data.catchUpInterest.budget.accounts)['Cash ISA'];
    expect(account.balance).toBe(-500);
    expect(account.interest.added).toEqual([]);
    // The payment was dealt with, not left due
    expect(Date.parse(account.interest.nextDate)).toBeGreaterThan(Date.now());
  });
});
