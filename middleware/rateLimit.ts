import type { NextFunction, Request, Response } from 'express';
import { ipKeyGenerator, MemoryStore, MINUTE, HOUR, type Options } from 'express-rate-limit';
import {
  Kind,
  parse,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValueNode
} from 'graphql';
import { authLog } from '../utils/logger';

// Root fields a request calls, with the email argument where one is given
interface RootField {
  name: string;
  email?: string;
  // Whether a currentPassword argument is given, so the call checks a password
  checksPassword: boolean;
}

interface Limit {
  // Root fields this limit counts
  fields: string[];
  // Root fields counted only when they check the current password. Left out, a call such as a
  // name-only edit costs nothing
  whenCheckingPassword?: string[];
  windowMs: number;
  limit: number;
  // What each attempt is counted against
  per: 'ip' | 'ipAndEmail' | 'user';
}

const LIMITS: Limit[] = [
  // Password guessing against a single account. Counted per IP and email rather than per IP
  // alone, so one person can't lock out everyone on their network
  { fields: ['login'], windowMs: 15 * MINUTE, limit: 10, per: 'ipAndEmail' },
  // Password guessing spread across many accounts
  { fields: ['login'], windowMs: 15 * MINUTE, limit: 50, per: 'ip' },
  // Reset email spam to a single address
  { fields: ['requestPasswordReset'], windowMs: HOUR, limit: 3, per: 'ipAndEmail' },
  // Reset email spam to many addresses
  { fields: ['requestPasswordReset'], windowMs: HOUR, limit: 10, per: 'ip' },
  // Refresh token guessing
  { fields: ['refreshSession'], windowMs: 15 * MINUTE, limit: 60, per: 'ip' },
  // Reset token guessing
  {
    fields: ['resetPassword', 'passwordResetTokenValid'],
    windowMs: 15 * MINUTE,
    limit: 20,
    per: 'ip'
  },
  // Mass sign-ups, each of which costs a password hash
  { fields: ['registerAndLogin'], windowMs: HOUR, limit: 10, per: 'ip' },
  // Guessing the current password from a signed-in session. Changing the password, changing the
  // email and deleting the account all check it, so they share one count
  {
    fields: ['changePassword'],
    whenCheckingPassword: ['updateCurrentUser', 'deleteCurrentUser'],
    windowMs: 15 * MINUTE,
    limit: 10,
    per: 'user'
  }
];

// The most root fields one request may call. Each of the app's operations calls one
const MAX_ROOT_FIELDS = 10;
// The most root selections (fields, fragments and spreads) read while finding them, so fragments
// that spread each other in a loop, or many times over, can't keep the reader busy
const MAX_ROOT_SELECTIONS = 50;

class TooManyRootFields extends Error {}

const stores = new Set<MemoryStore>();

// Clears every count, so tests don't carry attempts from one test into the next
export const resetRateLimits = () => Promise.all([...stores].map(store => store.resetAll()));

const argumentValue = (value: ValueNode, variables: Record<string, unknown>) => {
  if (value.kind === Kind.STRING) return value.value;
  if (value.kind === Kind.VARIABLE) {
    const variable = variables[value.name.value];
    return typeof variable === 'string' ? variable : undefined;
  }
  return undefined;
};

// Reads the root fields from the GraphQL body, through inline fragments and fragment spreads, once
// for each time they're called (aliases included). Undefined for a body that doesn't parse, which
// is left for Apollo to reject. Throws TooManyRootFields past the limits above
const rootFields = (req: Request): RootField[] | undefined => {
  // Apollo also accepts operations in the URL of a GET request, so read those too
  const source = req.method === 'GET' ? req.query : req.body;
  const { query, variables: rawVariables } = (source ?? {}) as {
    query?: unknown;
    variables?: unknown;
  };
  if (typeof query !== 'string') return [];

  let document;
  let vars: Record<string, unknown>;
  try {
    document = parse(query);
    const variables = typeof rawVariables === 'string' ? JSON.parse(rawVariables) : rawVariables;
    vars = variables && typeof variables === 'object' ? (variables as Record<string, unknown>) : {};
  } catch {
    return undefined;
  }

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }

  const fields: RootField[] = [];
  let selections = 0;
  // The operation being read, for the defaults of its variables
  let defaults = new Map<string, ValueNode>();
  // A password counts as given unless it's null or a variable that's left out with no default
  const isGiven = (value: ValueNode): boolean => {
    if (value.kind === Kind.NULL) return false;
    if (value.kind !== Kind.VARIABLE) return true;
    const sent = vars[value.name.value];
    if (sent !== undefined) return sent !== null;
    const fallback = defaults.get(value.name.value);
    return !!fallback && fallback.kind !== Kind.NULL;
  };
  const read = (selectionSet: SelectionSetNode) => {
    for (const selection of selectionSet.selections) {
      if (++selections > MAX_ROOT_SELECTIONS) throw new TooManyRootFields();
      if (selection.kind === Kind.FIELD) {
        const emailArg = selection.arguments?.find(arg => arg.name.value === 'email');
        const email = emailArg && argumentValue(emailArg.value, vars);
        const passwordArg = selection.arguments?.find(arg => arg.name.value === 'currentPassword');
        fields.push({
          name: selection.name.value,
          email: email?.trim().toLowerCase(),
          checksPassword: !!passwordArg && isGiven(passwordArg.value)
        });
        if (fields.length > MAX_ROOT_FIELDS) throw new TooManyRootFields();
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        read(selection.selectionSet);
      } else {
        const fragment = fragments.get(selection.name.value);
        if (fragment) read(fragment.selectionSet);
      }
    }
  };
  // Apollo runs one operation of the document, but every one is counted
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    defaults = new Map(
      (definition.variableDefinitions ?? []).flatMap(variable =>
        variable.defaultValue
          ? [[variable.variable.name.value, variable.defaultValue] as const]
          : []
      )
    );
    read(definition.selectionSet);
  }
  return fields;
};

// Answers in GraphQL's response format, so Apollo Client reads it as an error with a code rather
// than a failed request
const sendError = (
  res: Response,
  status: number,
  message: string,
  extensions: Record<string, unknown>
) => {
  res
    .status(status)
    .type('application/graphql-response+json')
    .json({ errors: [{ message, extensions }] });
};

const createCounter = ({ fields, whenCheckingPassword = [], windowMs, limit, per }: Limit) => {
  const store = new MemoryStore();
  store.init({ windowMs } as Options);
  stores.add(store);

  const key = (req: Request, field: RootField) => {
    const ip = ipKeyGenerator(req.ip ?? '');
    if (per === 'ipAndEmail') return `${ip}:${field.email ?? ''}`;
    // Signed out, the operation fails anyway, so count against the IP
    if (per === 'user') return req.userId ? `user:${req.userId}` : ip;
    return ip;
  };

  // Counts each matching field. Returns the field and its reset time once one goes over the limit
  return async (req: Request, requested: RootField[]) => {
    for (const field of requested) {
      const counted =
        fields.includes(field.name) ||
        (field.checksPassword && whenCheckingPassword.includes(field.name));
      if (!counted) continue;
      const { totalHits, resetTime } = await store.increment(key(req, field));
      if (totalHits > limit) return { field, resetTime, per };
    }
    return undefined;
  };
};

// Limits sign-in, registration, password and reset operations, and the number of root fields in
// a request; every other operation passes straight through
export const createAuthRateLimit = () => {
  const counters = LIMITS.map(createCounter);

  return async (req: Request, res: Response, next: NextFunction) => {
    let requested: RootField[] | undefined;
    try {
      requested = rootFields(req);
    } catch (err) {
      if (!(err instanceof TooManyRootFields)) return next(err);
      authLog.warn({ event: 'too_many_root_fields', ip: req.ip }, 'Too many root fields');
      return sendError(res, 400, `A request can call at most ${MAX_ROOT_FIELDS} operations.`, {
        code: 'BAD_REQUEST'
      });
    }
    if (!requested?.length) return next();

    try {
      for (const count of counters) {
        const blocked = await count(req, requested);
        if (!blocked) continue;

        const retryAfter = Math.max(
          1,
          Math.ceil(((blocked.resetTime?.getTime() ?? Date.now()) - Date.now()) / 1000)
        );
        const minutes = Math.ceil(retryAfter / 60);
        authLog.warn(
          { event: 'rate_limited', field: blocked.field.name, per: blocked.per, ip: req.ip },
          'Too many attempts'
        );
        res.set('Retry-After', String(retryAfter));
        return sendError(
          res,
          429,
          `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
          { code: 'TOO_MANY_REQUESTS', retryAfter }
        );
      }
    } catch (err) {
      return next(err);
    }
    next();
  };
};
