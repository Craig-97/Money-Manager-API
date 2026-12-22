import {
  owedOn,
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  createUserWithBudget,
  GqlBody,
  Variables,
  skippingNext,
  undoingLatest
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

// What the app asks for on a payment and an account
const RECURRING = `id name amount category frequency type firstPaymentDate lastPaymentDate
  nextDueDate renewalDate dueReminder { off days } renewalReminder { off days }
  thisCycle { id kind dates balanceChange } account paysInto nonWorkingDay iconUrl
  debt { balance startingBalance apr balanceUpdatedAt paidOffThisCycle accrued accruedTo rateEndsOn }`;
const ONE_OFF = `id name amount dueDate type category paidAt account iconUrl dueReminder { off days }`;
const ACCOUNT = `id name kind balance counts paidInto purpose iconUrl balanceUpdatedAt
  interest { rate frequency day nextDate accrued accruedTo added { date amount balanceAfter } }`;

const WHOLE = `budget { id bankBalance accounts { ${ACCOUNT} } recurringPayments { ${RECURRING} }
  oneOffPayments { ${ONE_OFF} } }`;
const CHANGED_RECURRING = `budget { id bankBalance accounts { ${ACCOUNT} } }
  changedRecurringPayments { ${RECURRING} }`;
const CHANGED = `${CHANGED_RECURRING} changedOneOffPayments { ${ONE_OFF} }`;

const mutation = (name: string, input: string, selection: string) =>
  `mutation ($input: ${input}!) { ${name}(input: $input) { ${selection} } }`;

const CREATE_RECURRING = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { id } } }`;
const CREATE_ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { oneOffPayment { id } } }`;

const card = { balance: 500, startingBalance: 500, apr: 20 };

const setup = async (count = 30) => {
  const { token, budgetId } = await createUserWithBudget();
  const recurring: string[] = [];
  for (let i = 0; i < count; i++) {
    const body = await gql(
      CREATE_RECURRING,
      {
        input: {
          budgetId,
          name: `Payment ${i}`,
          amount: 20,
          category: 'BILLS',
          frequency: 'MONTHLY',
          type: 'EXPENSE',
          firstPaymentDate: '2030-01-31',
          ...(i === 0 ? { debt: card } : {})
        }
      },
      token
    );
    recurring.push(body.data.createRecurringPayment.recurringPayment.id);
  }
  const oneOffs: string[] = [];
  for (let i = 0; i < 10; i++) {
    const body = await gql(
      CREATE_ONE_OFF,
      {
        input: {
          budgetId,
          name: `One-off ${i}`,
          amount: 5,
          dueDate: '2030-01-20',
          category: 'BILLS',
          type: 'EXPENSE'
        }
      },
      token
    );
    oneOffs.push(body.data.createOneOffPayment.oneOffPayment.id);
  }
  return { token, budgetId, recurring, oneOffs };
};

type Context = Awaited<ReturnType<typeof setup>>;

const size = (body: GqlBody) => JSON.stringify(body).length;
const byId = <T extends { id: string }>(list: T[]) => new Map(list.map(item => [item.id, item]));

type Run = (token: string, selection: string) => Promise<GqlBody>;

// The same change asked for the whole budget and for just what changed: the payments that changed
// must match what the whole budget says about them, and the reply must be smaller
const compare = async (
  name: string,
  input: string,
  variables: (ctx: Context) => Variables | Promise<Variables>,
  {
    prepare,
    selection = CHANGED
  }: { prepare?: (ctx: Context) => Promise<void>; selection?: string } = {}
) => {
  const ctx = await setup();
  await prepare?.(ctx);
  const sent = await variables(ctx);
  const query = (selection: string) => mutation(name, input, selection);
  const send: Run = (token, selection) => gql(query(selection), { input: sent }, token);
  const changed = await send(ctx.token, selection);
  expect(changed.errors).toBeUndefined();
  // Sending it again changes nothing for a pay, so the whole budget read now is the same state
  const whole = await gql(
    `query { budget { id bankBalance recurringPayments { ${RECURRING} } oneOffPayments { ${ONE_OFF} } } }`,
    undefined,
    ctx.token
  );
  const result = changed.data[name];
  const recurring = byId<{ id: string }>(whole.data.budget.recurringPayments);
  const oneOff = byId<{ id: string }>(whole.data.budget.oneOffPayments);
  for (const payment of result.changedRecurringPayments) {
    expect(payment).toEqual(recurring.get(payment.id));
  }
  for (const payment of result.changedOneOffPayments ?? []) {
    expect(payment).toEqual(oneOff.get(payment.id));
  }
  expect(result.budget.bankBalance).toBe(whole.data.budget.bankBalance);
  return { ctx, result, changedSize: size(changed) };
};

describe('payment changes reply with just the payments they changed', () => {
  it('marking payments paid returns the named recurring and one-off payments', async () => {
    const { result } = await compare(
      'markPaymentsPaid',
      'MarkPaymentsPaidInput',
      ({ budgetId, recurring, oneOffs }) => ({
        budgetId,
        recurringPayments: [{ recurringPaymentId: recurring[0], nextDueDate: '2030-01-31' }],
        oneOffPaymentIds: [oneOffs[0]]
      })
    );

    expect(result.changedRecurringPayments).toHaveLength(1);
    expect(result.changedRecurringPayments[0].thisCycle).toHaveLength(1);
    expect(result.changedRecurringPayments[0].debt.balance).not.toBe(card.balance);
    expect(result.changedOneOffPayments).toHaveLength(1);
    expect(result.changedOneOffPayments[0].paidAt).not.toBeNull();
  });

  it('marking payments unpaid returns them with their dates back', async () => {
    const { result } = await compare(
      'markPaymentsUnpaid',
      'MarkPaymentsUnpaidInput',
      async ({ budgetId, recurring, oneOffs }) => ({
        budgetId,
        recurringPayments: await undoingLatest([recurring[1]]),
        oneOffPaymentIds: [oneOffs[1]]
      }),
      {
        prepare: async ({ token, budgetId, recurring, oneOffs }) => {
          await gql(
            mutation('markPaymentsPaid', 'MarkPaymentsPaidInput', 'success'),
            {
              input: {
                budgetId,
                recurringPayments: [
                  { recurringPaymentId: recurring[1], nextDueDate: '2030-01-31' }
                ],
                oneOffPaymentIds: [oneOffs[1]]
              }
            },
            token
          );
        }
      }
    );

    expect(result.changedRecurringPayments).toHaveLength(1);
    expect(result.changedRecurringPayments[0].thisCycle).toHaveLength(0);
    expect(result.changedOneOffPayments[0].paidAt).toBeNull();
  });

  it('skipping returns the skipped payments', async () => {
    const { result } = await compare(
      'skipRecurringPayments',
      'SkipRecurringPaymentsInput',
      async ({ budgetId, recurring }) => ({
        budgetId,
        recurringPayments: await skippingNext([recurring[2]])
      }),
      { selection: CHANGED_RECURRING }
    );

    expect(result.changedRecurringPayments).toHaveLength(1);
    expect(result.changedRecurringPayments[0].thisCycle[0].kind).toBe('SKIPPED');
  });

  it('overpaying and taking it back return the debt', async () => {
    const { ctx, result } = await compare(
      'logDebtOverpayment',
      'LogDebtOverpaymentInput',
      async ({ budgetId, recurring }) => ({
        budgetId,
        recurringPaymentId: recurring[0],
        amount: 100,
        balance: await owedOn(recurring[0])
      }),
      { selection: CHANGED_RECURRING }
    );
    expect(result.changedRecurringPayments).toHaveLength(1);
    const overpaid = result.changedRecurringPayments[0].debt.balance;

    const undone = await gql(
      mutation('undoDebtOverpayment', 'UndoDebtOverpaymentInput', CHANGED_RECURRING),
      { input: { budgetId: ctx.budgetId, recordId: await recordId(ctx.token, ctx.recurring[0]) } },
      ctx.token
    );
    expect(undone.errors).toBeUndefined();
    expect(undone.data.undoDebtOverpayment.changedRecurringPayments[0].debt.balance).toBe(
      Math.round((overpaid + 100) * 100) / 100
    );
  });

  it('is much smaller than the whole budget for a budget of 40 payments', async () => {
    const ctx = await setup();
    const input = {
      budgetId: ctx.budgetId,
      recurringPayments: [{ recurringPaymentId: ctx.recurring[3], nextDueDate: '2030-01-31' }],
      oneOffPaymentIds: [ctx.oneOffs[3]]
    };
    const query = (selection: string) =>
      mutation('markPaymentsPaid', 'MarkPaymentsPaidInput', selection);
    // Paying the same payment twice changes nothing the second time
    const small = size(await gql(query(CHANGED), { input }, ctx.token));
    const whole = size(await gql(query(WHOLE), { input }, ctx.token));

    expect(small).toBeLessThan(whole / 3);
  });
});

const recordId = async (token: string, id: string) => {
  const year = new Date().getFullYear();
  const body = await gql(
    `query ($id: ID!, $year: Int!) { recurringPayment(id: $id) { history(year: $year) { id kind } } }`,
    { id, year },
    token
  );
  return body.data.recurringPayment.history.find(
    (item: { kind: string }) => item.kind === 'OVERPAYMENT'
  ).id as string;
};
