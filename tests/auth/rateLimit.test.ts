import * as mailer from '../../utils/email/mailer';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  gqlRaw,
  agent,
  errorCode,
  createUserWithBudget
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const sendEmail = jest.spyOn(mailer, 'sendEmail').mockResolvedValue(undefined);
beforeEach(() => sendEmail.mockClear());

const LOGIN = `mutation ($email: String!, $password: String!) {
  login(email: $email, password: $password) { token }
}`;
const REQUEST = `mutation ($email: String!) { requestPasswordReset(email: $email) { success } }`;
const RESET = `mutation ($token: String!, $password: String!) {
  resetPassword(token: $token, password: $password) { token }
}`;

const REGISTER = `mutation ($input: RegisterInput!) { registerAndLogin(input: $input) { token } }`;
const CHANGE_PASSWORD = `mutation ($currentPassword: String!, $newPassword: String!) {
  changePassword(currentPassword: $currentPassword, newPassword: $newPassword) { success }
}`;

const attempt = (query: string, variables: Record<string, unknown>) => gqlRaw(query, variables);

const register = (i: number) =>
  attempt(REGISTER, {
    input: { email: `new${i}@example.com`, password: 'Password1', firstName: 'A', surname: 'B' }
  });

// The same field written out several times under different aliases
const aliased = (count: number, field: (i: number) => string) =>
  `mutation { ${Array.from({ length: count }, (_, i) => `a${i}: ${field(i)}`).join(' ')} }`;

describe('login attempts', () => {
  it('blocks an email after 10 attempts', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });

    for (let i = 0; i < 10; i++) {
      expect(errorCode((await attempt(LOGIN, { email, password: 'wrong' })).body)).toBe(
        'INVALID_CREDENTIALS'
      );
    }

    const blocked = await attempt(LOGIN, { email, password: 'wrong' });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
    expect(blocked.body.errors[0].message).toMatch(
      /Too many attempts\. Try again in \d+ minutes?\./
    );
    expect(blocked.body.errors[0].extensions.retryAfter).toBeGreaterThan(0);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('blocks the right password too once the limit is reached', async () => {
    const { email, password } = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) await attempt(LOGIN, { email, password: 'wrong' });

    expect((await attempt(LOGIN, { email, password })).status).toBe(429);
  });

  it('counts the email without regard to case or surrounding spaces', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) {
      await attempt(LOGIN, {
        email: i % 2 ? email.toUpperCase() : ` ${email} `,
        password: 'wrong'
      });
    }

    expect((await attempt(LOGIN, { email, password: 'wrong' })).status).toBe(429);
  });

  it('still lets other emails sign in from the same IP', async () => {
    const first = await createUserWithBudget({ withBudget: false });
    const second = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) await attempt(LOGIN, { email: first.email, password: 'wrong' });

    const body = await gql(LOGIN, { email: second.email, password: second.password });
    expect(body.errors).toBeUndefined();
    expect(body.data.login.token).toEqual(expect.any(String));
  });

  it('blocks an IP guessing across many emails after 50 attempts', async () => {
    for (let i = 0; i < 50; i++) {
      await attempt(LOGIN, { email: `nobody${i}@example.com`, password: 'wrong' });
    }

    const blocked = await attempt(LOGIN, { email: 'nobody51@example.com', password: 'wrong' });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
  });

  it('counts attempts sent in the URL of a GET request', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) {
      await agent()
        .get('/graphql')
        .query({ query: LOGIN, variables: JSON.stringify({ email, password: 'wrong' }) })
        .set('apollo-require-preflight', 'true');
    }

    expect((await attempt(LOGIN, { email, password: 'wrong' })).status).toBe(429);
  });

  it('counts a login written with the values inline', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) {
      await gqlRaw(`mutation { login(email: "${email}", password: "wrong") { token } }`);
    }

    expect((await attempt(LOGIN, { email, password: 'wrong' })).status).toBe(429);
  });
});

describe('password reset requests', () => {
  it('allows 3 emails an hour to the same address, then blocks', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });

    for (let i = 0; i < 3; i++) {
      expect((await gql(REQUEST, { email })).data.requestPasswordReset.success).toBe(true);
    }
    expect(sendEmail).toHaveBeenCalledTimes(3);

    const blocked = await attempt(REQUEST, { email });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it('blocks an address that has no account in the same way', async () => {
    for (let i = 0; i < 3; i++) await attempt(REQUEST, { email: 'nobody@example.com' });

    expect((await attempt(REQUEST, { email: 'nobody@example.com' })).status).toBe(429);
  });

  it('blocks an IP requesting for many addresses after 10 requests', async () => {
    for (let i = 0; i < 10; i++) await attempt(REQUEST, { email: `person${i}@example.com` });

    expect((await attempt(REQUEST, { email: 'person11@example.com' })).status).toBe(429);
  });
});

describe('reset token attempts', () => {
  it('blocks guessing tokens after 20 attempts', async () => {
    for (let i = 0; i < 20; i++) {
      expect(
        errorCode((await attempt(RESET, { token: `guess${i}`, password: 'NewPassword1' })).body)
      ).toBe('PASSWORD_RESET_TOKEN_INVALID');
    }

    const blocked = await attempt(RESET, { token: 'guess21', password: 'NewPassword1' });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
  });
});

describe('other operations', () => {
  it('are not limited', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });

    for (let i = 0; i < 60; i++) {
      const body = await gql(`query { tokenFindUser { id } }`, undefined, token);
      expect(body.errors).toBeUndefined();
    }
  });

  it('leaves a request that is not valid GraphQL for the server to reject', async () => {
    const response = await gqlRaw('this is not graphql');
    expect(response.status).toBe(400);
  });
});

describe('operations written in other shapes', () => {
  const loginField = (email: string) => `login(email: "${email}", password: "wrong") { token }`;

  it('counts a login inside an inline fragment', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    const query = `mutation { ... on Mutation { ${loginField(email)} } }`;
    for (let i = 0; i < 10; i++) {
      expect(errorCode((await gqlRaw(query)).body)).toBe('INVALID_CREDENTIALS');
    }

    const blocked = await gqlRaw(query);
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
  });

  it('counts a login inside a named fragment', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    const query = `mutation { ...Attempt } fragment Attempt on Mutation { ${loginField(email)} }`;
    for (let i = 0; i < 10; i++) {
      expect(errorCode((await gqlRaw(query)).body)).toBe('INVALID_CREDENTIALS');
    }

    expect((await attempt(LOGIN, { email, password: 'wrong' })).status).toBe(429);
  });

  it('counts a login inside fragments nested in fragments', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    const query = `mutation { ...Outer }
      fragment Outer on Mutation { ... on Mutation { ...Inner } }
      fragment Inner on Mutation { ... { ${loginField(email)} } }`;
    for (let i = 0; i < 10; i++) {
      expect(errorCode((await gqlRaw(query)).body)).toBe('INVALID_CREDENTIALS');
    }

    expect((await gqlRaw(query)).status).toBe(429);
  });

  it('counts each alias of a reset request as its own request', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });

    const blocked = await gqlRaw(
      aliased(4, () => `requestPasswordReset(email: "${email}") { success }`)
    );
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('counts aliases for different addresses against the IP', async () => {
    const allowed = await gqlRaw(
      aliased(10, i => `requestPasswordReset(email: "person${i}@example.com") { success }`)
    );
    expect(allowed.body.errors).toBeUndefined();

    expect((await attempt(REQUEST, { email: 'person11@example.com' })).status).toBe(429);
  });

  it('counts each alias inside a fragment', async () => {
    const { email } = await createUserWithBudget({ withBudget: false });
    const reset = `requestPasswordReset(email: "${email}") { success }`;
    const query = `mutation { ...Twice } fragment Twice on Mutation { a: ${reset} b: ${reset} }`;

    expect((await gqlRaw(query)).body.errors).toBeUndefined();
    expect((await gqlRaw(query)).status).toBe(429);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });
});

describe('root fields in one request', () => {
  it('allows up to 10', async () => {
    const { token } = await createUserWithBudget({ withBudget: false });
    const query = `query { ${Array.from({ length: 10 }, (_, i) => `a${i}: tokenFindUser { id }`).join(' ')} }`;

    const body = await gql(query, undefined, token);
    expect(body.errors).toBeUndefined();
    expect(Object.keys(body.data)).toHaveLength(10);
  });

  it('rejects more than 10 before running any of them', async () => {
    const response = await gqlRaw(
      aliased(11, i => `requestPasswordReset(email: "person${i}@example.com") { success }`)
    );
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('BAD_REQUEST');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('counts fields spread from fragments towards the cap', async () => {
    const fields = Array.from({ length: 6 }, (_, i) => `a${i}: tokenFindUser { id }`).join(' ');
    const response = await gqlRaw(
      `query { ...Six ... on Query { ...Six } } fragment Six on Query { ${fields} }`
    );
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('BAD_REQUEST');
  });

  it('rejects fragments that spread each other in a loop without hanging', async () => {
    const response = await gqlRaw(
      `query { ...A } fragment A on Query { ...B } fragment B on Query { ...A }`
    );
    expect(response.status).toBe(400);
  });

  it('rejects fragments that spread each other many times over without hanging', async () => {
    const levels = Array.from(
      { length: 30 },
      (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`
    ).join(' ');
    const response = await gqlRaw(`query { ...F0 } ${levels} fragment F30 on Query { __typename }`);
    expect(response.status).toBe(400);
  });
});

describe('registration', () => {
  it('allows 10 sign-ups an hour from one IP, then blocks', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await register(i)).body.errors).toBeUndefined();
    }

    const blocked = await register(11);
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
  });
});

describe('password changes', () => {
  it('blocks a signed-in user after 10 attempts', async () => {
    const { token, password } = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) {
      const response = await gqlRaw(
        CHANGE_PASSWORD,
        { currentPassword: 'wrong', newPassword: 'NewPassword1' },
        token
      );
      expect(errorCode(response.body)).toBe('INVALID_CREDENTIALS');
    }

    const blocked = await gqlRaw(
      CHANGE_PASSWORD,
      { currentPassword: password, newPassword: 'NewPassword1' },
      token
    );
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked.body)).toBe('TOO_MANY_REQUESTS');
  });

  it('counts each user separately', async () => {
    const first = await createUserWithBudget({ withBudget: false });
    const second = await createUserWithBudget({ withBudget: false });
    for (let i = 0; i < 10; i++) {
      await gqlRaw(
        CHANGE_PASSWORD,
        { currentPassword: 'wrong', newPassword: 'NewPassword1' },
        first.token
      );
    }

    const body = await gql(
      CHANGE_PASSWORD,
      { currentPassword: second.password, newPassword: 'NewPassword1' },
      second.token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.changePassword.success).toBe(true);
  });
});
