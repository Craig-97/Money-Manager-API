import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  gqlRaw,
  agent,
  createUserWithBudget
} from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const FEED = `mutation ($input: UpdateCalendarFeedInput!) {
  updateCalendarFeed(input: $input) { budget { calendarFeed { token } } }
}`;

const expectSecurityHeaders = (headers: Record<string, unknown>) => {
  expect(headers['x-powered-by']).toBeUndefined();
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['content-security-policy']).toBe(
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
};

describe('security headers', () => {
  it('are sent with GraphQL responses', async () => {
    expectSecurityHeaders((await gqlRaw('{ __typename }')).headers);
  });

  it('are sent with errors', async () => {
    const res = await gqlRaw('{ doesNotExist }');
    expect(res.status).toBe(400);
    expectSecurityHeaders(res.headers);
  });

  it('are sent with a CORS preflight, which still allows the front end', async () => {
    const res = await agent()
      .options('/graphql')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expectSecurityHeaders(res.headers);
  });

  it('are sent with an unknown address', async () => {
    const res = await agent().get('/nothing-here');
    expect(res.status).toBe(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('are sent with the calendar feed, which is still served as a calendar', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(FEED, { input: { budgetId, enabled: true } }, token);
    const feedToken = body.data.updateCalendarFeed.budget.calendarFeed.token;

    const res = await agent().get(`/cal/${feedToken}.ics`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/calendar');
    expect(res.text).toContain('BEGIN:VCALENDAR');
    expectSecurityHeaders(res.headers);
  });

  it('keep the policy on a calendar request that accepts anything', async () => {
    const res = await agent().get('/cal/unknown.ics').set('Accept', '*/*');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  describe('for the sandbox page', () => {
    const original = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = original;
    });

    it('leave out the policy outside production', async () => {
      process.env.NODE_ENV = 'development';
      for (const path of ['/graphql', '/graphql/']) {
        const res = await agent().get(path).set('Accept', 'text/html');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBeUndefined();
      }
    });

    it('send the policy in production', async () => {
      process.env.NODE_ENV = 'production';
      const res = await agent().get('/graphql').set('Accept', 'text/html');
      expectSecurityHeaders(res.headers);
    });

    it('send the policy to requests that do not ask for a page', async () => {
      process.env.NODE_ENV = 'development';
      const res = await agent().get('/graphql').set('Accept', 'application/json');
      expectSecurityHeaders(res.headers);
    });
  });
});
