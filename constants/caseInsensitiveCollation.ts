// How text is compared where letters in either case are the same ("Gym" and "gym", or two
// spellings of one email) but accents still tell values apart. Used by the unique indexes on
// payment names and emails, and the lookups that go with them.
export const CASE_INSENSITIVE_COLLATION = { locale: 'en', strength: 2 } as const;
