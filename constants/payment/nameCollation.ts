// How payment names are compared: letters in either case are the same name ("Gym" and "gym"), but
// accents still tell names apart. Used by the unique indexes and the checks that go with them.
export const NAME_COLLATION = { locale: 'en', strength: 2 } as const;
