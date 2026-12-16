import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  gqlRaw,
  errorCode,
  refreshCookieFrom,
  createUserWithBudget
} from '../helpers';
import { User } from '../../models';

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const LOGIN = `mutation ($email: String!, $password: String!) {
  login(email: $email, password: $password) { token user { id email } }
}`;
const REFRESH = `mutation { refreshSession { token tokenExpiration user { id email } } }`;
const LOGOUT = `mutation { logout { success } }`;
const LOGOUT_EVERYWHERE = `mutation { logoutEverywhere { success } }`;
const CHANGE_PASSWORD = `mutation ($current: String!, $next: String!) {
  changePassword(currentPassword: $current, newPassword: $next) { success }
}`;
const PREFERENCES = `mutation ($theme: ThemePreference, $accent: String) {
  updatePreferences(theme: $theme, accent: $accent) { user { theme accent } }
}`;

const signIn = async () => {
  const { email, password } = await createUserWithBudget({ withBudget: false });
  const res = await gqlRaw(LOGIN, { email, password });
  return { email, password, res, cookie: refreshCookieFrom(res) as string };
};

// Makes every used token look as if it was used a minute ago, i.e. past the grace period
const ageUsedTokens = (email: string) =>
  User.updateOne(
    { email },
    { $set: { 'spentRefreshTokens.$[].usedAt': new Date(Date.now() - 60 * 1000) } }
  );

describe('refresh cookie', () => {
  it('is set on login as an httpOnly cookie sent only to /graphql', async () => {
    const { res } = await signIn();
    const header = (res.headers['set-cookie'] as unknown as string[]).find(c =>
      c.startsWith('mm_refresh=')
    );
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=Lax/i);
    expect(header).toMatch(/Path=\/graphql/);
    expect(header).toMatch(/Max-Age=2592000/);
  });

  it('is not in the response body', async () => {
    const { res, cookie } = await signIn();
    expect(JSON.stringify(res.body)).not.toContain(cookie.split('=')[1]);
  });
});

describe('refreshSession', () => {
  it('returns a new access token and replaces the cookie', async () => {
    const { email, cookie } = await signIn();
    const res = await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data.refreshSession.user.email).toBe(email);
    expect(res.body.data.refreshSession.token).toEqual(expect.any(String));
    expect(res.body.data.refreshSession.tokenExpiration).toBe(0.25);
    const next = refreshCookieFrom(res);
    expect(next).toBeDefined();
    expect(next).not.toBe(cookie);
  });

  it('gives an access token that works', async () => {
    const { cookie } = await signIn();
    const { body } = await gqlRaw(REFRESH, undefined, undefined, cookie);
    const me = await gql(`{ tokenFindUser { email } }`, undefined, body.data.refreshSession.token);
    expect(me.errors).toBeUndefined();
  });

  it('lets two simultaneous refreshes both succeed without clearing the cookie', async () => {
    const { email, cookie } = await signIn();
    const [a, b] = await Promise.all([
      gqlRaw(REFRESH, undefined, undefined, cookie),
      gqlRaw(REFRESH, undefined, undefined, cookie)
    ]);
    for (const res of [a, b]) {
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.refreshSession.user.email).toBe(email);
      expect(refreshCookieFrom(res)).toBeDefined();
      expect((res.headers['set-cookie'] as unknown as string[]).join()).not.toMatch(/mm_refresh=;/);
    }
    // Whichever cookie the browser ends up with keeps working
    for (const res of [a, b]) {
      const next = refreshCookieFrom(res);
      expect((await gqlRaw(REFRESH, undefined, undefined, next)).body.errors).toBeUndefined();
    }
  });

  it('ends the session when a used token comes back after the grace window', async () => {
    const { email, cookie } = await signIn();
    const first = await gqlRaw(REFRESH, undefined, undefined, cookie);
    const live = refreshCookieFrom(first);
    // Pretend the first refresh happened a minute ago
    await ageUsedTokens(email);
    const reuse = await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect(errorCode(reuse.body)).toBe('UNAUTHENTICATED');
    expect((reuse.headers['set-cookie'] as unknown as string[]).join()).toMatch(/mm_refresh=;/);
    // The newer token from the same session is gone too
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, live)).body)).toBe(
      'UNAUTHENTICATED'
    );
  });

  it("leaves the user's other devices signed in when one session is ended", async () => {
    const { email, password, cookie } = await signIn();
    const other = refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string;
    await gqlRaw(REFRESH, undefined, undefined, cookie);
    await ageUsedTokens(email);
    await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect((await gqlRaw(REFRESH, undefined, undefined, other)).body.errors).toBeUndefined();
  });

  it('gives a repeat within the grace period the cookie the first use set, not a second session', async () => {
    const { email, cookie } = await signIn();
    const first = await gqlRaw(REFRESH, undefined, undefined, cookie);
    const repeat = await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect(refreshCookieFrom(repeat)).toBe(refreshCookieFrom(first));
    const before = (await User.findOne({ email }))?.refreshTokens?.length;
    await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect((await User.findOne({ email }))?.refreshTokens).toHaveLength(before as number);
  });

  it('signs out at once on logout, even just after a refresh', async () => {
    const { cookie } = await signIn();
    const next = refreshCookieFrom(await gqlRaw(REFRESH, undefined, undefined, cookie));
    await gqlRaw(LOGOUT, undefined, undefined, next);
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, next)).body)).toBe(
      'UNAUTHENTICATED'
    );
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, cookie)).body)).toBe(
      'UNAUTHENTICATED'
    );
  });

  it("doesn't drop another device's token when one device refreshes often", async () => {
    const { email, password, cookie } = await signIn();
    const others: string[] = [];
    for (let i = 0; i < 8; i++) {
      others.push(refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string);
    }
    let current = cookie;
    for (let i = 0; i < 12; i++) {
      current = refreshCookieFrom(await gqlRaw(REFRESH, undefined, undefined, current)) as string;
    }
    for (const other of others) {
      expect((await gqlRaw(REFRESH, undefined, undefined, other)).body.errors).toBeUndefined();
    }
  });

  it('still ends the session when a stolen token is used after the thief has refreshed twice', async () => {
    const { email, cookie: t0 } = await signIn();
    const age = () => ageUsedTokens(email);
    // The thief copies T0 and refreshes, waits, and refreshes again
    const t1 = refreshCookieFrom(await gqlRaw(REFRESH, undefined, undefined, t0)) as string;
    await age();
    const t2 = refreshCookieFrom(await gqlRaw(REFRESH, undefined, undefined, t1)) as string;
    await age();
    // The real device presents T0 later: reuse, so the whole session ends
    const late = await gqlRaw(REFRESH, undefined, undefined, t0);
    expect(errorCode(late.body)).toBe('UNAUTHENTICATED');
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, t2)).body)).toBe(
      'UNAUTHENTICATED'
    );
  });

  it('keeps used tokens on record without using up the live token limit', async () => {
    const { email, cookie } = await signIn();
    let current = cookie;
    for (let i = 0; i < 4; i++) {
      current = refreshCookieFrom(await gqlRaw(REFRESH, undefined, undefined, current)) as string;
    }
    const user = await User.findOne({ email });
    expect(user?.spentRefreshTokens).toHaveLength(4);
    expect(user?.refreshTokens?.length).toBeLessThanOrEqual(2);
  });

  it('refuses a repeat whose replacement was never stored, without clearing the cookie', async () => {
    const { email, cookie } = await signIn();
    await gqlRaw(REFRESH, undefined, undefined, cookie);
    // As if the first request died between using the token and storing the new one
    const user = await User.findOne({ email });
    const family = user?.spentRefreshTokens?.[0].family;
    await User.updateOne({ email }, { $pull: { refreshTokens: { family } } });
    const repeat = await gqlRaw(REFRESH, undefined, undefined, cookie);
    expect(errorCode(repeat.body)).toBe('UNAUTHENTICATED');
    expect(((repeat.headers['set-cookie'] ?? []) as unknown as string[]).join()).not.toMatch(
      /mm_refresh=;/
    );
  });

  it('keeps a session ended by logout ended when a refresh was running at the same time', async () => {
    const { email, password } = await signIn();
    for (let i = 0; i < 5; i++) {
      const device = refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string;
      const [refreshed] = await Promise.all([
        gqlRaw(REFRESH, undefined, undefined, device),
        gqlRaw(LOGOUT, undefined, undefined, device)
      ]);
      const next = refreshCookieFrom(refreshed);
      if (next) {
        expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, next)).body)).toBe(
          'UNAUTHENTICATED'
        );
      }
    }
  });

  it('signing out everywhere also clears used tokens, so a running refresh cannot revive the session', async () => {
    const { email, res, cookie } = await signIn();
    await gqlRaw(REFRESH, undefined, undefined, cookie);
    await gqlRaw(LOGOUT_EVERYWHERE, undefined, res.body.data.login.token, cookie);
    const user = await User.findOne({ email });
    expect(user?.spentRefreshTokens).toHaveLength(0);
    expect(user?.refreshTokens).toHaveLength(0);
  });

  it('rejects a request without the cookie', async () => {
    expect(errorCode(await gql(REFRESH))).toBe('UNAUTHENTICATED');
  });

  it('rejects an unknown cookie', async () => {
    expect(errorCode(await gql(REFRESH, undefined, undefined, 'mm_refresh=nope'))).toBe(
      'UNAUTHENTICATED'
    );
  });

  it('keeps each device signed in separately', async () => {
    const { email, password, cookie } = await signIn();
    const other = refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string;
    expect((await gqlRaw(REFRESH, undefined, undefined, cookie)).body.errors).toBeUndefined();
    expect((await gqlRaw(REFRESH, undefined, undefined, other)).body.errors).toBeUndefined();
  });
});

describe('logout', () => {
  it('ends this session and clears the cookie', async () => {
    const { cookie } = await signIn();
    const res = await gqlRaw(LOGOUT, undefined, undefined, cookie);
    expect(res.body.data.logout.success).toBe(true);
    expect((res.headers['set-cookie'] as unknown as string[]).join()).toMatch(/mm_refresh=;/);
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, cookie)).body)).toBe(
      'UNAUTHENTICATED'
    );
  });

  it('succeeds without a session', async () => {
    expect((await gql(LOGOUT)).data.logout.success).toBe(true);
  });
});

describe('logoutEverywhere', () => {
  it('ends every device, and clears this one cookie', async () => {
    const { email, password, res, cookie } = await signIn();
    const other = refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string;

    const out = await gqlRaw(LOGOUT_EVERYWHERE, undefined, res.body.data.login.token, cookie);
    expect(out.body.data.logoutEverywhere.success).toBe(true);
    expect((out.headers['set-cookie'] as unknown as string[]).join()).toMatch(/mm_refresh=;/);
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, cookie)).body)).toBe(
      'UNAUTHENTICATED'
    );
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, other)).body)).toBe(
      'UNAUTHENTICATED'
    );
  });

  it('cancels the access tokens already issued, on every device', async () => {
    const { email, password, res, cookie } = await signIn();
    const otherToken = (await gqlRaw(LOGIN, { email, password })).body.data.login.token;
    const ME = `{ tokenFindUser { email } }`;
    expect((await gql(ME, undefined, otherToken)).errors).toBeUndefined();

    await gqlRaw(LOGOUT_EVERYWHERE, undefined, res.body.data.login.token, cookie);

    for (const token of [res.body.data.login.token, otherToken]) {
      const body = await gql(ME, undefined, token);
      expect(errorCode(body)).toBe('UNAUTHENTICATED');
      expect(body.errors?.[0].extensions).toMatchObject({ revoked: true });
    }
  });

  it('lets the user sign in again afterwards', async () => {
    const { email, password, res, cookie } = await signIn();
    await gqlRaw(LOGOUT_EVERYWHERE, undefined, res.body.data.login.token, cookie);
    const again = await gql(LOGIN, { email, password });
    expect(
      (await gql(`{ tokenFindUser { email } }`, undefined, again.data.login.token)).errors
    ).toBeUndefined();
  });

  it("leaves another user's sessions alone", async () => {
    const first = await signIn();
    const second = await signIn();
    await gqlRaw(LOGOUT_EVERYWHERE, undefined, first.res.body.data.login.token, first.cookie);
    expect(
      (await gqlRaw(REFRESH, undefined, undefined, second.cookie)).body.errors
    ).toBeUndefined();
  });

  it('needs a signed-in user', async () => {
    expect(errorCode(await gql(LOGOUT_EVERYWHERE))).toBe('UNAUTHENTICATED');
  });
});

describe('changing the password', () => {
  it('signs out other devices but gives this one a fresh session', async () => {
    const { email, password, res, cookie } = await signIn();
    const other = refreshCookieFrom(await gqlRaw(LOGIN, { email, password })) as string;
    const change = await gqlRaw(
      CHANGE_PASSWORD,
      { current: password, next: 'NewPassword1' },
      res.body.data.login.token,
      cookie
    );
    expect(change.body.errors).toBeUndefined();
    const fresh = refreshCookieFrom(change) as string;
    expect(fresh).toBeDefined();
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, other)).body)).toBe(
      'UNAUTHENTICATED'
    );
    expect(errorCode((await gqlRaw(REFRESH, undefined, undefined, cookie)).body)).toBe(
      'UNAUTHENTICATED'
    );
    expect((await gqlRaw(REFRESH, undefined, undefined, fresh)).body.errors).toBeUndefined();
  });

  it('cancels the access tokens issued before it, and the new session gets working ones', async () => {
    const { password, res, cookie } = await signIn();
    const oldToken = res.body.data.login.token;
    const change = await gqlRaw(
      CHANGE_PASSWORD,
      { current: password, next: 'NewPassword1' },
      oldToken,
      cookie
    );

    expect(errorCode(await gql(`{ tokenFindUser { email } }`, undefined, oldToken))).toBe(
      'UNAUTHENTICATED'
    );
    const fresh = await gqlRaw(REFRESH, undefined, undefined, refreshCookieFrom(change));
    expect(
      (await gql(`{ tokenFindUser { email } }`, undefined, fresh.body.data.refreshSession.token))
        .errors
    ).toBeUndefined();
  });
});

describe('updatePreferences', () => {
  it('has no theme or accent until one is chosen', async () => {
    const { res } = await signIn();
    const me = await gql(
      `{ tokenFindUser { theme accent } }`,
      undefined,
      res.body.data.login.token
    );
    expect(me.data.tokenFindUser).toEqual({ theme: null, accent: null });
  });

  it('saves a theme and accent, and a later change leaves the other alone', async () => {
    const { res } = await signIn();
    const token = res.body.data.login.token;
    const first = await gql(PREFERENCES, { theme: 'LIGHT', accent: '#3d6bf5' }, token);
    expect(first.data.updatePreferences.user).toEqual({ theme: 'LIGHT', accent: '#3D6BF5' });
    const second = await gql(PREFERENCES, { theme: 'SYSTEM' }, token);
    expect(second.data.updatePreferences.user).toEqual({ theme: 'SYSTEM', accent: '#3D6BF5' });
  });

  it.each(['red', '#fff', '#GGGGGG', 'javascript:alert(1)'])(
    'rejects the accent %s',
    async accent => {
      const { res } = await signIn();
      expect(errorCode(await gql(PREFERENCES, { accent }, res.body.data.login.token))).toBe(
        'INVALID_ACCENT'
      );
    }
  );

  it('needs a signed-in user', async () => {
    expect(errorCode(await gql(PREFERENCES, { theme: 'DARK' }))).toBe('UNAUTHENTICATED');
  });
});

describe('markTourSeen', () => {
  const MARK_TOUR_SEEN = `mutation { markTourSeen { success user { tourSeen } } }`;
  const tourSeen = async (token: string) =>
    (await gql(`{ tokenFindUser { tourSeen } }`, undefined, token)).data.tokenFindUser.tourSeen;

  it('starts unseen, and stays seen once marked', async () => {
    const { res } = await signIn();
    const token = res.body.data.login.token;
    expect(await tourSeen(token)).toBe(false);
    const marked = await gql(MARK_TOUR_SEEN, undefined, token);
    expect(marked.data.markTourSeen).toEqual({ success: true, user: { tourSeen: true } });
    expect(await tourSeen(token)).toBe(true);
  });

  it('counts a user saved before the tour existed as unseen', async () => {
    const { email, res } = await signIn();
    await User.updateOne({ email }, { $unset: { tourSeen: 1 } });
    expect(await tourSeen(res.body.data.login.token)).toBe(false);
  });

  it('needs a signed-in user', async () => {
    expect(errorCode(await gql(MARK_TOUR_SEEN))).toBe('UNAUTHENTICATED');
  });
});
