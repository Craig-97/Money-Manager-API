// The SMTP transport is always mocked: nothing here talks to a mail server
const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({ sendMail: mockSendMail }));
jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: (...args: unknown[]) => (mockCreateTransport as jest.Mock)(...args) }
}));

const mockLogger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
jest.mock('../../utils/logger', () => ({ logger: mockLogger }));

const SMTP_KEYS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'EMAIL_FROM',
  'CLIENT_URL',
  'NODE_ENV'
] as const;
const savedEnv = Object.fromEntries(SMTP_KEYS.map(key => [key, process.env[key]]));

// A fresh copy of the module each time, because it keeps its transport once one is made
const load = () => {
  let loaded!: typeof import('../../utils/email');
  jest.isolateModules(() => {
    loaded = require('../../utils/email');
  });
  return loaded;
};

const email = { to: 'a@example.com', subject: 'Hello', text: 'Plain', html: '<p>Rich</p>' };

beforeEach(() => {
  jest.clearAllMocks();
  mockSendMail.mockResolvedValue({});
  for (const key of SMTP_KEYS) delete process.env[key];
  process.env.NODE_ENV = 'test';
});

afterAll(() => {
  for (const key of SMTP_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('sendEmail without SMTP_HOST', () => {
  it('logs the email instead of sending it, outside production', async () => {
    await load().sendEmail(email);
    expect(mockCreateTransport).not.toHaveBeenCalled();
    expect(mockSendMail).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      { to: 'a@example.com', subject: 'Hello', text: 'Plain' },
      'Email not sent (no SMTP_HOST)'
    );
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('logs an error in production, without the address or the text', async () => {
    process.env.NODE_ENV = 'production';
    await load().sendEmail(email);
    expect(mockSendMail).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      { subject: 'Hello' },
      'SMTP_HOST is not set, so an email was not sent'
    );
    expect(mockLogger.info).not.toHaveBeenCalled();
  });
});

describe('sendEmail with SMTP_HOST', () => {
  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.example.com';
  });

  it('sends the email from the default address', async () => {
    await load().sendEmail(email);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(mockSendMail).toHaveBeenCalledWith({
      from: 'Money Manager <no-reply@moneymanager.app>',
      ...email
    });
  });

  it('sends from EMAIL_FROM when it is set', async () => {
    process.env.EMAIL_FROM = 'Me <me@example.com>';
    await load().sendEmail(email);
    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'Me <me@example.com>' })
    );
  });

  it('uses port 587, no TLS and no login unless told otherwise', async () => {
    await load().sendEmail(email);
    expect(mockCreateTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      auth: undefined
    });
  });

  it('reads the port, TLS and login from the settings', async () => {
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'mailer';
    process.env.SMTP_PASS = 'secret';
    await load().sendEmail(email);
    expect(mockCreateTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: { user: 'mailer', pass: 'secret' }
    });
  });

  it('treats any SMTP_SECURE other than "true" as off', async () => {
    process.env.SMTP_SECURE = 'TRUE';
    await load().sendEmail(email);
    expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({ secure: false }));
  });

  it('makes the transport once and reuses it, including for sends at the same time', async () => {
    const { sendEmail } = load();
    await Promise.all([sendEmail(email), sendEmail(email), sendEmail(email)]);
    await sendEmail(email);
    expect(mockCreateTransport).toHaveBeenCalledTimes(1);
    expect(mockSendMail).toHaveBeenCalledTimes(4);
  });

  it('passes a failed send on to the caller', async () => {
    mockSendMail.mockRejectedValueOnce(new Error('connection refused'));
    const { sendEmail } = load();
    await expect(sendEmail(email)).rejects.toThrow('connection refused');
    // The next one still goes through the same transport
    await sendEmail(email);
    expect(mockCreateTransport).toHaveBeenCalledTimes(1);
    expect(mockSendMail).toHaveBeenCalledTimes(2);
  });
});

describe('sendPasswordResetEmail', () => {
  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.example.com';
  });

  const send = (extra: Record<string, unknown> = {}) =>
    load().sendPasswordResetEmail({
      to: 'a@example.com',
      firstName: 'Craig',
      token: 'tok123',
      expiresInMinutes: 60,
      ...extra
    });
  const sent = () =>
    mockSendMail.mock.calls[0][0] as { to: string; subject: string; text: string; html: string };

  it('links to the front end page with the token, on localhost without CLIENT_URL', async () => {
    await send();
    const { text, html, to, subject } = sent();
    expect(to).toBe('a@example.com');
    expect(subject).toBe('Reset your Money Manager password');
    expect(text).toContain('http://localhost:5173/reset-password?token=tok123');
    expect(html).toContain('href="http://localhost:5173/reset-password?token=tok123"');
  });

  it('links to CLIENT_URL when it is set', async () => {
    process.env.CLIENT_URL = 'https://app.example.com';
    await send();
    expect(sent().text).toContain('https://app.example.com/reset-password?token=tok123');
  });

  it('says an hour for 60 minutes and minutes for anything else', async () => {
    await send();
    expect(sent().text).toContain('expires in 1 hour.');
    mockSendMail.mockClear();
    await send({ expiresInMinutes: 30 });
    expect(sent().text).toContain('expires in 30 minutes.');
    expect(sent().html).toContain('expires in 30 minutes.');
  });

  it('greets by first name, or plainly without one', async () => {
    await send();
    expect(sent().text.startsWith('Hi Craig,')).toBe(true);
    mockSendMail.mockClear();
    await send({ firstName: undefined });
    expect(sent().text.startsWith('Hi,')).toBe(true);
    expect(sent().html).toContain('<p>Hi,</p>');
  });

  it('escapes the name in the HTML but not in the plain text', async () => {
    await send({ firstName: '<script>alert("x")</script> & co' });
    const { text, html } = sent();
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#60;script&#62;alert(&#34;x&#34;)&#60;/script&#62; &#38; co');
    expect(text).toContain('<script>alert("x")</script> & co');
  });
});
