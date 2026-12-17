import mongoose, { Schema, Types, type HydratedDocument } from 'mongoose';
import { CASE_INSENSITIVE_COLLATION } from '../../constants/caseInsensitiveCollation';
import { ThemePreference } from '../../constants/user/themePreference';

export interface User {
  firstName?: string;
  surname?: string;
  email: string;
  password: string;
  budget?: Types.ObjectId;
  // Only a hash of the emailed reset token is stored, so a leaked database can't be used to reset passwords
  passwordResetTokenHash?: string;
  passwordResetExpires?: Date;
  // One per signed-in device; only a hash of the token held in that device's cookie is stored
  // family is shared by every token handed out on one device's session since it signed in
  refreshTokens?: { hash: string; expires: Date; family?: string }[];
  // Tokens already used, kept until they would have expired so a repeat is recognised: shortly after
  // use it's let through, later it means a copy is in use and the session is ended
  spentRefreshTokens?: { hash: string; family: string; usedAt: Date; expires: Date }[];
  // Access tokens carry the version they were issued under. Raising it cancels every token already
  // issued, which is how signing out everywhere takes effect straight away.
  tokenVersion?: number;
  // Not chosen yet when unset, so a new device keeps whatever it already shows
  theme?: ThemePreference;
  accent?: string;
  // Set once the first-time tour has been offered, so another device doesn't offer it again
  tourSeen?: boolean;
}

const UserSchema = new Schema<User>({
  firstName: String,
  surname: String,
  email: {
    type: String,
    required: true,
    lowercase: true,
    trim: true
  },
  password: {
    type: String,
    required: true
  },
  budget: {
    type: Schema.Types.ObjectId,
    ref: 'Budget'
  },
  passwordResetTokenHash: String,
  passwordResetExpires: Date,
  refreshTokens: {
    type: [
      {
        _id: false,
        hash: { type: String, required: true },
        expires: { type: Date, required: true },
        family: String
      }
    ],
    default: []
  },
  spentRefreshTokens: {
    type: [
      {
        _id: false,
        hash: { type: String, required: true },
        family: { type: String, required: true },
        usedAt: { type: Date, required: true },
        expires: { type: Date, required: true }
      }
    ],
    default: []
  },
  tokenVersion: { type: Number, default: 0 },
  theme: { type: String, enum: Object.values(ThemePreference) },
  accent: String,
  tourSeen: { type: Boolean, default: false }
});

// Add indexes to the schema
UserSchema.index({ email: 1 }, { unique: true }); // Stops the same exact email being saved twice
// Lets the case-insensitive email lookups use an index. Not unique: older accounts may differ only
// by capitals, and a unique one would fail to build until they are sorted out.
UserSchema.index({ email: 1 }, { name: 'email_ci', collation: CASE_INSENSITIVE_COLLATION });
UserSchema.index({ passwordResetTokenHash: 1 }, { sparse: true }); // For looking up a reset link's user
UserSchema.index({ 'refreshTokens.hash': 1 }); // For looking up the user a refresh cookie belongs to
UserSchema.index({ 'spentRefreshTokens.hash': 1 }); // And the user a used one belonged to

// Create and export the model using the schema
export const User = mongoose.model<User>('User', UserSchema);

export type UserDocument = HydratedDocument<User>;
