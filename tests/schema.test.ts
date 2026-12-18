import {
  GraphQLObjectType,
  GraphQLOutputType,
  isListType,
  isNonNullType,
  isObjectType
} from 'graphql';
import { schema } from '../schema';

// Why a field's type breaks the [Type!]! rule for lists, or null when it keeps to it
const listProblem = (type: GraphQLOutputType, nullable = true): string | null => {
  if (isNonNullType(type)) return listProblem(type.ofType, false);
  if (!isListType(type)) return null;
  if (nullable) return 'the list can be null';
  if (!isNonNullType(type.ofType)) return 'its items can be null';
  return listProblem(type.ofType);
};

const objectTypes = Object.values(schema.getTypeMap()).filter(
  (type): type is GraphQLObjectType => isObjectType(type) && !type.name.startsWith('__')
);

describe('schema', () => {
  it('has no output list that can be null or hold nulls', () => {
    const problems = objectTypes.flatMap(type =>
      Object.values(type.getFields()).flatMap(field => {
        const problem = listProblem(field.type);
        return problem ? [`${type.name}.${field.name} (${field.type}): ${problem}`] : [];
      })
    );
    expect(problems).toEqual([]);
  });

  it('has no budget on the user response, which nothing fills in', () => {
    const fields = (schema.getType('UserResponse') as GraphQLObjectType).getFields();
    expect(Object.keys(fields).sort()).toEqual(['success', 'user']);
  });

  it('keeps the descriptions through the merge', () => {
    const fields = (name: string) => (schema.getType(name) as GraphQLObjectType).getFields();
    const argument = (type: string, field: string, name: string) =>
      fields(type)[field].args.find(arg => arg.name === name)?.description;

    expect(fields('Budget').nonWorkingDay.description).toMatch(/weekend or bank holiday/);
    expect(fields('Mutation').markPaymentsUnpaid.description).toMatch(
      /Undoes the pay or skip given/
    );
    expect(fields('Account').history.description).toMatch(/newest first/);
    expect(argument('Account', 'history', 'limit')).toMatch(/up to 200; 50 by default/);
    expect(argument('RecurringPayment', 'history', 'year')).toMatch(/one year/);
    expect(fields('ReminderState').key.description).toBe(
      `What it's about and the date it's for, e.g. "due:<payment id>:2026-10-09"`
    );
    expect(schema.getType('AccountInterest')?.description).toMatch(/savings account's interest/);
  });
});
