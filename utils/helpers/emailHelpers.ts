import { CASE_INSENSITIVE_COLLATION } from '../../constants/caseInsensitiveCollation';
import { User } from '../../models/user/User';

// Emails are kept trimmed and lowercase, so one address is one account whatever capitals were typed
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

// Looked up case-insensitively, so accounts saved with capitals before emails were lowercased are
// still found
export const findUserByEmail = (email: string) =>
  User.findOne({ email: normalizeEmail(email) }).collation(CASE_INSENSITIVE_COLLATION);

// Same as findUserByEmail, for finding whoever else holds an address
export const findOtherUserByEmail = (email: string, excludeId: unknown) =>
  User.findOne({ email: normalizeEmail(email), _id: { $ne: excludeId } }).collation(
    CASE_INSENSITIVE_COLLATION
  );
