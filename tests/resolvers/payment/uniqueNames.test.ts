import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const CREATE_ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { success }
}`;
const CREATE_RECURRING = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { success }
}`;
const UPDATE_ONE_OFF = `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
  updateOneOffPayment(id: $id, input: $input) { success }
}`;
const UPDATE_RECURRING = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { success }
}`;
const SETUP = `mutation ($input: CreateBudgetInput!) {
  createBudget(input: $input) { success budget { id } }
}`;

const oneOff = (name: string) => ({
  name,
  amount: 10,
  dueDate: '2030-01-01',
  type: 'EXPENSE',
  category: 'GROCERIES'
});
const recurring = (name: string) => ({
  name,
  amount: 10,
  category: 'SUBSCRIPTIONS',
  frequency: 'MONTHLY',
  type: 'EXPENSE',
  firstPaymentDate: '2030-01-01'
});
const makeOneOff = (token: string, budgetId: string, name: string) =>
  gql(CREATE_ONE_OFF, { input: { budgetId, ...oneOff(name) } }, token);
const makeRecurring = (token: string, budgetId: string, name: string) =>
  gql(CREATE_RECURRING, { input: { budgetId, ...recurring(name) } }, token);
const setup = (token: string, payments: object) =>
  gql(SETUP, { input: { bankBalance: 100, monthlyIncome: 1, ...payments } }, token);

const namesIn = async (model: 'OneOffPayment' | 'RecurringPayment') =>
  (await mongoose.model(model).find().sort({ name: 1 })).map(
    (payment: { name: string }) => payment.name
  );

describe('budget setup with the same payment name twice', () => {
  it.each([
    ['two recurring', { recurringPayments: [recurring('Gym'), recurring('Gym')] }],
    ['two one-off', { oneOffPayments: [oneOff('Gym'), oneOff('Gym')] }],
    [
      'a one-off and a recurring',
      { oneOffPayments: [oneOff('Gym')], recurringPayments: [recurring('Gym')] }
    ],
    ['names that differ in case', { recurringPayments: [recurring('Gym'), recurring('GYM')] }],
    [
      'an accent typed two ways',
      { oneOffPayments: [oneOff('Caf\u00e9'), oneOff('Rent'), oneOff('Cafe\u0301')] }
    ]
  ])('refuses %s, saving nothing', async (_, payments) => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await setup(token, payments);

    expect(errorCode(body)).toBe('PAYMENT_EXISTS');
    expect(await mongoose.model('Budget').countDocuments()).toBe(0);
    expect(await mongoose.model('RecurringPayment').countDocuments()).toBe(0);
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(0);
  });

  it('accepts different names', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await setup(token, {
      oneOffPayments: [oneOff('Gym'), oneOff('Cafe')],
      recurringPayments: [recurring('Rent'), recurring('Gym membership'), recurring('Café')]
    });

    expect(body.errors).toBeUndefined();
  });
});

describe('creating a payment with a name in use', () => {
  it('refuses the same name one after the other, ignoring case', async () => {
    const { token, budgetId } = await createUserWithBudget();
    expect((await makeRecurring(token, budgetId, 'Gym')).errors).toBeUndefined();

    expect(errorCode(await makeRecurring(token, budgetId, 'gym'))).toBe('PAYMENT_EXISTS');
    expect(errorCode(await makeOneOff(token, budgetId, 'GYM'))).toBe('PAYMENT_EXISTS');
    expect(await namesIn('RecurringPayment')).toEqual(['Gym']);
  });

  it('refuses a rename to a name in use, ignoring case', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await makeRecurring(token, budgetId, 'Gym');
    await makeOneOff(token, budgetId, 'Holiday');
    const { _id } = (await mongoose.model('OneOffPayment').findOne())!;

    const body = await gql(UPDATE_ONE_OFF, { id: String(_id), input: { name: 'gym' } }, token);
    expect(errorCode(body)).toBe('PAYMENT_EXISTS');
  });

  it.each([
    ['recurring', makeRecurring, 'RecurringPayment'],
    ['one-off', makeOneOff, 'OneOffPayment']
  ] as const)(
    'answers overlapping %s creates of one name with the usual error',
    async (_, make, model) => {
      const { token, budgetId } = await createUserWithBudget();
      const results = await Promise.all([
        make(token, budgetId, 'Gym'),
        make(token, budgetId, 'Gym'),
        make(token, budgetId, 'gym')
      ]);

      expect(results.filter(body => body.errors === undefined)).toHaveLength(1);
      expect(results.map(errorCode).filter(Boolean)).toEqual(['PAYMENT_EXISTS', 'PAYMENT_EXISTS']);
      expect(await mongoose.model(model).countDocuments()).toBe(1);
    }
  );

  it('lets only one of a one-off and a recurring payment have a name when added together', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const results = await Promise.all([
      makeOneOff(token, budgetId, 'Gym'),
      makeRecurring(token, budgetId, 'gym')
    ]);

    expect(results.map(errorCode).filter(Boolean)).toEqual(['PAYMENT_EXISTS']);
    expect([
      ...(await namesIn('OneOffPayment')),
      ...(await namesIn('RecurringPayment'))
    ]).toHaveLength(1);
  });

  it('lets only one of a one-off and a recurring payment be renamed to a name together', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await makeOneOff(token, budgetId, 'Holiday');
    await makeRecurring(token, budgetId, 'Gym');
    const idIn = async (model: string) => String((await mongoose.model(model).findOne())!._id);
    const results = await Promise.all([
      gql(UPDATE_ONE_OFF, { id: await idIn('OneOffPayment'), input: { name: 'Same' } }, token),
      gql(UPDATE_RECURRING, { id: await idIn('RecurringPayment'), input: { name: 'same' } }, token)
    ]);

    expect(results.map(errorCode).filter(Boolean)).toEqual(['PAYMENT_EXISTS']);
  });

  it('lets another budget use the name', async () => {
    const first = await createUserWithBudget();
    const second = await createUserWithBudget();
    await makeRecurring(first.token, first.budgetId, 'Gym');

    expect((await makeRecurring(second.token, second.budgetId, 'Gym')).errors).toBeUndefined();
  });

  // Archiving is a separate change: this is the index letting a dated (archived) payment's name be
  // used again, whichever of the two comes first, while payments in use still can't share one
  it('has the index let a payment in use take the name of an archived one, but only once', async () => {
    const { budgetId } = await createUserWithBudget();
    const payments = mongoose.model('RecurringPayment').collection;
    const budget = new mongoose.Types.ObjectId(budgetId);
    await payments.insertOne({ budget, name: 'Gym', archivedAt: new Date(1) });
    await payments.insertOne({ budget, name: 'gym', archivedAt: new Date(2) });

    await expect(
      payments.insertOne({ budget, name: 'Gym', archivedAt: null })
    ).resolves.toBeTruthy();
    // Payments from before archiving have no date at all
    await expect(payments.insertOne({ budget, name: 'GYM' })).rejects.toMatchObject({
      code: 11000
    });
    await expect(
      payments.insertOne({ budget, name: 'gym', archivedAt: null })
    ).rejects.toMatchObject({
      code: 11000
    });
  });
});
