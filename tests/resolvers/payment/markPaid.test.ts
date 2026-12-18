import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  GqlBody,
  undoingLatest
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
const SKIP = `mutation ($input: SkipRecurringPaymentsInput!) {
  skipRecurringPayments(input: $input) { success ${BUDGET} }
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
  body.data.markPaymentsPaid.budget.recurringPayments.map(
    (p: { nextDueDate: string }) => p.nextDueDate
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
    const undone = await gql(
      UNPAID,
      { input: { budgetId, recurringPayments: await undoingLatest([id, id]) } },
      token
    );
    expect(undone.data.markPaymentsUnpaid.budget.bankBalance).toBe(1000);

    const again = await payDate(token, budgetId, id, FIRST);
    expect(bankBalance(again)).toBe(900);
  });

  it('rejects an id that is not an id and a date that is not a date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const badId = await payDate(token, budgetId, 'nope', FIRST);
    expect(errorCode(badId)).toBe('BAD_USER_INPUT');
    const badDate = await payDate(token, budgetId, id, 'tomorrow');
    expect(errorCode(badDate)).toBe('BAD_USER_INPUT');
    const badUnpaid = await gql(
      UNPAID,
      { input: { budgetId, recurringPayments: await undoingLatest(['nope']) } },
      token
    );
    expect(errorCode(badUnpaid)).toBe('BAD_USER_INPUT');
  });
});

describe('skipping a recurring payment from a date', () => {
  const skipDate = (token: string, budgetId: string, id: string, nextDueDate: string) =>
    gql(
      SKIP,
      { input: { budgetId, recurringPayments: [{ recurringPaymentId: id, nextDueDate }] } },
      token
    );
  const skipDays = (body: GqlBody) =>
    body.data.skipRecurringPayments.budget.recurringPayments.map(
      (p: { nextDueDate: string }) => p.nextDueDate
    );

  it('skips the date given and moves on to the next', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await skipDate(token, budgetId, id, FIRST);

    expect(body.errors).toBeUndefined();
    expect(skipDays(body)).toEqual([SECOND]);
  });

  it('changes nothing when that date has already been skipped, however often it is sent', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    await skipDate(token, budgetId, id, FIRST);
    await skipDate(token, budgetId, id, FIRST);
    const body = await skipDate(token, budgetId, id, FIRST);

    expect(body.errors).toBeUndefined();
    expect(skipDays(body)).toEqual([SECOND]);
    expect(body.data.skipRecurringPayments.budget.recurringPayments[0].thisCycle).toEqual([
      { kind: 'SKIPPED' }
    ]);
  });

  it('changes nothing when that date has already been paid', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    await payDate(token, budgetId, id, FIRST);
    const body = await skipDate(token, budgetId, id, FIRST);

    expect(body.errors).toBeUndefined();
    expect(skipDays(body)).toEqual([SECOND]);
    expect(body.data.skipRecurringPayments.budget.recurringPayments[0].thisCycle).toEqual([
      { kind: 'PAID' }
    ]);
  });

  it("won't skip a later date while the earlier one is still to come", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');

    const body = await skipDate(token, budgetId, id, SECOND);

    expect(errorCode(body)).toBe('PAYMENT_DATE_CHANGED');
    const after = await pay(token, budgetId, { recurringPayments: [] });
    expect(dueDays(after)).toEqual([FIRST]);
  });
});

describe('undoing a named pay or skip', () => {
  const undo = (token: string, budgetId: string, id: string, recordId: string) =>
    gql(
      UNPAID,
      { input: { budgetId, recurringPayments: [{ recurringPaymentId: id, recordId }] } },
      token
    );
  const unpaidBalance = (body: GqlBody) => body.data.markPaymentsUnpaid.budget.bankBalance;

  it('undoes only the pay it names, however often it is sent', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');
    await payDate(token, budgetId, id, FIRST);
    await payDate(token, budgetId, id, SECOND);
    const [{ recordId }] = await undoingLatest([id]);

    await undo(token, budgetId, id, recordId);
    const body = await undo(token, budgetId, id, recordId);

    expect(body.errors).toBeUndefined();
    // Only February's £100 back: January stays paid
    expect(unpaidBalance(body)).toBe(900);
    expect(body.data.markPaymentsUnpaid.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: SECOND,
      thisCycle: [{ kind: 'PAID' }]
    });
  });

  it("won't undo an earlier pay once a later one has been made", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await makePayment(token, budgetId, 'Rent');
    await payDate(token, budgetId, id, FIRST);
    const [{ recordId: january }] = await undoingLatest([id]);
    // Another screen pays February after this one read January's pay
    await payDate(token, budgetId, id, SECOND);

    const body = await undo(token, budgetId, id, january);

    expect(errorCode(body)).toBe('PAYMENT_DATE_CHANGED');
    const after = await pay(token, budgetId, { recurringPayments: [] });
    expect(bankBalance(after)).toBe(800);
    expect(dueDays(after)).toEqual(['2030-03-31']);
  });

  it('changes nothing for a record of another payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const rent = await makePayment(token, budgetId, 'Rent');
    const gym = await makePayment(token, budgetId, 'Gym');
    await payDate(token, budgetId, gym.id, FIRST);
    const [{ recordId: gymPay }] = await undoingLatest([gym.id]);

    const body = await undo(token, budgetId, rent.id, gymPay);

    expect(body.errors).toBeUndefined();
    expect(unpaidBalance(body)).toBe(900);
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
