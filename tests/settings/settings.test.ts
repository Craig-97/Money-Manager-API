import { checkSettings } from '../../settings';

const production = {
  NODE_ENV: 'production',
  JWT_KEY: 'super-secret-key-value',
  CLIENT_URL: 'https://app.example.com',
  MONGODB_CONNECTION_STRING: 'mongodb+srv://user:pass@live/money_manager',
  TRUST_PROXY: '2',
  SMTP_HOST: 'smtp.example.com'
};

const check = (env: Record<string, string | undefined>) => checkSettings(env as NodeJS.ProcessEnv);

describe('checkSettings', () => {
  it('accepts a complete production setup', () => {
    expect(check(production)).toEqual({ problems: [], warnings: [] });
  });

  it('fails in production without JWT_KEY, naming it', () => {
    const { problems } = check({ ...production, JWT_KEY: undefined });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^JWT_KEY is required/);
  });

  it('fails in production without CLIENT_URL or the live connection string', () => {
    const { problems } = check({
      ...production,
      CLIENT_URL: '',
      MONGODB_CONNECTION_STRING: undefined
    });
    expect(problems.map(problem => problem.split(' ')[0]).sort()).toEqual([
      'CLIENT_URL',
      'MONGODB_CONNECTION_STRING'
    ]);
  });

  it('requires CLIENT_URL to be a URL', () => {
    const { problems } = check({ ...production, CLIENT_URL: 'localhost:5173' });
    expect(problems).toEqual(['CLIENT_URL must be a full http or https URL']);
  });

  it('never prints a setting value', () => {
    const { problems } = check({
      ...production,
      CLIENT_URL: 'not-a-url-secret',
      PORT: 'secret-port',
      LOG_LEVEL: 'secret-level'
    });
    expect(problems).toHaveLength(3);
    expect(problems.join(' ')).not.toContain('secret');
  });

  it('keeps development working with nothing but the dev database', () => {
    expect(check({ MONGODB_DEV_CONNECTION_STRING: 'mongodb://localhost/dev' })).toEqual({
      problems: [],
      warnings: []
    });
    expect(
      check({ NODE_ENV: 'development', MONGODB_DEV_CONNECTION_STRING: 'mongodb://localhost/dev' })
        .problems
    ).toEqual([]);
  });

  it('asks for the dev connection string outside production, with no fall back to the live one', () => {
    const { problems } = check({ NODE_ENV: 'development', MONGODB_CONNECTION_STRING: 'x' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^MONGODB_DEV_CONNECTION_STRING is required/);
  });

  it('needs nothing in the test environment', () => {
    expect(check({ NODE_ENV: 'test', JWT_KEY: 'test-jwt-key', BANK_HOLIDAYS_URL: '' })).toEqual({
      problems: [],
      warnings: []
    });
  });

  it('accepts the settings the app already uses', () => {
    expect(
      check({
        ...production,
        PORT: '4000',
        TRUST_PROXY: 'loopback',
        CORS_ORIGINS: 'https://a.example.com, https://b.example.com/',
        LOG_LEVEL: 'debug',
        SMTP_PORT: '465',
        SMTP_SECURE: 'true',
        SMTP_USER: 'u',
        SMTP_PASS: 'p',
        EMAIL_FROM: 'Money Manager <no-reply@example.com>',
        BANK_HOLIDAYS_URL: ''
      }).problems
    ).toEqual([]);
  });

  it('checks TRUST_PROXY', () => {
    expect(check({ ...production, TRUST_PROXY: '1.5' }).problems).toHaveLength(1);
    expect(check({ ...production, TRUST_PROXY: '-1' }).problems).toHaveLength(1);
    expect(check({ ...production, TRUST_PROXY: '10.0.0.1' }).problems).toEqual([]);
  });

  it('warns, but does not fail, when production has no TRUST_PROXY or SMTP_HOST', () => {
    const result = check({ ...production, TRUST_PROXY: undefined, SMTP_HOST: undefined });
    expect(result.problems).toEqual([]);
    expect(result.warnings).toHaveLength(2);
  });

  it('checks the SMTP settings together', () => {
    expect(check({ ...production, SMTP_USER: 'u' }).problems[0]).toMatch(/^SMTP_PASS/);
    expect(check({ ...production, SMTP_HOST: undefined, SMTP_PORT: '25' }).problems[0]).toMatch(
      /^SMTP_HOST/
    );
    expect(check({ ...production, SMTP_PORT: '99999' }).problems).toHaveLength(1);
    expect(check({ ...production, SMTP_SECURE: 'yes' }).problems).toHaveLength(1);
  });

  it('checks PORT, LOG_LEVEL and CORS_ORIGINS', () => {
    expect(check({ ...production, PORT: '0' }).problems).toHaveLength(1);
    expect(check({ ...production, PORT: 'abc' }).problems).toHaveLength(1);
    expect(check({ ...production, LOG_LEVEL: 'verbose' }).problems).toHaveLength(1);
    expect(check({ ...production, CORS_ORIGINS: 'https://ok.com,nope' }).problems).toHaveLength(1);
  });
});
