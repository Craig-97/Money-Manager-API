// Whether a save failed because of the unique index on this field: MongoDB's duplicate key error
// (code 11000), whose keyPattern names the fields of the index that refused it
export const isDuplicateKey = (error: unknown, field: string) => {
  const { code, keyPattern } = (error ?? {}) as { code?: number; keyPattern?: object };
  return code === 11000 && !!keyPattern && field in keyPattern;
};
