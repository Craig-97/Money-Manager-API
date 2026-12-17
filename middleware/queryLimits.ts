import {
  GraphQLError,
  Kind,
  type DocumentNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationContext
} from 'graphql';

// The most fields one operation may select in all, at any depth, aliases and fragments included.
// This is what stops one root field being asked for many times over under aliases further down.
// How many root fields one request may call is capped earlier, by the rate limiter.
// The app's largest operation selects 114
export const MAX_FIELDS = 500;
// How deeply fields may nest, counting a root field as 1. The app's deepest operation is 6
export const MAX_DEPTH = 12;

const isIntrospection = (name: string) => name.startsWith('__');
// Fields that read the schema. __typename costs nothing, so it isn't one
const readsSchema = (name: string) => isIntrospection(name) && name !== '__typename';

/*
 * A GraphQL validation rule that refuses operations asking for more than the limits above, before
 * any of them run. Without it, one small request could call the same field hundreds of times, each
 * one a database read. Fragments count wherever they're spread, and each is measured once however
 * often it's spread, so a chain of fragments can't make the rule itself slow. Reading the schema
 * counts as fields but is left out of the depth, since its own query nests deeply, so tools that
 * read the schema keep working where introspection is enabled.
 */
export const queryLimits = (context: ValidationContext) => {
  const document: DocumentNode = context.getDocument();
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }

  // Each fragment measured once. A fragment inside itself, which another rule reports, counts as 0
  const fieldCounts = new Map<string, number>();
  const depths = new Map<string, number>();
  const measuring = new Set<string>();

  const countFields = (set: SelectionSetNode): number => {
    let total = 0;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        total += 1 + (selection.selectionSet ? countFields(selection.selectionSet) : 0);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        total += countFields(selection.selectionSet);
      } else {
        total += inFragment(selection.name.value, fieldCounts, countFields);
      }
      if (total > MAX_FIELDS) return total;
    }
    return total;
  };

  const measureDepth = (set: SelectionSetNode): number => {
    let deepest = 0;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        if (readsSchema(selection.name.value)) continue;
        deepest = Math.max(
          deepest,
          1 + (selection.selectionSet ? measureDepth(selection.selectionSet) : 0)
        );
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        deepest = Math.max(deepest, measureDepth(selection.selectionSet));
      } else {
        deepest = Math.max(deepest, inFragment(selection.name.value, depths, measureDepth));
      }
    }
    return deepest;
  };

  const inFragment = (
    name: string,
    memo: Map<string, number>,
    measure: (set: SelectionSetNode) => number
  ): number => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    const fragment = fragments.get(name);
    if (!fragment || measuring.has(name)) return 0;
    measuring.add(name);
    const result = measure(fragment.selectionSet);
    measuring.delete(name);
    memo.set(name, result);
    return result;
  };

  return {
    OperationDefinition(operation: { selectionSet: SelectionSetNode }) {
      if (countFields(operation.selectionSet) > MAX_FIELDS) {
        context.reportError(
          new GraphQLError(`An operation may select at most ${MAX_FIELDS} fields in all`)
        );
      }
      const depth = measureDepth(operation.selectionSet);
      if (depth > MAX_DEPTH) {
        context.reportError(
          new GraphQLError(`An operation may nest fields at most ${MAX_DEPTH} levels deep`)
        );
      }
    }
  };
};
