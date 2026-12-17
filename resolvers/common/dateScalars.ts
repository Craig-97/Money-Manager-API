import { GraphQLError, GraphQLScalarType, Kind } from 'graphql';
import { isoDate } from '../../utils/validation';

/*
 * The two date formats in the schema.
 *
 * Date is a calendar day, "2026-06-30", with no time or time zone. Days are stored as midnight UTC
 * on the UK's day, so reading the UTC date back gives the same day whatever zone anyone is in.
 *
 * DateTime is an instant, "2026-06-30T09:15:00.000Z" (ISO 8601, always UTC), for when something
 * happened rather than which day it falls on.
 */

const asDate = (value: unknown, scalar: string) => {
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) {
    throw new GraphQLError(`${scalar} cannot represent an invalid date`);
  }
  return date;
};

const isDay = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 10 && isoDate.safeParse(value).success;

const parseDay = (value: unknown) => {
  if (!isDay(value)) throw new GraphQLError('Dates must be real dates in the format YYYY-MM-DD');
  return value;
};

export const DateScalar = new GraphQLScalarType<string, string>({
  name: 'Date',
  description: 'A calendar day as YYYY-MM-DD, with no time or time zone',
  serialize: value => asDate(value, 'Date').toISOString().slice(0, 10),
  parseValue: parseDay,
  parseLiteral: ast => parseDay(ast.kind === Kind.STRING ? ast.value : null)
});

export const DateTimeScalar = new GraphQLScalarType<Date, string>({
  name: 'DateTime',
  description: 'A moment in time as an ISO 8601 timestamp in UTC, like 2026-06-30T09:15:00.000Z',
  serialize: value => asDate(value, 'DateTime').toISOString(),
  parseValue: value => {
    if (typeof value !== 'string') throw new GraphQLError('DateTime must be an ISO 8601 string');
    return asDate(value, 'DateTime');
  },
  parseLiteral: ast => {
    if (ast.kind !== Kind.STRING) throw new GraphQLError('DateTime must be an ISO 8601 string');
    return asDate(ast.value, 'DateTime');
  }
});

export const dateResolvers = { Date: DateScalar, DateTime: DateTimeScalar };
