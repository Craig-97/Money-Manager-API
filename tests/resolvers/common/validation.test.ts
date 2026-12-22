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

const REGISTER = `mutation ($input: RegisterInput!) {
  registerAndLogin(input: $input) { user { email firstName surname } }
}`;
const user = { email: 'new@example.com', password: 'Password1', firstName: 'Ann', surname: 'Lee' };

describe('registering', () => {
  it('trims names and email before saving them', async () => {
    const body = await gql(REGISTER, {
      input: { ...user, email: '  new@example.com ', firstName: ' Ann ', surname: 'Lee  ' }
    });
    expect(body.data.registerAndLogin.user).toEqual({
      email: 'new@example.com',
      firstName: 'Ann',
      surname: 'Lee'
    });
  });

  it.each([
    ['an email that is not an email', { email: 'not-an-email' }, 'email'],
    ['an empty first name', { firstName: '   ' }, 'firstName'],
    ['a surname over 50 characters', { surname: 'x'.repeat(51) }, 'surname']
  ])('rejects %s, naming the field', async (_, change, field) => {
    const body = await gql(REGISTER, { input: { ...user, ...change } });
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0].extensions?.field).toBe(field);
  });

  it.each(['short1', 'nonumbers', `${'a'.repeat(72)}1`])(
    'rejects the password %s',
    async password => {
      expect(errorCode(await gql(REGISTER, { input: { ...user, password } }))).toBe(
        'INVALID_PASSWORD'
      );
    }
  );
});

describe('profile changes', () => {
  it('rejects an invalid email when updating details', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      `mutation ($input: UserDetailsInput!) { updateCurrentUser(input: $input) { success } }`,
      { input: { firstName: 'A', surname: 'B', email: 'nope' } },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
  });
});

describe('budgets', () => {
  const CREATE = `mutation ($input: CreateBudgetInput!) { createBudget(input: $input) { success } }`;

  it('rejects a balance over a billion', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(CREATE, { input: { bankBalance: 2e9, monthlyIncome: 1 } }, token);
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0].extensions?.field).toBe('bankBalance');
  });

  it('allows an overdrawn balance', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(CREATE, { input: { bankBalance: -250, monthlyIncome: 1 } }, token);
    expect(body.errors).toBeUndefined();
  });

  it('rejects an amount with more than 2 decimal places', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(CREATE, { input: { bankBalance: 1.005, monthlyIncome: 1 } }, token);
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0].message).toMatch(/2 decimal places/);
    expect(body.errors?.[0].extensions?.field).toBe('bankBalance');
  });

  it('accepts an amount in pence', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(CREATE, { input: { bankBalance: 1.01, monthlyIncome: 1 } }, token);
    expect(body.errors).toBeUndefined();
  });

  it('rejects a negative amount on a payment set up with the budget', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const body = await gql(
      CREATE,
      {
        input: {
          bankBalance: 1,
          monthlyIncome: 1,
          oneOffPayments: [
            {
              name: 'Gift',
              amount: -5,
              dueDate: '2030-01-01',
              type: 'EXPENSE',
              category: 'GENERAL'
            }
          ]
        }
      },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0].extensions?.field).toBe('oneOffPayments.0.amount');
  });

  it('rejects a payday that is not a real date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { success } }`,
      { input: { budgetId, payday: '2030-02-30', paidIntoBalance: 1, leftOver: [] } },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
  });
});

describe('payments and notes', () => {
  it('rejects a one-off payment due on a date that does not exist', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      `mutation ($input: CreateOneOffPaymentInput!) { createOneOffPayment(input: $input) { success } }`,
      {
        input: {
          budgetId,
          name: 'Trip',
          amount: 1,
          dueDate: '2030-13-01',
          type: 'EXPENSE',
          category: 'GENERAL'
        }
      },
      token
    );
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
  });

  it('trims a recurring payment name, and rejects a blank one', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
      createRecurringPayment(input: $input) { recurringPayment { name } }
    }`;
    const input = {
      budgetId,
      amount: 10,
      category: 'BILLS',
      frequency: 'MONTHLY',
      type: 'EXPENSE',
      firstPaymentDate: '2030-01-01'
    };
    const ok = await gql(CREATE, { input: { ...input, name: '  Rent  ' } }, token);
    expect(ok.data.createRecurringPayment.recurringPayment.name).toBe('Rent');
    expect(errorCode(await gql(CREATE, { input: { ...input, name: ' ' } }, token))).toBe(
      'BAD_USER_INPUT'
    );
  });

  it('rejects an empty note and one over 200 characters', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const CREATE = `mutation ($input: CreateNoteInput!) { createNote(input: $input) { success } }`;
    expect(errorCode(await gql(CREATE, { input: { budgetId, body: '  ' } }, token))).toBe(
      'BAD_USER_INPUT'
    );
    expect(
      errorCode(await gql(CREATE, { input: { budgetId, body: 'x'.repeat(201) } }, token))
    ).toBe('BAD_USER_INPUT');
  });
});

describe('ids', () => {
  const NOT_AN_ID = 'not-an-id';
  const calls: [string, string, (budgetId: string) => Record<string, unknown>, string][] = [
    [
      'markPaymentsPaid',
      'MarkPaymentsPaidInput',
      budgetId => ({
        budgetId,
        recurringPayments: [{ recurringPaymentId: NOT_AN_ID, nextDueDate: '2030-01-31' }],
        oneOffPaymentIds: []
      }),
      'recurringPayments.0.recurringPaymentId'
    ],
    [
      'markPaymentsPaid',
      'MarkPaymentsPaidInput',
      budgetId => ({ budgetId, recurringPayments: [], oneOffPaymentIds: [NOT_AN_ID] }),
      'oneOffPaymentIds.0'
    ],
    [
      'markPaymentsUnpaid',
      'MarkPaymentsUnpaidInput',
      budgetId => ({
        budgetId,
        recurringPayments: [{ recurringPaymentId: NOT_AN_ID, recordId: NOT_AN_ID }]
      }),
      'recurringPayments.0.recurringPaymentId'
    ],
    [
      'markPaymentsUnpaid',
      'MarkPaymentsUnpaidInput',
      budgetId => ({
        budgetId,
        recurringPayments: [{ recurringPaymentId: budgetId, recordId: NOT_AN_ID }]
      }),
      'recurringPayments.0.recordId'
    ],
    [
      'skipRecurringPayments',
      'SkipRecurringPaymentsInput',
      budgetId => ({
        budgetId,
        recurringPayments: [{ recurringPaymentId: NOT_AN_ID, nextDueDate: '2030-01-31' }]
      }),
      'recurringPayments.0.recurringPaymentId'
    ],
    [
      'logDebtOverpayment',
      'LogDebtOverpaymentInput',
      budgetId => ({ budgetId, recurringPaymentId: NOT_AN_ID, amount: 5, balance: 5 }),
      'recurringPaymentId'
    ],
    [
      'undoDebtOverpayment',
      'UndoDebtOverpaymentInput',
      budgetId => ({ budgetId, recordId: NOT_AN_ID }),
      'recordId'
    ],
    [
      'assignPaymentAccounts',
      'AssignPaymentAccountsInput',
      budgetId => ({ budgetId, payments: [{ recurringPaymentId: NOT_AN_ID }] }),
      'payments.0.recurringPaymentId'
    ]
  ];

  it.each(calls)(
    'refuses a bad id sent to %s with a clear message',
    async (name, type, input, field) => {
      const { token, budgetId } = await createUserWithBudget();
      const body = await gql(
        `mutation ($input: ${type}!) { ${name}(input: $input) { success } }`,
        { input: input(budgetId) },
        token
      );
      expect(errorCode(body)).toBe('BAD_USER_INPUT');
      expect(body.errors?.[0].message).toBe('That is not a valid id');
      expect(body.errors?.[0].extensions?.field).toBe(field);
    }
  );

  it('still says not found for an id that is well formed but unknown', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`,
      {
        input: {
          budgetId,
          recurringPayments: [
            { recurringPaymentId: '507f1f77bcf86cd799439011', nextDueDate: '2030-01-31' }
          ],
          oneOffPaymentIds: []
        }
      },
      token
    );
    expect(errorCode(body)).toBe('RECURRING_PAYMENT_NOT_FOUND');
  });
});
