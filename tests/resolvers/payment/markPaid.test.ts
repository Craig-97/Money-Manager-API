import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  GqlBody
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const FIELDS = 'id name nextDueDate thisCycle { kind }';
const BUDGET = `budget { bankBalance recurringPayments { ${FIELDS} } }`;
const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { ${FIELDS} } }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) {
  markPaymentsPaid(input: $input) { success ${BUDGET} }
}`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) {
  markPaymentsUnpaid(input: $input) { success ${BUDGET} }
}`;

const FIRST = '2030-01-31';
const SECOND = '2030-02-28';

const makePayment = async (token: string, budgetId: string, name: string, extra = {}) => {
  const body = await gql(
    CREATE,
    {
      input: {
        budgetId,
        name,
        amount: 100,
        category: 'BILLS',
        frequency: 'MONTHLY',
        type: 'EXPENSE',
        firstPaymentDate: FIRST,
        ...extra
      }
    },
    token
  );
  return body.data.createRecurringPayment.recurringPayment;
};

const pay = (token: string, budgetId: string, input: Record<string, unknown>) =>
  gql(PAID, { input: { budgetId, oneOffPaymentIds: [], ...input } }, token);
const payDate = (token: string, budgetId: string, id: string, nextDueDate: string) =>
  pay(token, budgetId, { recurringPayments: [{ recurringPaymentId: id, nextDueDate }] });

const bankBalance = (body: GqlBody) => body.data.markPaymentsPaid.budget.bankBalance;
const dueDays = (body: GqlBody) =>
  body.data.markPaymentsPaid.budget.recurringPayments.map((p: { nextDueDate: string }) =>
    new Date(Number(p.nextDueDate)).toISOString().slice(0, 10)
  );

describe('marking a recurring payment paid for a date', () => {
  it('pays the date given and moves on to the next', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await payDate(token, budgetId, id, FIRST);

    expect(body.errors).toBeUndefined();
    expect(bankBalance(body)).toBe(900);
    expect(dueDays(body)).toEqual([SECOND]);
  });

  it('changes nothing when that date has already been paid, however often it is sent', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    await payDate(token, budgetId, id, FIRST);
    const again = await payDate(token, budgetId, id, FIRST);

    expect(again.errors).toBeUndefined();
    expect(bankBalance(again)).toBe(900);
    expect(dueDays(again)).toEqual([SECOND]);
    expect(again.data.markPaymentsPaid.budget.recurringPayments[0].thisCycle).toHaveLength(1);
  });

  it('pays a payment listed twice once', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await pay(token, budgetId, {
      recurringPayments: [
        { recurringPaymentId: id, nextDueDate: FIRST },
        { recurringPaymentId: id, nextDueDate: FIRST }
      ]
    });

    expect(bankBalance(body)).toBe(900);
    expect(dueDays(body)).toEqual([SECOND]);
  });

  it('pays an id listed twice once, from an app that sends no date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await pay(token, budgetId, { recurringPaymentIds: [id, id] });

    expect(bankBalance(body)).toBe(900);
    expect(dueDays(body)).toEqual([SECOND]);
  });

  it('treats an id written in capitals as the same payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await pay(token, budgetId, {
      recurringPayments: [
        { recurringPaymentId: id.toUpperCase(), nextDueDate: FIRST },
        { recurringPaymentId: id, nextDueDate: FIRST }
      ]
    });

    expect(bankBalance(body)).toBe(900);
    expect(dueDays(body)).toEqual([SECOND]);
  });

  it('still pays the next date from an app that sends no date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await pay(token, budgetId, { recurringPaymentIds: [id] });

    expect(bankBalance(body)).toBe(900);
    expect(dueDays(body)).toEqual([SECOND]);
  });

  it("won't pay a later date while the earlier one is unpaid", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await payDate(token, budgetId, id, SECOND);

    expect(errorCode(body)).toBe('PAYMENT_DATE_CHANGED');
    const after = await pay(token, budgetId, { recurringPayments: [] });
    expect(bankBalance(after)).toBe(1000);
  });

  it('can be undone and paid again', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    await payDate(token, budgetId, id, FIRST);
    const undone = await gql(UNPAID, { input: { budgetId, recurringPaymentIds: [id, id] } }, token);
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(1000);

    const again = await payDate(token, budgetId, id, FIRST);
    expect(bankBalance(again)).toBe(900);
  });

  it('rejects an id that is not an id and a date that is not a date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const badId = await pay(token, budgetId, { recurringPaymentIds: ['nope'] });
    expect(errorCode(badId)).toBe('BAD_USER_INPUT');
    const badDate = await payDate(token, budgetId, id, 'tomorrow');
    expect(errorCode(badDate)).toBe('BAD_USER_INPUT');
    const badUnpaid = await gql(
      UNPAID,
      { input: { budgetId, recurringPaymentIds: ['nope'] } },
      token
    );
    expect(errorCode(badUnpaid)).toBe('BAD_USER_INPUT');
  });
});

describe('payments changed at the same moment', () => {
  it('pays once when the same request is sent at the same moment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const bodies = await Promise.all(
      Array.from({ length: 5 }, () => payDate(token, budgetId, id, FIRST))
    );

    expect(bodies.map(body => body.errors)).toEqual(Array(5).fill(undefined));
    const after = await pay(token, budgetId, { recurringPayments: [] });
    expect(bankBalance(after)).toBe(900);
    expect(dueDays(after)).toEqual([SECOND]);
  });

  it('marks different payments paid in parallel without failing', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payments = await Promise.all(
      ['Rent', 'Gym', 'Phone', 'Water'].map(name => makePayment(token, budgetId, name))
    );

    const bodies = await Promise.all(payments.map(({ id }) => payDate(token, budgetId, id, FIRST)));

    expect(bodies.map(body => body.errors)).toEqual(Array(4).fill(undefined));
    const after = await pay(token, budgetId, { recurringPayments: [] });
    expect(bankBalance(after)).toBe(600);
  });
});
