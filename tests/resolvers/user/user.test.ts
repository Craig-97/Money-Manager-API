import mongoose from 'mongoose';
import * as mailer from '../../../utils/email/mailer';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  gqlRaw,
  refreshCookieFrom,
  errorCode,
  createUserWithBudget
} from '../../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const sendEmail = jest.spyOn(mailer, 'sendEmail').mockResolvedValue(undefined);
beforeEach(() => sendEmail.mockReset().mockResolvedValue(undefined));

const USER_FIELDS = 'id email firstName surname budget';

describe('registerAndLogin', () => {
  const REGISTER = `mutation ($input: RegisterInput!) { registerAndLogin(input: $input) { user { ${USER_FIELDS} } } }`;

  it('registers a user without a budget', async () => {
    const body = await gql(REGISTER, {
      input: { email: 'second@example.com', password: 'Password1', firstName: 'S', surname: 'U' }
    });
    expect(body.errors).toBeUndefined();
    expect(body.data.registerAndLogin.user.budget).toBeNull();
  });

  it("rejects a budget in the input with a validation error, so nobody can join someone else's", async () => {
    const { budgetId, token } = await createUserWithBudget();
    const body = await gql(REGISTER, {
      input: {
        email: 'x@example.com',
        password: 'Password1',
        firstName: 'S',
        surname: 'U',
        budget: budgetId
      }
    });
    expect(body.errors).toBeDefined();
    expect(body.data).toBeUndefined();
    expect(await mongoose.model('User').countDocuments({ email: 'x@example.com' })).toBe(0);

    const owner = await gql(`query { tokenFindUser { budget } }`, undefined, token);
    expect(owner.data.tokenFindUser.budget).toBe(budgetId);
  });
});

const LOGIN = `mutation ($email: String!, $password: String!) { login(email: $email, password: $password) { token } }`;

describe('updateCurrentUser', () => {
  const UPDATE = `mutation ($input: UserDetailsInput!, $currentPassword: String) {
    updateCurrentUser(input: $input, currentPassword: $currentPassword) { success user { firstName surname email } }
  }`;
  const users = () => mongoose.model('User');

  it('changes the name without a password', async () => {
    const { token, email } = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      { input: { firstName: ' Sam ', surname: 'Jones', email } },
      token
    );

    expect(body.data.updateCurrentUser).toEqual({
      success: true,
      user: { firstName: 'Sam', surname: 'Jones', email }
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('changes the email when the current password is right', async () => {
    const { token, password } = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      {
        input: { firstName: 'Sam', surname: 'Jones', email: 'sam@example.com' },
        currentPassword: password
      },
      token
    );

    expect(body.data.updateCurrentUser.user.email).toBe('sam@example.com');
  });

  it('refuses an email change with no password, and the email stays', async () => {
    const { token, email, user } = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      { input: { firstName: 'A', surname: 'B', email: 'sam@example.com' } },
      token
    );

    expect(errorCode(body)).toBe('CURRENT_PASSWORD_REQUIRED');
    expect(body.errors?.[0].message).toMatch(/refresh/i);
    expect((await users().findById(user.id))?.get('email')).toBe(email);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('refuses an email change with a wrong password, and the email stays', async () => {
    const { token, email, user } = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: 'sam@example.com' },
        currentPassword: 'wrong-password1'
      },
      token
    );

    expect(errorCode(body)).toBe('INVALID_CREDENTIALS');
    expect((await users().findById(user.id))?.get('email')).toBe(email);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('clears outstanding password reset links when the email changes', async () => {
    const { token, password, user } = await createUserWithBudget();
    await users().updateOne(
      { _id: user.id },
      { passwordResetTokenHash: 'abc', passwordResetExpires: new Date(Date.now() + 60_000) }
    );

    await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: 'sam@example.com' },
        currentPassword: password
      },
      token
    );

    const stored = await users().findById(user.id);
    expect(stored?.get('passwordResetTokenHash')).toBeUndefined();
    expect(stored?.get('passwordResetExpires')).toBeUndefined();
  });

  it('signs other devices out when the email changes, but not this one', async () => {
    const { email, password } = await createUserWithBudget();
    const first = await gqlRaw(LOGIN, { email, password });
    const second = await gqlRaw(LOGIN, { email, password });
    const thisDevice = refreshCookieFrom(second) as string;
    const otherDevice = refreshCookieFrom(first) as string;
    const token = second.body.data.login.token;

    await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: 'sam@example.com' },
        currentPassword: password
      },
      token,
      thisDevice
    );

    const REFRESH = `mutation { refreshSession { token } }`;
    expect(errorCode(await gql(REFRESH, undefined, undefined, otherDevice))).toBe(
      'UNAUTHENTICATED'
    );
    expect((await gql(REFRESH, undefined, undefined, thisDevice)).errors).toBeUndefined();
  });

  it('keeps reset links when only the name changes', async () => {
    const { token, email, user } = await createUserWithBudget();
    await users().updateOne({ _id: user.id }, { passwordResetTokenHash: 'abc' });

    await gql(UPDATE, { input: { firstName: 'New', surname: 'Name', email } }, token);

    expect((await users().findById(user.id))?.get('passwordResetTokenHash')).toBe('abc');
  });

  it('emails the old address when the email changes', async () => {
    const { token, password, email } = await createUserWithBudget();

    await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: 'sam@example.com' },
        currentPassword: password
      },
      token
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: email });
    expect(sendEmail.mock.calls[0][0].text).toContain('sam@example.com');
  });

  it('still changes the email when the notice cannot be sent', async () => {
    sendEmail.mockRejectedValue(new Error('smtp down'));
    const { token, password } = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: 'sam@example.com' },
        currentPassword: password
      },
      token
    );

    expect(body.errors).toBeUndefined();
    expect(body.data.updateCurrentUser.user.email).toBe('sam@example.com');
  });

  it('refuses an email someone else uses', async () => {
    const first = await createUserWithBudget();
    const second = await createUserWithBudget();

    const body = await gql(
      UPDATE,
      {
        input: { firstName: 'A', surname: 'B', email: first.email },
        currentPassword: second.password
      },
      second.token
    );

    expect(errorCode(body)).toBe('USER_EXISTS');
  });

  it('needs a session', async () => {
    const body = await gql(UPDATE, { input: { firstName: 'A', surname: 'B', email: 'a@b.com' } });
    expect(errorCode(body)).toBe('UNAUTHENTICATED');
  });
});

describe('changePassword', () => {
  const CHANGE = `mutation ($current: String!, $next: String!) {
    changePassword(currentPassword: $current, newPassword: $next) { success }
  }`;

  it('changes the password when the current one is right', async () => {
    const { token, email, password } = await createUserWithBudget();

    const body = await gql(CHANGE, { current: password, next: 'newpass123' }, token);

    expect(body.data.changePassword.success).toBe(true);
    expect((await gql(LOGIN, { email, password: 'newpass123' })).errors).toBeUndefined();
    expect(errorCode(await gql(LOGIN, { email, password }))).toBe('INVALID_CREDENTIALS');
  });

  it('refuses a wrong current password', async () => {
    const { token } = await createUserWithBudget();
    const body = await gql(CHANGE, { current: 'wrong', next: 'newpass123' }, token);
    expect(errorCode(body)).toBe('INVALID_CREDENTIALS');
  });

  it('refuses a new password that breaks the rules', async () => {
    const { token, password } = await createUserWithBudget();
    const body = await gql(CHANGE, { current: password, next: 'short' }, token);
    expect(errorCode(body)).toBe('INVALID_PASSWORD');
  });

  it('needs a session', async () => {
    const body = await gql(CHANGE, { current: 'Password123!', next: 'newpass123' });
    expect(errorCode(body)).toBe('UNAUTHENTICATED');
  });
});

describe('deleteCurrentUser', () => {
  const DELETE_ME = `mutation ($currentPassword: String) { deleteCurrentUser(currentPassword: $currentPassword) { success } }`;

  it('refuses without a password, and the user stays', async () => {
    const { token, user } = await createUserWithBudget();

    const body = await gql(DELETE_ME, undefined, token);

    expect(errorCode(body)).toBe('CURRENT_PASSWORD_REQUIRED');
    expect(body.errors?.[0].message).toMatch(/refresh/i);
    expect(await mongoose.model('User').countDocuments({ _id: user.id })).toBe(1);
  });

  it('refuses a wrong password, and the user stays', async () => {
    const { token, user } = await createUserWithBudget();

    const body = await gql(DELETE_ME, { currentPassword: 'wrong-password1' }, token);

    expect(errorCode(body)).toBe('INVALID_CREDENTIALS');
    expect(await mongoose.model('User').countDocuments({ _id: user.id })).toBe(1);
  });

  it('deletes the signed-in user only', async () => {
    const { token, email, password } = await createUserWithBudget();
    const other = await createUserWithBudget();

    const body = await gql(DELETE_ME, { currentPassword: password }, token);

    expect(body.data.deleteCurrentUser.success).toBe(true);
    expect(errorCode(await gql(LOGIN, { email, password }))).toBe('USER_EMAIL_NOT_FOUND');
    expect(
      (await gql(LOGIN, { email: other.email, password: other.password })).errors
    ).toBeUndefined();
  });

  it('deletes the budget and everything on it', async () => {
    const { token, user, budgetId, password } = await createUserWithBudget({
      budget: {
        oneOffPayments: [
          { name: 'Gift', amount: 20, dueDate: '2030-01-01', type: 'EXPENSE', category: 'GENERAL' }
        ],
        recurringPayments: [
          {
            name: 'Rent',
            amount: 500,
            category: 'BILLS',
            frequency: 'MONTHLY',
            type: 'EXPENSE',
            firstPaymentDate: '2030-01-01'
          }
        ],
        payday: { frequency: 'MONTHLY', type: 'LAST_DAY' }
      }
    });
    await gql(
      `mutation ($input: CreateNoteInput!) { createNote(input: $input) { success } }`,
      { input: { budgetId, body: 'bye' } },
      token
    );
    const other = await createUserWithBudget();
    const children = ['Note', 'OneOffPayment', 'RecurringPayment', 'Payday'];
    const count = (model: string, filter: object) => mongoose.model(model).countDocuments(filter);
    for (const model of children) {
      expect(await count(model, { budget: budgetId })).toBe(1);
    }

    const body = await gql(DELETE_ME, { currentPassword: password }, token);

    expect(body.errors).toBeUndefined();
    expect(await count('User', { _id: user.id })).toBe(0);
    expect(await count('Budget', { _id: budgetId })).toBe(0);
    for (const model of children) {
      expect(await count(model, { budget: budgetId })).toBe(0);
    }
    // Someone else's budget is left alone
    expect(await count('Budget', { _id: other.budgetId })).toBe(1);
  });
});
