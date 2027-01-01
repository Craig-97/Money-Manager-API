import mongoose from 'mongoose';
import { dropOneOffNameIndexes } from '../../../db/mongodb';
import { logger } from '../../../utils/logger';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  GqlBody,
  Variables
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const FIELDS = 'id name amount dueDate type category iconUrl';
const CREATE = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { success oneOffPayment { ${FIELDS} } }
}`;
const UNKNOWN = '507f1f77bcf86cd799439011';

const makePayment = (
  token: string | undefined,
  budgetId: string,
  name: string,
  extra: Variables = {}
) =>
  gql(
    CREATE,
    {
      input: {
        budgetId,
        name,
        amount: 10,
        dueDate: '2030-06-15',
        type: 'EXPENSE',
        category: 'GROCERIES',
        ...extra
      }
    },
    token
  );

const idOf = (body: GqlBody) => body.data.createOneOffPayment.oneOffPayment.id;

describe('createOneOffPayment', () => {
  it('creates a payment and adds it to the budget', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, 'Holiday', { amount: 250.75 });
    expect(body.errors).toBeUndefined();
    const { success, oneOffPayment } = body.data.createOneOffPayment;
    expect(success).toBe(true);
    expect(oneOffPayment).toMatchObject({
      name: 'Holiday',
      amount: 250.75,
      type: 'EXPENSE',
      category: 'GROCERIES'
    });
    // Days are exposed through the Date scalar, as YYYY-MM-DD
    expect(oneOffPayment.dueDate).toBe('2030-06-15');
    const saved = await mongoose.model('OneOffPayment').find({ budget: budgetId });
    expect(saved.map(r => r.id)).toEqual([oneOffPayment.id]);
  });

  it('rejects an enum value outside the schema with a validation error', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, 'Bad', { type: 'NOPE' });
    expect(body.errors).toBeDefined();
    expect(body.data).toBeUndefined();
  });

  it('requires authentication', async () => {
    const { budgetId } = await createUserWithBudget();
    const body = await makePayment(undefined, budgetId, 'x');
    expect(errorCode(body)).toBe('UNAUTHENTICATED');
  });
});

describe('adding a one-off that has already been paid', () => {
  const ADD = `mutation ($input: CreateOneOffPaymentInput!) {
    createOneOffPayment(input: $input) {
      oneOffPayment { id name paidAt balanceChange }
      budget { bankBalance accounts { id name balance } }
    }
  }`;
  const UNPAY = `mutation ($input: MarkPaymentsUnpaidInput!) {
    markPaymentsUnpaid(input: $input) {
      budget { bankBalance }
      changedOneOffPayments { paidAt balanceChange }
    }
  }`;
  const ID = '6580c1f2a1b2c3d4e5f60718';
  // £500.00 in the bank to start with
  const withBudget = async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      `mutation ($input: CreateBudgetInput!) {
        createBudget(input: $input) { budget { id accounts { id name } } }
      }`,
      {
        input: {
          bankBalance: 500,
          monthlyIncome: 1000,
          accounts: [{ key: 'joint', name: 'Joint', kind: 'SPENDING', balance: 80 }]
        }
      },
      token
    );
    const { id, accounts } = body.data.createBudget.budget;
    const joint = accounts.find((account: { name: string }) => account.name === 'Joint').id;
    return { token, budgetId: id as string, joint: joint as string };
  };
  const add = (token: string | undefined, budgetId: string, extra: Variables = {}) =>
    gql(
      ADD,
      {
        input: {
          budgetId,
          name: 'Tesco',
          amount: 42.5,
          dueDate: '2026-01-15',
          type: 'EXPENSE',
          category: 'GROCERIES',
          paid: true,
          ...extra
        }
      },
      token
    );
  const balancesIn = (body: GqlBody) =>
    Object.fromEntries(
      body.data.createOneOffPayment.budget.accounts.map(
        ({ name, balance }: { name: string; balance: number }) => [name, balance]
      )
    );
  const records = () => mongoose.model('PaymentRecord').find().lean();

  it('takes it off the balance and records it on the day it was paid', async () => {
    const { token, budgetId } = await withBudget();
    const body = await add(token, budgetId);

    expect(body.errors).toBeUndefined();
    const { oneOffPayment, budget } = body.data.createOneOffPayment;
    expect(oneOffPayment.paidAt).toBeTruthy();
    expect(oneOffPayment.balanceChange).toBe(-42.5);
    expect(budget.bankBalance).toBe(537.5);
    expect(balancesIn(body)).toEqual({ 'Current account': 457.5, Joint: 80 });
    expect(await records()).toMatchObject([
      { kind: 'PAID', balanceChange: -42.5, open: true, dates: [new Date('2026-01-15')] }
    ]);
  });

  it('adds money in, on the account it names', async () => {
    const { token, budgetId, joint } = await withBudget();
    const body = await add(token, budgetId, { type: 'INCOME', category: 'INCOME', account: joint });

    expect(balancesIn(body)).toEqual({ 'Current account': 500, Joint: 122.5 });
  });

  it('leaves a balance that already allows for it alone, and so does undoing it', async () => {
    const { token, budgetId } = await withBudget();
    const body = await add(token, budgetId, { changeBalance: false });
    const { oneOffPayment, budget } = body.data.createOneOffPayment;
    expect(oneOffPayment).toMatchObject({ paidAt: expect.any(String), balanceChange: 0 });
    expect(budget.bankBalance).toBe(580);

    const undone = await gql(
      UNPAY,
      { input: { budgetId, recurringPayments: [], oneOffPaymentIds: [oneOffPayment.id] } },
      token
    );
    expect(undone.data.markPaymentsUnpaid).toEqual({
      budget: { bankBalance: 580 },
      changedOneOffPayments: [{ paidAt: null, balanceChange: null }]
    });
    expect(await records()).toEqual([]);
  });

  it('is put back exactly when undone', async () => {
    const { token, budgetId } = await withBudget();
    const body = await add(token, budgetId);
    const undone = await gql(
      UNPAY,
      {
        input: {
          budgetId,
          recurringPayments: [],
          oneOffPaymentIds: [body.data.createOneOffPayment.oneOffPayment.id]
        }
      },
      token
    );
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(580);
  });

  it('is still to pay, and moves nothing, unless it says it is paid', async () => {
    const { token, budgetId } = await withBudget();
    const body = await add(token, budgetId, { paid: undefined, changeBalance: true });

    expect(body.data.createOneOffPayment.oneOffPayment).toMatchObject({
      paidAt: null,
      balanceChange: null
    });
    expect(body.data.createOneOffPayment.budget.bankBalance).toBe(580);
    expect(await records()).toEqual([]);
  });

  it('lets the same shop be logged twice, each coming off the balance', async () => {
    const { token, budgetId } = await withBudget();
    await add(token, budgetId);
    const body = await add(token, budgetId);

    expect(body.errors).toBeUndefined();
    expect(body.data.createOneOffPayment.budget.bankBalance).toBe(495);
  });

  it('adds and pays it once when a request with an id is sent again', async () => {
    const { token, budgetId } = await withBudget();
    const together = await Promise.all([
      add(token, budgetId, { id: ID }),
      add(token, budgetId, { id: ID })
    ]);
    const after = await add(token, budgetId, { id: ID });

    for (const body of [...together, after]) {
      expect(body.errors).toBeUndefined();
      expect(body.data.createOneOffPayment.oneOffPayment.id).toBe(ID);
    }
    expect(after.data.createOneOffPayment.budget.bankBalance).toBe(537.5);
    expect(await records()).toHaveLength(1);
  });

  it("doesn't give away or change another user's payment with the same id", async () => {
    const owner = await withBudget();
    const other = await withBudget();
    await add(owner.token, owner.budgetId, { id: ID });

    expect(errorCode(await add(other.token, other.budgetId, { id: ID }))).toBe('PAYMENT_NOT_FOUND');
    expect(await records()).toHaveLength(1);
  });

  it('refuses a bad id, a bad amount, no sign-in and another budget, saving nothing', async () => {
    const owner = await withBudget();
    const other = await withBudget();

    expect(errorCode(await add(owner.token, owner.budgetId, { id: 'nope' }))).toBe(
      'BAD_USER_INPUT'
    );
    expect(errorCode(await add(owner.token, owner.budgetId, { amount: -5 }))).toBe(
      'BAD_USER_INPUT'
    );
    expect(errorCode(await add(undefined, owner.budgetId))).toBe('UNAUTHENTICATED');
    expect(errorCode(await add(other.token, owner.budgetId))).toBe('FORBIDDEN');
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(0);
    expect(await records()).toEqual([]);
  });
});

describe('the old unique name indexes', () => {
  it('are dropped when the server connects, so a name can repeat, and the rest are left', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { collection } = mongoose.model('OneOffPayment');
    await collection.createIndex({ name: 1, budget: 1 }, { unique: true });
    await collection.createIndex(
      { budget: 1, name: 1 },
      { unique: true, name: 'budget_name_unique' }
    );
    const names = async () => (await collection.indexes()).map(index => index.name);
    expect(await names()).toEqual(
      expect.arrayContaining(['name_1_budget_1', 'budget_name_unique'])
    );

    await dropOneOffNameIndexes();
    expect(await names()).toEqual(['_id_', 'budget_1']);
    await makePayment(token, budgetId, 'McDonalds');
    expect((await makePayment(token, budgetId, 'McDonalds')).errors).toBeUndefined();
    // Nothing to drop the next time, or in a new database
    await expect(dropOneOffNameIndexes()).resolves.toBeUndefined();
    const error = jest.spyOn(logger, 'error');
    await collection.drop();
    await dropOneOffNameIndexes();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('reading one-off payments', () => {
  it("lists them on the user's budget, sorted by amount", async () => {
    const { token, budgetId } = await createUserWithBudget();
    await makePayment(token, budgetId, 'Big', { amount: 900 });
    await makePayment(token, budgetId, 'Small', { amount: 5 });
    const body = await gql(`query { budget { oneOffPayments { name amount } } }`, undefined, token);
    expect(body.errors).toBeUndefined();
    expect(body.data.budget.oneOffPayments.map((p: { name: string }) => p.name)).toEqual([
      'Small',
      'Big'
    ]);
  });
});

describe('updateOneOffPayment', () => {
  const UPDATE = `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
    updateOneOffPayment(id: $id, input: $input) { success oneOffPayment { ${FIELDS} } }
  }`;

  it('updates provided fields only', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const created = await makePayment(token, budgetId, 'Edit me', { amount: 10 });
    const body = await gql(
      UPDATE,
      { id: idOf(created), input: { amount: 99, category: 'GIFTS' } },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.updateOneOffPayment.oneOffPayment).toMatchObject({
      name: 'Edit me',
      amount: 99,
      category: 'GIFTS',
      type: 'EXPENSE'
    });
  });

  it('saves a logo link, and clears it with null', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const iconUrl = 'https://example.com/tickets.png';
    const created = await makePayment(token, budgetId, 'Concert', { iconUrl });
    expect(created.data.createOneOffPayment.oneOffPayment.iconUrl).toBe(iconUrl);

    const body = await gql(UPDATE, { id: idOf(created), input: { iconUrl: null } }, token);
    expect(body.data.updateOneOffPayment.oneOffPayment.iconUrl).toBeNull();
  });

  it('returns PAYMENT_NOT_FOUND for an unknown id', async () => {
    const { token } = await createUserWithBudget();
    const body = await gql(UPDATE, { id: UNKNOWN, input: { amount: 1 } }, token);
    expect(errorCode(body)).toBe('PAYMENT_NOT_FOUND');
  });

  it('returns PAYMENT_NOT_FOUND for another users payment', async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();
    const created = await makePayment(owner.token, owner.budgetId, 'Private');
    const body = await gql(UPDATE, { id: idOf(created), input: { amount: 1 } }, other.token);
    expect(errorCode(body)).toBe('PAYMENT_NOT_FOUND');
  });
});

describe('batchDeleteOneOffPayments', () => {
  const BATCH = `mutation ($ids: [ID!]!) {
    batchDeleteOneOffPayments(ids: $ids) { success deletedCount ids }
  }`;

  it('deletes payments, pulls them from the budget and returns their ids', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const ids = [];
    for (const name of ['A', 'B', 'C']) {
      ids.push(idOf(await makePayment(token, budgetId, name)));
    }
    const body = await gql(BATCH, { ids: ids.slice(0, 2) }, token);
    expect(body.errors).toBeUndefined();
    expect(body.data.batchDeleteOneOffPayments).toEqual({
      success: true,
      deletedCount: 2,
      ids: ids.slice(0, 2)
    });
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(1);
    const left = await mongoose.model('OneOffPayment').find({ budget: budgetId });
    expect(left.map(r => r.id)).toEqual([ids[2]]);
  });

  it('fails when any payment is missing', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const id = idOf(await makePayment(token, budgetId, 'A'));
    const body = await gql(BATCH, { ids: [id, UNKNOWN] }, token);
    expect(errorCode(body)).toBe('PAYMENTS_NOT_FOUND');
    expect(body.errors?.[0]?.message).toContain(UNKNOWN);
    expect(body.errors?.[0]?.message).not.toMatch(/budget/i);
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(1);
  });

  it('returns FORBIDDEN for another users payments', async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();
    const id = idOf(await makePayment(owner.token, owner.budgetId, 'A'));
    const body = await gql(BATCH, { ids: [id] }, other.token);
    expect(errorCode(body)).toBe('FORBIDDEN');
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(1);
  });
});

describe('changing a one-off that has already been paid', () => {
  const REPLY = 'balanceChange budget { bankBalance accounts { name balance } }';
  const UPDATE = `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
    updateOneOffPayment(id: $id, input: $input) { ${REPLY} oneOffPayment { amount balanceChange paidAccount } }
  }`;
  const DELETE = `mutation ($ids: [ID!]!) {
    batchDeleteOneOffPayments(ids: $ids) { ${REPLY} deletedCount }
  }`;
  const UNPAY = `mutation ($input: MarkPaymentsUnpaidInput!) {
    markPaymentsUnpaid(input: $input) { budget { bankBalance accounts { name balance } } }
  }`;
  const SET_BALANCES = `mutation ($input: UpdateAccountBalancesInput!) {
    updateAccountBalances(input: $input) { success }
  }`;

  // £500.00 where pay lands and £80.00 in Joint, with £42.50 at Tesco logged unless `extra` differs
  const logged = async (extra: Variables = {}) => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const made = await gql(
      `mutation ($input: CreateBudgetInput!) {
        createBudget(input: $input) { budget { id accounts { id name } } }
      }`,
      {
        input: {
          bankBalance: 500,
          monthlyIncome: 1000,
          accounts: [{ key: 'joint', name: 'Joint', kind: 'SPENDING', balance: 80 }]
        }
      },
      token
    );
    const { id: budgetId, accounts } = made.data.createBudget.budget;
    const isJoint = ({ name }: { name: string }) => name === 'Joint';
    const joint: string = accounts.find(isJoint).id;
    const main: string = accounts.find((account: { name: string }) => !isJoint(account)).id;
    const add = async (more: Variables = {}) =>
      idOf(await makePayment(token, budgetId, 'Tesco', { amount: 42.5, paid: true, ...more }));
    const id = await add(extra);
    const typeIn = (accountId: string, balance: number) =>
      gql(SET_BALANCES, { input: { budgetId, balances: [{ accountId, balance }] } }, token);
    const update = async (input: Variables) =>
      (await gql(UPDATE, { id, input }, token)).data.updateOneOffPayment;
    const remove = async (ids = [id]) =>
      (await gql(DELETE, { ids }, token)).data.batchDeleteOneOffPayments;
    const unpay = async () =>
      (
        await gql(
          UNPAY,
          { input: { budgetId, recurringPayments: [], oneOffPaymentIds: [id] } },
          token
        )
      ).data.markPaymentsUnpaid;
    return { token, budgetId, id, main, joint, add, typeIn, update, remove, unpay };
  };
  // [where pay lands, Joint]
  const balances = (reply: GqlBody['data']) => {
    const { accounts } = reply.budget as { accounts: { name: string; balance: number }[] };
    return [
      accounts.find(({ name }) => name !== 'Joint')!.balance,
      accounts.find(({ name }) => name === 'Joint')!.balance
    ];
  };
  const record = async () => (await mongoose.model('PaymentRecord').findOne())!;

  it('corrects the balance by the difference when its amount changes, and undoes to the start', async () => {
    const { update, unpay } = await logged();
    const more = await update({ amount: 50 });
    expect(more).toMatchObject({
      balanceChange: -7.5,
      oneOffPayment: { amount: 50, balanceChange: -50 }
    });
    expect(balances(more)).toEqual([450, 80]);

    const less = await update({ amount: 20.1 });
    expect(less.balanceChange).toBe(29.9);
    expect(balances(less)).toEqual([479.9, 80]);
    expect(balances(await unpay())).toEqual([500, 80]);
  });

  it('turns money out into money in', async () => {
    const { update } = await logged();
    const reply = await update({ type: 'INCOME', category: 'INCOME' });
    expect(reply.balanceChange).toBe(85);
    expect(balances(reply)).toEqual([542.5, 80]);
  });

  it('moves it from one account to another, with a new amount', async () => {
    const { update, unpay, joint } = await logged();
    const reply = await update({ account: joint, amount: 30 });
    expect(reply.balanceChange).toBe(12.5);
    expect(balances(reply)).toEqual([500, 50]);
    expect(String((await record()).account)).toBe(joint);
    expect(balances(await unpay())).toEqual([500, 80]);
  });

  it('moves nothing for its name, date or category, or for naming the account it came off', async () => {
    const { update, main } = await logged();
    const reply = await update({
      name: 'Tesco Extra',
      dueDate: '2030-06-20',
      category: 'GENERAL',
      account: main
    });
    expect(reply.balanceChange).toBe(0);
    expect(balances(reply)).toEqual([457.5, 80]);
    // Its record follows, as payday goes by the record's date
    const { payment, dates } = await record();
    expect(payment.name).toBe('Tesco Extra');
    expect([...dates]).toEqual([new Date('2030-06-20')]);
  });

  it('puts back what it took when deleted, with what else was deleted', async () => {
    const { token, budgetId, id, joint, add, remove } = await logged();
    const second = await add({ account: joint, amount: 10 });
    const refund = await add({ type: 'INCOME', category: 'INCOME', amount: 5 });
    const unpaid = idOf(await makePayment(token, budgetId, 'Later'));

    const reply = await remove([id, second, refund, unpaid]);
    expect(reply).toMatchObject({ deletedCount: 4, balanceChange: 47.5 });
    expect(balances(reply)).toEqual([500, 80]);
    expect(await mongoose.model('PaymentRecord').countDocuments()).toBe(0);
  });

  it('leaves the balance alone when it did when logged', async () => {
    const { update, remove, joint } = await logged({ changeBalance: false });
    const changed = await update({ amount: 60, account: joint });
    expect(changed).toMatchObject({ balanceChange: 0, oneOffPayment: { balanceChange: 0 } });
    expect(balances(changed)).toEqual([500, 80]);
    const removed = await remove();
    expect(removed.balanceChange).toBe(0);
    expect(balances(removed)).toEqual([500, 80]);
  });

  it('leaves a balance typed in since alone, as the bank has it right', async () => {
    const { main, typeIn, update, remove } = await logged();
    await typeIn(main, 440);
    const changed = await update({ amount: 60 });
    expect(changed).toMatchObject({ balanceChange: 0, oneOffPayment: { balanceChange: -60 } });
    expect(balances(changed)).toEqual([440, 80]);
    const removed = await remove();
    expect(removed.balanceChange).toBe(0);
    expect(balances(removed)).toEqual([440, 80]);
  });

  it('corrects only the account that has not been typed in when it moves between two', async () => {
    const { main, joint, typeIn, update } = await logged();
    await typeIn(main, 500);
    const reply = await update({ account: joint });
    expect(reply.balanceChange).toBe(-42.5);
    expect(balances(reply)).toEqual([500, 37.5]);
  });

  it('leaves the other balances alone once the account it was paid from is deleted', async () => {
    const paidFromDeleted = async () => {
      const view = await logged();
      await view.update({ account: view.joint });
      const gone = await gql(
        'mutation ($id: ID!) { deleteAccount(id: $id) { budget { bankBalance } } }',
        { id: view.joint },
        view.token
      );
      expect(gone.data.deleteAccount.budget.bankBalance).toBe(500);
      return view;
    };

    const edited = await (await paidFromDeleted()).update({ amount: 50 });
    expect(edited).toMatchObject({ balanceChange: 0, budget: { bankBalance: 500 } });
    const removed = await (await paidFromDeleted()).remove();
    expect(removed).toMatchObject({ balanceChange: 0, budget: { bankBalance: 500 } });
    const undone = await (await paidFromDeleted()).unpay();
    expect(undone.budget.bankBalance).toBe(500);
  });

  it('corrects the account it came off after where pay lands moves', async () => {
    const { token, main, joint, update, unpay } = await logged();
    await gql(
      'mutation ($id: ID!) { updateAccount(id: $id, input: { paidInto: true }) { success } }',
      { id: joint },
      token
    );
    const reply = await update({ amount: 50 });
    expect(reply.oneOffPayment.paidAccount).toBe(main);
    expect(balances(reply)).toEqual([450, 80]);
    expect(balances(await unpay())).toEqual([500, 80]);
  });

  it('changes nothing for a bad amount, or for someone else', async () => {
    const { token, id, budgetId } = await logged();
    const other = await createUserWithBudget();
    expect(errorCode(await gql(UPDATE, { id, input: { amount: -1 } }, token))).toBeDefined();
    expect(errorCode(await gql(UPDATE, { id, input: { amount: 1 } }, other.token))).toBe(
      'PAYMENT_NOT_FOUND'
    );
    expect(errorCode(await gql(DELETE, { ids: [id] }, other.token))).toBe('FORBIDDEN');
    expect(errorCode(await gql(DELETE, { ids: [id] }))).toBe('UNAUTHENTICATED');
    const account = await mongoose.model('Account').findOne({ budget: budgetId, paidInto: true });
    expect(account.balance).toBe(457.5);
  });

  it('corrects it once each when two edits arrive together', async () => {
    const { token, id, budgetId } = await logged();
    await Promise.all([10, 30].map(amount => gql(UPDATE, { id, input: { amount } }, token)));
    const { amount } = (await mongoose.model('OneOffPayment').findById(id))!;
    const account = await mongoose.model('Account').findOne({ budget: budgetId, paidInto: true });
    expect(account.balance).toBe(500 - amount);
  });
});

describe('one-off reminders', () => {
  const TIMING = `mutation ($input: CreateOneOffPaymentInput!) {
    createOneOffPayment(input: $input) { oneOffPayment { id dueReminder { off days } } }
  }`;
  const UPDATE_TIMING = `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
    updateOneOffPayment(id: $id, input: $input) { oneOffPayment { dueReminder { off days } } }
  }`;
  const input = (budgetId: string, extra: Variables = {}) => ({
    input: {
      budgetId,
      name: 'Birthday',
      amount: 75,
      dueDate: '2030-06-15',
      type: 'EXPENSE',
      category: 'GIFTS',
      ...extra
    }
  });

  it('follows the usual timing unless given its own, which can change', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const created = await gql(TIMING, input(budgetId), token);
    expect(created.data.createOneOffPayment.oneOffPayment.dueReminder).toEqual({
      off: false,
      days: null
    });

    const { id } = created.data.createOneOffPayment.oneOffPayment;
    const updated = await gql(
      UPDATE_TIMING,
      { id, input: { dueReminder: { off: false, days: 3 } } },
      token
    );
    expect(updated.data.updateOneOffPayment.oneOffPayment.dueReminder).toEqual({
      off: false,
      days: 3
    });
  });

  it('rejects days that are not a choice', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      TIMING,
      input(budgetId, { dueReminder: { off: false, days: 5 } }),
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
  });
});
