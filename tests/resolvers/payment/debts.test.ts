import mongoose from 'mongoose';
import {
  owedOn,
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  GqlBody,
  Variables,
  debtInterestFrom,
  payingNext,
  undoingLatest
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const DEBT = 'debt { balance startingBalance apr balanceUpdatedAt rateEndsOn }';
const FIELDS = `id name amount type nextDueDate renewalReminder { off days } ${DEBT}`;
const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { ${FIELDS} } }
}`;
const UPDATE = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { recurringPayment { ${FIELDS} } }
}`;
const BUDGET = `budget { bankBalance recurringPayments { ${FIELDS} } }`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { ${BUDGET} } }`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) { markPaymentsUnpaid(input: $input) { ${BUDGET} } }`;
const OVERPAY = `mutation ($input: LogDebtOverpaymentInput!) {
  logDebtOverpayment(input: $input) { success ${BUDGET} }
}`;
const CREATE_BUDGET_DEBT = `mutation ($input: CreateBudgetInput!) {
  createBudget(input: $input) { budget { recurringPayments { ${FIELDS} } } }
}`;

// A £100 monthly payment, due in the future so it can be paid, unless the fields say otherwise
const makePayment = (token: string, budgetId: string, extra: Variables = {}) =>
  gql(
    CREATE,
    {
      input: {
        budgetId,
        name: 'Credit card',
        amount: 100,
        category: 'FINANCES',
        frequency: 'MONTHLY',
        type: 'EXPENSE',
        firstPaymentDate: '2030-01-31',
        ...extra
      }
    },
    token
  );

const created = (body: GqlBody) => body.data.createRecurringPayment.recurringPayment;
const fieldOf = (body: GqlBody) => body.errors?.[0]?.extensions?.field;

const markPaid = async (token: string, budgetId: string, id: string) =>
  gql(
    PAID,
    { input: { budgetId, recurringPayments: await payingNext([id]), oneOffPaymentIds: [] } },
    token
  );
const markUnpaid = async (token: string, budgetId: string, id: string) =>
  gql(UNPAID, { input: { budgetId, recurringPayments: await undoingLatest([id]) } }, token);
const overpay = async (
  token: string,
  budgetId: string,
  recurringPaymentId: string,
  amount: number
) =>
  gql(
    OVERPAY,
    { input: { budgetId, recurringPaymentId, amount, balance: await owedOn(recurringPaymentId) } },
    token
  );

const budgetOf = (body: GqlBody, mutation: string) => body.data[mutation].budget;

// A credit card owing £1,200 at 12% a year
const card = { balance: 1200, apr: 12 };
// Its £12 of interest built up by the payment on 31 Jan
const monthBuiltUp = (id: string) => debtInterestFrom(id, { day: '2030-01-31', accrued: 12 });

describe('tracking a payment as a debt', () => {
  it('stores the debt and dates its balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt: { ...card, startingBalance: 3500 } });

    expect(body.errors).toBeUndefined();
    const { debt } = created(body);
    expect(debt).toMatchObject({ balance: 1200, apr: 12, startingBalance: 3500 });
    expect(Date.parse(debt.balanceUpdatedAt)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('starts from the balance when the starting balance is not given', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt: card });
    expect(created(body).debt.startingBalance).toBe(1200);
  });

  it('starts from the balance when the starting balance is null', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt: { ...card, startingBalance: null } });
    expect(created(body).debt.startingBalance).toBe(1200);
  });

  it('is not a debt unless asked', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId);
    expect(created(body).debt).toBeNull();
  });

  it("won't track income as a debt", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { type: 'INCOME', debt: card });
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe('debt');
  });

  it.each([
    [{ balance: -1, apr: 12 }, 'debt.balance'],
    [{ balance: 100, apr: -1 }, 'debt.apr'],
    [{ balance: 100, apr: 101 }, 'debt.apr'],
    [{ balance: 100, apr: 12, startingBalance: -5 }, 'debt.startingBalance']
  ])('rejects a debt of %o', async (debt, field) => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt });
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe(field);
  });

  it('can be set up alongside the budget', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      CREATE_BUDGET_DEBT,
      {
        input: {
          bankBalance: 1000,
          monthlyIncome: 2000,
          recurringPayments: [
            {
              name: 'Car finance',
              amount: 245,
              category: 'FINANCES',
              frequency: 'MONTHLY',
              type: 'EXPENSE',
              firstPaymentDate: '2030-01-26',
              debt: { balance: 6860, apr: 6.9 }
            }
          ]
        }
      },
      token
    );

    expect(body.errors).toBeUndefined();
    const [payment] = body.data.createBudget.budget.recurringPayments;
    expect(payment.debt).toMatchObject({ balance: 6860, apr: 6.9 });
    expect(payment.debt.balanceUpdatedAt).not.toBeNull();
  });
});

describe('updating a debt', () => {
  const update = (token: string, id: string, input: Variables) => gql(UPDATE, { id, input }, token);
  const updated = (body: GqlBody) => body.data.updateRecurringPayment.recurringPayment;
  const later = () => new Promise(resolve => setTimeout(resolve, 15));

  it('dates a new balance, from a statement say', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await later();

    const body = await update(token, payment.id, { debt: { ...card, balance: 1150 } });

    expect(updated(body).debt.balance).toBe(1150);
    expect(Date.parse(updated(body).debt.balanceUpdatedAt)).toBeGreaterThan(
      Date.parse(payment.debt.balanceUpdatedAt)
    );
  });

  it('keeps the date when only the rate changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await later();

    const body = await update(token, payment.id, { debt: { ...card, apr: 19.9 } });

    expect(updated(body).debt).toMatchObject({
      apr: 19.9,
      balanceUpdatedAt: payment.debt.balanceUpdatedAt
    });
  });

  it('starts tracking an existing payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId));

    const body = await update(token, payment.id, { debt: card });

    expect(updated(body).debt).toMatchObject(card);
  });

  it('stops tracking with null, keeping the payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await update(token, payment.id, { debt: null });

    expect(body.errors).toBeUndefined();
    expect(updated(body)).toMatchObject({ name: 'Credit card', debt: null });
  });

  it("won't turn a debt into income", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await update(token, payment.id, { type: 'INCOME' });

    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe('debt');
  });
});

describe('a debt with no starting balance, from before it was set on creation', () => {
  const legacy = async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await mongoose
      .model('RecurringPayment')
      .updateOne({ _id: payment.id }, { $set: { 'debt.startingBalance': null } });
    return { token, budgetId, id: payment.id as string };
  };

  it('keeps what it owed as its starting point after an overpayment', async () => {
    const { token, budgetId, id } = await legacy();
    const body = await overpay(token, budgetId, id, 50);
    expect(budgetOf(body, 'logDebtOverpayment').recurringPayments[0].debt).toMatchObject({
      balance: 1150,
      startingBalance: 1200
    });
  });

  it('keeps what it owed as its starting point after a payment', async () => {
    const { token, budgetId, id } = await legacy();
    const body = await markPaid(token, budgetId, id);
    expect(budgetOf(body, 'markPaymentsPaid').recurringPayments[0].debt.startingBalance).toBe(1200);
  });

  it('keeps what it owed as its starting point when a new balance is typed in', async () => {
    const { token, id } = await legacy();
    const body = await gql(
      UPDATE,
      { id, input: { debt: { ...card, balance: 1150, startingBalance: null } } },
      token
    );
    expect(body.data.updateRecurringPayment.recurringPayment.debt).toMatchObject({
      balance: 1150,
      startingBalance: 1200
    });
  });
});

describe('when a debt’s rate ends', () => {
  const update = (token: string, id: string, input: Variables) => gql(UPDATE, { id, input }, token);
  const updated = (body: GqlBody) => body.data.updateRecurringPayment.recurringPayment;
  const ends = '2031-03-01';
  const threeMonths = { off: false, days: 90 };
  const usual = { off: false, days: null };

  it('is empty unless set', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt: card });
    expect(created(body).debt.rateEndsOn).toBeNull();
  });

  it('is stored with the debt, with its reminder three months before', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, {
      debt: { ...card, rateEndsOn: ends },
      renewalReminder: threeMonths
    });

    expect(body.errors).toBeUndefined();
    expect(created(body)).toMatchObject({
      debt: { rateEndsOn: ends },
      renewalReminder: threeMonths
    });
  });

  it.each(['2031-02-30', '01/03/2031', 'soon'])('rejects the date %s', async date => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await makePayment(token, budgetId, { debt: { ...card, rateEndsOn: date } });
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe('debt.rateEndsOn');
  });

  it('is set, changed and cleared from an update', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const set = await update(token, payment.id, { debt: { ...card, rateEndsOn: ends } });
    expect(updated(set).debt.rateEndsOn).toBe(ends);

    const cleared = await update(token, payment.id, { debt: { ...card, rateEndsOn: null } });
    expect(updated(cleared).debt.rateEndsOn).toBeNull();
  });

  it('is kept when an update of the debt leaves it out, like a new balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: { ...card, rateEndsOn: ends } })
    );

    const body = await update(token, payment.id, { debt: { ...card, balance: 1100 } });

    expect(updated(body).debt).toMatchObject({ balance: 1100, rateEndsOn: ends });
  });

  it('allows three months before only with a rate end', async () => {
    const { token, budgetId } = await createUserWithBudget();

    const none = await makePayment(token, budgetId, { debt: card, renewalReminder: threeMonths });
    expect(errorCode(none)).toBe('BAD_USER_INPUT');
    expect(fieldOf(none)).toBe('renewalReminder.days');

    const other = await makePayment(token, budgetId, {
      name: 'Phone',
      renewalReminder: threeMonths
    });
    expect(errorCode(other)).toBe('BAD_USER_INPUT');
  });

  it('is checked against the debt already saved when only the reminder changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const withEnd = created(
      await makePayment(token, budgetId, { debt: { ...card, rateEndsOn: ends } })
    );
    const without = created(await makePayment(token, budgetId, { name: 'Loan', debt: card }));

    const ok = await update(token, withEnd.id, { renewalReminder: threeMonths });
    const bad = await update(token, without.id, { renewalReminder: threeMonths });

    expect(updated(ok).renewalReminder).toEqual(threeMonths);
    expect(errorCode(bad)).toBe('BAD_USER_INPUT');
  });

  it('puts the reminder back to the usual timing when the rate end goes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const withReminder = { debt: { ...card, rateEndsOn: ends }, renewalReminder: threeMonths };
    const payment = created(await makePayment(token, budgetId, withReminder));
    const again = created(await makePayment(token, budgetId, { ...withReminder, name: 'Loan' }));

    const cleared = await update(token, payment.id, { debt: { ...card, rateEndsOn: null } });
    const stopped = await update(token, again.id, { debt: null });

    expect(updated(cleared).renewalReminder).toEqual(usual);
    expect(updated(stopped).renewalReminder).toEqual(usual);
  });

  it('can be set up alongside the budget', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      CREATE_BUDGET_DEBT,
      {
        input: {
          bankBalance: 1000,
          monthlyIncome: 2000,
          recurringPayments: [
            {
              name: 'Mortgage',
              amount: 750,
              category: 'FINANCES',
              frequency: 'MONTHLY',
              type: 'EXPENSE',
              firstPaymentDate: '2030-01-26',
              debt: { balance: 148200, apr: 4.29, rateEndsOn: ends }
            }
          ]
        }
      },
      token
    );

    expect(body.errors).toBeUndefined();
    const [payment] = body.data.createBudget.budget.recurringPayments;
    expect(payment.debt.rateEndsOn).toBe(ends);
  });
});

describe('paying a debt', () => {
  it('adds the interest worked out each day up to its date, then takes the payment off', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await debtInterestFrom(payment.id, { day: '2029-12-31' });

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    // £1,200 + 31 days at 12% (£12.23) − £100
    expect(budget.recurringPayments[0].debt.balance).toBe(1112.23);
    expect(budget.bankBalance).toBe(900);
  });

  it('counts each day whatever the payment’s frequency', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, {
        amount: 50,
        frequency: 'WEEKLY',
        debt: { balance: 5200, apr: 10 }
      })
    );
    await debtInterestFrom(payment.id, { day: '2030-01-24' });

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    // £5,200 × 10% ÷ 365 × 7 days = £9.97 interest
    expect(budget.recurringPayments[0].debt.balance).toBe(5159.97);
  });

  it('adds what had built up at an earlier balance, then the days since at the new one', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: { balance: 3650, apr: 10 } })
    );
    // £1 a day had built up for 10 days when £1,825 was paid off, halving it
    await debtInterestFrom(payment.id, { day: '2030-01-21', accrued: 10 });
    await mongoose
      .model('RecurringPayment')
      .updateOne({ _id: payment.id }, { $set: { 'debt.balance': 1825 } });

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    // £10 + 10 days at 50p
    expect(budget.recurringPayments[0].debt.balance).toBe(1825 + 15 - 100);
  });

  it('owes more when the payment is less than the interest', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { amount: 5, debt: card }));
    await monthBuiltUp(payment.id);

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    expect(budget.recurringPayments[0].debt.balance).toBe(1207);
  });

  it('takes only what is left to pay on the last payment, and ends the payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 30, apr: 0 } }));

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    expect(budget.recurringPayments[0].debt.balance).toBe(0);
    expect(budget.bankBalance).toBe(970);
    expect(budget.recurringPayments[0].nextDueDate).toBeNull();
    // Paying again changes nothing
    const again = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');
    expect(again.bankBalance).toBe(970);
  });

  it('takes the interest too on the last payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 30, apr: 12 } }));
    await monthBuiltUp(payment.id);

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    // £30 and £12 of interest, less than the £100 payment
    expect(budget.recurringPayments[0].debt.balance).toBe(0);
    expect(budget.bankBalance).toBe(958);
  });

  it('still takes the full payment when the debt is bigger than it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 100, apr: 0 } }));

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    expect(budget.recurringPayments[0].debt.balance).toBe(0);
    expect(budget.bankBalance).toBe(900);
    expect(budget.recurringPayments[0].nextDueDate).toBeNull();
  });

  it('keeps going while there is still something owed', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 150, apr: 0 } }));

    const budget = budgetOf(await markPaid(token, budgetId, payment.id), 'markPaymentsPaid');

    expect(budget.recurringPayments[0].nextDueDate).not.toBeNull();
  });

  it('puts the debt and bank balance back exactly when undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 60, apr: 0 } }));
    await markPaid(token, budgetId, payment.id);

    const budget = budgetOf(await markUnpaid(token, budgetId, payment.id), 'markPaymentsUnpaid');

    expect(budget.recurringPayments[0].debt.balance).toBe(60);
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0].nextDueDate).not.toBeNull();
  });

  it('puts back the smaller last payment, not the usual amount, when undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: { balance: 30, apr: 0 } }));
    const first = await markPaid(token, budgetId, payment.id);
    const dueDate = budgetOf(first, 'markPaymentsPaid').recurringPayments[0].nextDueDate;
    expect(dueDate).toBeNull();

    const budget = budgetOf(await markUnpaid(token, budgetId, payment.id), 'markPaymentsUnpaid');

    expect(budget.recurringPayments[0].debt.balance).toBe(30);
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0].nextDueDate).not.toBeNull();
  });
});

describe('interest built up on a debt', () => {
  const ACCRUAL = `query { budget { recurringPayments { id debt { balance accrued accruedTo } } } }`;
  const debtOf = async (token: string) =>
    (await gql(ACCRUAL, undefined, token)).data.budget.recurringPayments[0].debt;
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const update = (token: string, id: string, input: Variables) => gql(UPDATE, { id, input }, token);

  it('counts again from the last payment for a balance typed in, which a lender shows after it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: card, firstPaymentDate: '2026-01-15' })
    );
    // Next due on 15 Jan 2030, so the last was 15 Dec 2029
    await mongoose
      .model('RecurringPayment')
      .updateOne({ _id: payment.id }, { $set: { nextDueDate: new Date('2030-01-15T00:00:00Z') } });
    await debtInterestFrom(payment.id, { day: '2026-01-01', accrued: 40 });

    await update(token, payment.id, { debt: { ...card, balance: 1150 } });

    const debt = await debtOf(token);
    expect(debt.accrued).toBe(0);
    expect(debt.accruedTo).toBe('2029-12-15');
  });

  it('counts a new debt from when it’s added, before its first payment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await makePayment(token, budgetId, { debt: card });

    const debt = await debtOf(token);
    expect(debt.accrued).toBe(0);
    expect(debt.accruedTo).toBe(today());
  });

  it('keeps what’s built up when only the rate changes, counted at the old rate first', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: { balance: 3650, apr: 10 } })
    );
    await debtInterestFrom(payment.id, { day: today(), accrued: 7 });

    await update(token, payment.id, { debt: { balance: 3650, apr: 20 } });

    expect(await debtOf(token)).toMatchObject({ accrued: 7, balance: 3650 });
  });

  it('counts a late payment up to its own date, and the days since after it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: card, firstPaymentDate: '2026-08-31' })
    );
    // Due on 31 Oct and still not marked paid
    await mongoose
      .model('RecurringPayment')
      .updateOne({ _id: payment.id }, { $set: { nextDueDate: new Date('2026-10-31T00:00:00Z') } });
    await debtInterestFrom(payment.id, { day: '2026-10-01' });

    await markPaid(token, budgetId, payment.id);

    // £1,200 + 30 days at 12% (£11.84) − £100
    const debt = await debtOf(token);
    expect(debt.balance).toBe(1111.84);
    expect(debt.accruedTo).toBe('2026-10-31');
    expect(debt.accrued).toBe(0);
  });

  it('puts what had built up back when the payment is undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await debtInterestFrom(payment.id, { day: '2030-01-31', accrued: 12 });
    await markPaid(token, budgetId, payment.id);

    await markUnpaid(token, budgetId, payment.id);

    const debt = await debtOf(token);
    expect(debt).toMatchObject({ balance: 1200, accrued: 12 });
    expect(debt.accruedTo).toBe('2030-01-31');
  });

  it('counts what’s built up at the balance before an overpayment', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(
      await makePayment(token, budgetId, { debt: { balance: 3650, apr: 10 } })
    );
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toLocaleDateString('en-CA', {
      timeZone: 'Europe/London'
    });
    await debtInterestFrom(payment.id, { day: tenDaysAgo });

    await overpay(token, budgetId, payment.id, 1825);

    // £1 a day for ten days, at £3,650
    const debt = await debtOf(token);
    expect(debt.accrued).toBeCloseTo(10, 6);
    expect(debt.accruedTo).toBe(today());
  });
});

describe('undoing a payment', () => {
  it('gives back what was paid, even after the amount changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { amount: 20 }));
    await markPaid(token, budgetId, payment.id);
    await gql(UPDATE, { id: payment.id, input: { amount: 30 } }, token);

    const budget = budgetOf(await markUnpaid(token, budgetId, payment.id), 'markPaymentsUnpaid');

    expect(budget.bankBalance).toBe(1000);
  });
});

describe('logDebtOverpayment', () => {
  it('returns the id of the record it made, which takes it back', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await gql(
      `mutation ($input: LogDebtOverpaymentInput!) {
        logDebtOverpayment(input: $input) { recordId }
      }`,
      { input: { budgetId, recurringPaymentId: payment.id, amount: 200, balance: 1200 } },
      token
    );
    const { recordId } = body.data.logDebtOverpayment;
    expect(recordId).toEqual(expect.any(String));

    const undone = await gql(
      `mutation ($input: UndoDebtOverpaymentInput!) {
        undoDebtOverpayment(input: $input) { budget { bankBalance } }
      }`,
      { input: { budgetId, recordId } },
      token
    );
    expect(undone.errors).toBeUndefined();
    expect(undone.data.undoDebtOverpayment.budget.bankBalance).toBe(1000);
  });

  it('takes it off the debt and off the bank balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await overpay(token, budgetId, payment.id, 200);

    expect(body.data.logDebtOverpayment.success).toBe(true);
    const budget = budgetOf(body, 'logDebtOverpayment');
    expect(budget.recurringPayments[0].debt.balance).toBe(1000);
    expect(budget.bankBalance).toBe(800);
  });

  it('pays nothing when the debt has changed since', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    const input = { budgetId, recurringPaymentId: payment.id, amount: 200, balance: 1200 };
    await overpay(token, budgetId, payment.id, 50);

    expect(errorCode(await gql(OVERPAY, { input }, token))).toBe('DEBT_BALANCE_CHANGED');
    expect(await owedOn(payment.id)).toBe(1150);
  });

  it('can clear what is left', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const budget = budgetOf(await overpay(token, budgetId, payment.id, 1200), 'logDebtOverpayment');

    expect(budget.recurringPayments[0].debt.balance).toBe(0);
  });

  it("won't take more than is left to pay", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await overpay(token, budgetId, payment.id, 1200.01);

    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe('amount');
  });

  it.each([0, -10])('needs an amount above £0, not %d', async amount => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));

    const body = await overpay(token, budgetId, payment.id, amount);

    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(fieldOf(body)).toBe('amount');
  });

  it('only works on a payment tracked as a debt', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId));

    const body = await overpay(token, budgetId, payment.id, 50);

    expect(errorCode(body)).toBe('DEBT_NOT_TRACKED');
  });

  it("can't be used on someone else's debt", async () => {
    const owner = await createUserWithBudget();
    const payment = created(await makePayment(owner.token, owner.budgetId, { debt: card }));
    const other = await createUserWithBudget();

    const sameBudget = await overpay(other.token, owner.budgetId, payment.id, 50);
    const ownBudget = await overpay(other.token, other.budgetId, payment.id, 50);

    expect(errorCode(sameBudget)).toBe('FORBIDDEN');
    expect(errorCode(ownBudget)).toBe('RECURRING_PAYMENT_NOT_FOUND');
  });
});

describe('undoing a debt change that is not the latest', () => {
  const UNDO_OVERPAYMENT = `mutation ($input: UndoDebtOverpaymentInput!) {
    undoDebtOverpayment(input: $input) { ${BUDGET} }
  }`;
  const overpaymentId = async () =>
    String((await mongoose.model('PaymentRecord').findOne({ kind: 'OVERPAYMENT' }))!._id);
  const undoOverpayment = async (token: string, budgetId: string) =>
    gql(UNDO_OVERPAYMENT, { input: { budgetId, recordId: await overpaymentId() } }, token);

  it('keeps a payment as it is while an overpayment came after it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await markPaid(token, budgetId, payment.id);
    await overpay(token, budgetId, payment.id, 200);

    const body = await markUnpaid(token, budgetId, payment.id);

    expect(errorCode(body)).toBe('PAYMENT_RECORD_NOT_LATEST');
    const records = await mongoose.model('PaymentRecord').countDocuments({});
    expect(records).toBe(3);
  });

  it('undoes the payment once the overpayment is taken back first', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await markPaid(token, budgetId, payment.id);
    await overpay(token, budgetId, payment.id, 200);

    const first = await undoOverpayment(token, budgetId);
    const second = await markUnpaid(token, budgetId, payment.id);

    expect(first.errors).toBeUndefined();
    expect(second.errors).toBeUndefined();
    expect(budgetOf(second, 'markPaymentsUnpaid').recurringPayments[0].debt.balance).toBe(1200);
  });

  it('keeps an overpayment as it is while a payment came after it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await overpay(token, budgetId, payment.id, 200);
    const paid = await markPaid(token, budgetId, payment.id);

    const body = await undoOverpayment(token, budgetId);

    expect(errorCode(body)).toBe('PAYMENT_RECORD_NOT_LATEST');
    const budget = (await gql(`query { ${BUDGET} }`, undefined, token)).data.budget;
    expect(budget.recurringPayments[0].debt.balance).toBe(
      budgetOf(paid, 'markPaymentsPaid').recurringPayments[0].debt.balance
    );
  });

  it('keeps a payment as it is while a typed balance came after it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await markPaid(token, budgetId, payment.id);
    await gql(UPDATE, { id: payment.id, input: { debt: { balance: 900, apr: 12 } } }, token);

    const body = await markUnpaid(token, budgetId, payment.id);

    expect(errorCode(body)).toBe('PAYMENT_RECORD_NOT_LATEST');
  });

  it('still undoes the latest of two payments', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = created(await makePayment(token, budgetId, { debt: card }));
    await markPaid(token, budgetId, payment.id);
    await markPaid(token, budgetId, payment.id);

    const body = await markUnpaid(token, budgetId, payment.id);

    expect(body.errors).toBeUndefined();
  });
});
