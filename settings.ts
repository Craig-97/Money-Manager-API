import { z } from 'zod';

/*
 * Every environment setting the API reads, checked once at startup so a mistake stops the deploy
 * instead of showing up later as a failed sign-in or a reset email that links to localhost.
 * Problems name the setting and what's wrong, never its value (several are secrets).
 *
 * Outside production the settings keep their usual defaults, so a local run or the tests need
 * nothing beyond the dev database. In production the ones the app can't work without are required.
 */

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;

// An empty value counts as not set, except where an empty value means something (BANK_HOLIDAYS_URL)
const present = (value: unknown) => (value === '' ? undefined : value);

const text = z.preprocess(present, z.string().optional());

const httpUrl = z.preprocess(
  present,
  z.url({ protocol: /^https?$/, error: 'must be a full http or https URL' }).optional()
);

const port = z.preprocess(
  present,
  z
    .string()
    .refine(
      value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535,
      'must be a whole number from 1 to 65535'
    )
    .optional()
);

// A number of proxies, or one of Express's named values (loopback, uniquelocal, an address list)
const trustProxy = z.preprocess(
  present,
  z
    .string()
    .refine(
      value => !/^-?\d*\.?\d+$/.test(value) || /^\d+$/.test(value),
      'must be a whole number of proxies, or an Express trust proxy value'
    )
    .optional()
);

const corsOrigins = z.preprocess(
  present,
  z
    .string()
    .refine(
      value =>
        value
          .split(',')
          .map(origin => origin.trim())
          .filter(Boolean)
          .every(origin => z.url({ protocol: /^https?$/ }).safeParse(origin).success),
      'must be a comma-separated list of full http or https URLs'
    )
    .optional()
);

const schema = z
  .object({
    NODE_ENV: text,
    JWT_KEY: text,
    MONGODB_CONNECTION_STRING: text,
    MONGODB_DEV_CONNECTION_STRING: text,
    CLIENT_URL: httpUrl,
    CORS_ORIGINS: corsOrigins,
    PORT: port,
    TRUST_PROXY: trustProxy,
    LOG_LEVEL: z.preprocess(
      present,
      z.enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(', ')}` }).optional()
    ),
    SMTP_HOST: text,
    SMTP_PORT: port,
    SMTP_SECURE: z.preprocess(
      present,
      z.enum(['true', 'false'], { error: 'must be true or false' }).optional()
    ),
    SMTP_USER: text,
    SMTP_PASS: text,
    EMAIL_FROM: text,
    // Empty on purpose means "no bank holidays", so it is left as it is
    BANK_HOLIDAYS_URL: z
      .url({ protocol: /^https?$/, error: 'must be a full http or https URL, or empty' })
      .or(z.literal(''))
      .optional()
  })
  .superRefine((env, ctx) => {
    const missing = (name: string, why: string) =>
      ctx.addIssue({ code: 'custom', path: [name], message: `is required ${why}` });

    if (env.NODE_ENV === 'production') {
      if (!env.JWT_KEY) missing('JWT_KEY', 'in production: nobody could sign in without it');
      if (!env.CLIENT_URL) missing('CLIENT_URL', 'in production: password reset links need it');
      if (!env.MONGODB_CONNECTION_STRING) {
        missing('MONGODB_CONNECTION_STRING', 'in production: it is the live database');
      }
    } else if (env.NODE_ENV !== 'test' && !env.MONGODB_DEV_CONNECTION_STRING) {
      // There is deliberately no fall back to the live database
      missing('MONGODB_DEV_CONNECTION_STRING', 'outside production: it is the dev database');
    }

    if (env.SMTP_USER && !env.SMTP_PASS) missing('SMTP_PASS', 'when SMTP_USER is set');
    if ((env.SMTP_PORT || env.SMTP_USER || env.SMTP_SECURE) && !env.SMTP_HOST) {
      missing('SMTP_HOST', 'when other SMTP settings are set, or email is never sent');
    }
  });

export interface SettingsCheck {
  problems: string[];
  warnings: string[];
}

// Checks the settings in env without changing anything or reading any other source
export const checkSettings = (env: NodeJS.ProcessEnv = process.env): SettingsCheck => {
  const result = schema.safeParse(env);
  const problems = result.success
    ? []
    : result.error.issues.map(issue => `${issue.path.join('.') || 'settings'} ${issue.message}`);

  const warnings: string[] = [];
  if (env.NODE_ENV === 'production') {
    if (!env.TRUST_PROXY) {
      warnings.push(
        'TRUST_PROXY is not set: behind a proxy every visitor shares one IP for rate limits'
      );
    }
    if (!env.SMTP_HOST) warnings.push('SMTP_HOST is not set: emails will not be sent');
  }
  return { problems, warnings };
};
