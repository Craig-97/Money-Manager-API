import { GraphQLError, GraphQLObjectType, getNamedType } from 'graphql';
import { DateScalar, DateTimeScalar } from '../../resolvers/common';
import { schema } from '../../schema';

describe('Date', () => {
  it('sends a day stored as midnight UTC as YYYY-MM-DD, in summer and winter', () => {
    expect(DateScalar.serialize(new Date('2026-07-01T00:00:00Z'))).toBe('2026-07-01');
    expect(DateScalar.serialize(new Date('2026-01-01T00:00:00Z'))).toBe('2026-01-01');
    expect(DateScalar.serialize(new Date('2028-02-29T00:00:00Z'))).toBe('2028-02-29');
  });

  it('never moves the day with the time zone the server runs in', () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ['America/Los_Angeles', 'Pacific/Auckland']) {
        process.env.TZ = tz;
        expect(DateScalar.serialize(new Date('2026-07-01T00:00:00Z'))).toBe('2026-07-01');
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('refuses something that is not a date', () => {
    expect(() => DateScalar.serialize('soon')).toThrow(GraphQLError);
    expect(() => DateScalar.serialize(new Date('nope'))).toThrow(GraphQLError);
  });

  it('reads only a real YYYY-MM-DD day', () => {
    expect(DateScalar.parseValue('2026-06-30')).toBe('2026-06-30');
    for (const bad of ['2026-02-31', '2026-6-30', '2026-06-30T00:00:00Z', '1782777600000', 5]) {
      expect(() => DateScalar.parseValue(bad)).toThrow('YYYY-MM-DD');
    }
  });
});

describe('DateTime', () => {
  it('sends an instant as an ISO 8601 timestamp in UTC', () => {
    expect(DateTimeScalar.serialize(new Date('2026-06-30T09:15:00Z'))).toBe(
      '2026-06-30T09:15:00.000Z'
    );
  });

  it('reads an ISO 8601 timestamp back to the same moment', () => {
    expect(DateTimeScalar.parseValue('2026-06-30T10:15:00+01:00')).toEqual(
      new Date('2026-06-30T09:15:00Z')
    );
    expect(() => DateTimeScalar.parseValue(1782777600000)).toThrow(GraphQLError);
    expect(() => DateTimeScalar.parseValue('whenever')).toThrow(GraphQLError);
  });
});

describe('dates in the schema', () => {
  const outputFields = Object.values(schema.getTypeMap())
    .filter((type): type is GraphQLObjectType => type instanceof GraphQLObjectType)
    .filter(type => !type.name.startsWith('__') && !['Query', 'Mutation'].includes(type.name))
    .flatMap(type => Object.values(type.getFields()).map(field => ({ type, field })));

  it('has no output date left as text', () => {
    const DATE_NAME = /(Date|At|On|Until|dates)$|^date$/;
    const problems = outputFields
      .filter(
        ({ field }) => DATE_NAME.test(field.name) && getNamedType(field.type).name === 'String'
      )
      .map(({ type, field }) => `${type.name}.${field.name}`);
    expect(problems).toEqual([]);
  });

  it('gives every date field one of the two date types', () => {
    const typeOf = (name: string, field: string) =>
      String((schema.getType(name) as GraphQLObjectType).getFields()[field].type);
    expect(typeOf('RecurringPayment', 'nextDueDate')).toBe('Date');
    expect(typeOf('RecurringPayment', 'firstPaymentDate')).toBe('Date!');
    expect(typeOf('PaymentRecord', 'dates')).toBe('[Date!]!');
    expect(typeOf('Account', 'balanceUpdatedAt')).toBe('DateTime!');
    expect(typeOf('OneOffPayment', 'paidAt')).toBe('DateTime');
  });
});
