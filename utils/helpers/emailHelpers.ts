import { User } from '../../models/user/User';

// Emails are kept trimmed and lowercase, so one address is one account whatever capitals were typed
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

// Case-insensitive, so accounts saved with capitals before emails were lowercased are still found
export const EMAIL_COLLATION = { locale: 'en', strength: 2 } as const;

export const findUserByEmail = (email: string) =>
  User.findOne({ email: normalizeEmail(email) }).collation(EMAIL_COLLATION);

// Same as findUserByEmail, for finding whoever else holds an address
export const findOtherUserByEmail = (email: string, excludeId: unknown) =>
  User.findOne({ email: normalizeEmail(email), _id: { $ne: excludeId } }).collation(
    EMAIL_COLLATION
  );

// Groups of accounts whose emails are the same once lowercased. These can't be lowercased until one
// of each group is dealt with.
export const findEmailClashes = <T extends { email: string }>(users: T[]) => {
  const groups = new Map<string, T[]>();
  for (const user of users) {
    const key = normalizeEmail(user.email);
    groups.set(key, [...(groups.get(key) ?? []), user]);
  }
  return [...groups]
    .filter(([, group]) => group.length > 1)
    .map(([email, group]) => ({ email, users: group }));
};
