import bcryptjs from 'bcryptjs';
import mongoose from 'mongoose';
import { setupTestApp, teardownTestApp, clearDatabase, gql, errorCode, waitFor } from '../helpers';
import * as mailer from '../../utils/email/mailer';
import { findEmailClashes, normalizeEmail } from '../../utils/helpers/emailHelpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const sendEmail = jest.spyOn(mailer, 'sendEmail').mockResolvedValue(undefined);
beforeEach(() => sendEmail.mockClear());

const REGISTER = `mutation ($input: RegisterInput!) {
  registerAndLogin(input: $input) { token user { id email } }
}`;
const LOGIN = `mutation ($email: String!, $password: String!) {
  login(email: $email, password: $password) { user { id email } }
}`;
const RESET = `mutation ($email: String!) { requestPasswordReset(email: $email) { success } }`;
const UPDATE = `mutation ($input: UserDetailsInput!, $currentPassword: String) {
  updateCurrentUser(input: $input, currentPassword: $currentPassword) { user { email } }
}`;
const person = { password: 'Secret123', firstName: 'Ann', surname: 'Lee' };

describe('email case', () => {
  it('saves a new email trimmed and lowercase', async () => {
    const body = await gql(REGISTER, { input: { ...person, email: '  Ann@Example.COM ' } });
    expect(body.data.registerAndLogin.user.email).toBe('ann@example.com');
  });

  it('refuses a second account that differs only by capitals', async () => {
    await gql(REGISTER, { input: { ...person, email: 'ann@example.com' } });
    const body = await gql(REGISTER, { input: { ...person, email: 'ANN@example.com' } });
    expect(errorCode(body)).toBe('USER_EXISTS');
    expect(await mongoose.model('User').countDocuments()).toBe(1);
  });

  it('signs in whatever capitals and spaces are typed', async () => {
    await gql(REGISTER, { input: { ...person, email: 'ann@example.com' } });
    const body = await gql(LOGIN, { email: ' ANN@Example.com ', password: person.password });
    expect(body.errors).toBeUndefined();
    expect(body.data.login.user.email).toBe('ann@example.com');
  });

  it('still finds an account saved with capitals before emails were lowercased', async () => {
    await mongoose.model('User').collection.insertOne({
      email: 'Old.Ann@Example.com',
      password: await bcryptjs.hash(person.password, 4),
      refreshTokens: []
    });

    const signedIn = await gql(LOGIN, { email: 'old.ann@example.com', password: person.password });
    expect(signedIn.errors).toBeUndefined();

    await gql(RESET, { email: 'OLD.ANN@example.com' });
    await waitFor(() => sendEmail.mock.calls.length === 1);

    const duplicate = await gql(REGISTER, { input: { ...person, email: 'old.ann@example.com' } });
    expect(errorCode(duplicate)).toBe('USER_EXISTS');
  });

  it('sends a reset email when the request has stray spaces', async () => {
    await gql(REGISTER, { input: { ...person, email: 'ann@example.com' } });
    await gql(RESET, { email: '  ann@example.com  ' });
    await waitFor(() => sendEmail.mock.calls.length === 1);
  });

  it('treats an email change that differs only by capitals as taken, and saves it lowercase', async () => {
    await gql(REGISTER, { input: { ...person, email: 'ann@example.com' } });
    const second = await gql(REGISTER, { input: { ...person, email: 'bob@example.com' } });
    const auth = second.data.registerAndLogin.token;

    const taken = await gql(
      UPDATE,
      {
        input: { firstName: 'B', surname: 'B', email: 'ANN@example.com' },
        currentPassword: person.password
      },
      auth
    );
    expect(errorCode(taken)).toBe('USER_EXISTS');

    const changed = await gql(
      UPDATE,
      {
        input: { firstName: 'B', surname: 'B', email: 'Robert@Example.com' },
        currentPassword: person.password
      },
      auth
    );
    expect(changed.data.updateCurrentUser.user.email).toBe('robert@example.com');
  });
});

describe('User model', () => {
  it('lowercases and trims an email saved by anything that skips normalizeEmail', async () => {
    const saved = await mongoose
      .model('User')
      .create({ email: '  Mixed@Example.COM ', password: 'x' });
    expect(saved.email).toBe('mixed@example.com');
  });
});

describe('findEmailClashes', () => {
  it('groups accounts that match once lowercased', () => {
    const users = [
      { id: 1, email: 'A@x.com' },
      { id: 2, email: 'a@x.com ' },
      { id: 3, email: 'b@x.com' }
    ];
    const clashes = findEmailClashes(users);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].email).toBe('a@x.com');
    expect(clashes[0].users.map(user => user.id)).toEqual([1, 2]);
  });

  it('normalizeEmail trims and lowercases', () => {
    expect(normalizeEmail('  A@X.com ')).toBe('a@x.com');
  });
});
