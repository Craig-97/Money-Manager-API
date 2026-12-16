import type { Request, Response } from 'express';
import crypto from 'crypto';
import { hash as hashPassword, verify as verifyPassword } from '@node-rs/bcrypt';
import jwt from 'jsonwebtoken';
import { ThemePreference } from '../../constants/user/themePreference';
import { checkAuth } from '../../middleware/isAuth';
import { Budget } from '../../models/budget/Budget';
import { Account } from '../../models/account/Account';
import { AccountRecord } from '../../models/account/AccountRecord';
import { User, type UserDocument } from '../../models/user/User';
import { Note } from '../../models/note/Note';
import { OneOffPayment } from '../../models/payment/OneOffPayment';
import { Payday } from '../../models/payday/Payday';
import { RecurringPayment } from '../../models/payment/RecurringPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { ReminderState } from '../../models/reminder/ReminderState';
import type { RegisterInput, UserDetailsInput } from '../../types/user/userTypes';
import {
  USER_NOT_FOUND,
  USER_EXISTS,
  USER_DELETE_FAILED,
  INVALID_CREDENTIALS,
  INVALID_LOGIN,
  CURRENT_PASSWORD_REQUIRED,
  PASSWORD_RESET_TOKEN_INVALID,
  REFRESH_TOKEN_INVALID,
  MAX_REFRESH_TOKENS,
  REFRESH_GRACE_MS,
  createRefreshToken,
  hashToken,
  readRefreshCookie,
  setRefreshCookie,
  clearRefreshCookie,
  withTransaction,
  validatePassword,
  validateAccent,
  parseInput,
  userDetails,
  newUser,
  findUserByEmail,
  findOtherUserByEmail,
  authLog,
  sendPasswordResetEmail,
  sendEmailChangedEmail,
  logger
} from '../../utils';

const PASSWORD_RESET_EXPIRY_MINUTES = 60;

// Short, because a token can't be taken back once issued: after signing out one still works until it
// expires. The app swaps an expired one for a new one with the refresh cookie, unseen.
export const ACCESS_TOKEN_MINUTES = 15;

// In hours, as the app has always read it
const ACCESS_TOKEN_HOURS = ACCESS_TOKEN_MINUTES / 60;

const createAccessToken = (user: UserDocument) =>
  jwt.sign(
    { userId: user.id, email: user.email, tv: user.tokenVersion ?? 0 },
    process.env.JWT_KEY as string,
    { expiresIn: `${ACCESS_TOKEN_MINUTES}m` }
  );

// Written on its own rather than through user.save(), which would clash with the session pushed
// by startSession
const signOutEverywhere = (user: UserDocument) =>
  User.updateOne({ _id: user._id }, { $set: { refreshTokens: [], spentRefreshTokens: [] } });

// Ends every other device's session but keeps this one: the refresh token in this request's cookie
const signOutOtherDevices = (user: UserDocument, req: Request) => {
  const current = readRefreshCookie(req);
  return current
    ? User.updateOne(
        { _id: user._id },
        { $pull: { refreshTokens: { hash: { $ne: hashToken(current) } } } }
      )
    : signOutEverywhere(user);
};

// Starts a session on this device: a short-lived access token for the client to hold in memory, and
// a long-lived refresh token that only ever lives in an httpOnly cookie
const startSession = async (
  user: UserDocument,
  req: Request,
  // Set when this continues an existing session; a new sign-in starts its own family
  continuing?: { family: string; keepHash: string }
) => {
  const refresh = createRefreshToken(continuing?.keepHash);
  const family = continuing?.family ?? refresh.hash;
  const { matchedCount } = await User.updateOne(
    {
      _id: user._id,
      // The used token this continues must still be on record. If the session was ended in the
      // meantime (signed out, or the token reused) it isn't, and no new token is stored.
      ...(continuing && { 'spentRefreshTokens.hash': continuing.keepHash })
    },
    {
      $push: {
        refreshTokens: {
          $each: [{ hash: refresh.hash, expires: refresh.expires, family }],
          $slice: -MAX_REFRESH_TOKENS
        }
      },
      $pull: { spentRefreshTokens: { expires: { $lt: new Date() } } }
    }
  );
  if (!matchedCount) {
    clearRefreshCookie(req.res as Response);
    throw REFRESH_TOKEN_INVALID();
  }
  setRefreshCookie(req.res as Response, refresh.token);

  return { user, token: createAccessToken(user), tokenExpiration: ACCESS_TOKEN_HOURS };
};

// Ends one device's session: its live token and every used one, so none can be presented again
const endSessionFamily = (userId: unknown, family: string) =>
  User.updateOne(
    { _id: userId },
    {
      $pull: {
        refreshTokens: { $or: [{ family }, { hash: family }] },
        spentRefreshTokens: { family }
      }
    }
  );

// How long a repeat waits for the first request to finish storing its new token
const REPEAT_RETRIES = 5;
const REPEAT_RETRY_MS = 100;

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const getUser = async (id: string) => {
  const user = await User.findById(id);
  if (!user) {
    throw USER_NOT_FOUND(id);
  }
  return user;
};

export const PASSWORD_HASH_COST = 12;

// Compared against when no account has the email, so an unknown email takes as long to refuse as a
// wrong password does. Made on first use and kept, so a failure can't surface as an unhandled
// rejection at startup; a failed attempt is dropped so the next sign in tries again.
let dummyHash: Promise<string> | undefined;
export const dummyPasswordHash = () => {
  dummyHash ??= hashPassword('not-a-real-password', { cost: PASSWORD_HASH_COST }).catch(error => {
    dummyHash = undefined;
    throw error;
  });
  return dummyHash;
};

const login = async (
  _: unknown,
  { email, password }: { email: string; password: string },
  req: Request
) => {
  const user = await findUserByEmail(email);
  if (!user) {
    await verifyPassword(password, await dummyPasswordHash());
    authLog.warn({ event: 'login_failed', reason: 'unknown_email', ip: req.ip }, 'Sign in failed');
    // The same error as a wrong password, so sign in can't be used to find out who has an account
    throw INVALID_LOGIN();
  }
  const isEqual = await verifyPassword(password, user.password);
  if (!isEqual) {
    authLog.warn(
      { event: 'login_failed', reason: 'wrong_password', userId: user.id, ip: req.ip },
      'Sign in failed'
    );
    throw INVALID_LOGIN();
  }
  authLog.info({ event: 'login', userId: user.id, ip: req.ip }, 'Signed in');
  return startSession(user, req);
};

const tokenFindUser = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
  return getUser(req.userId as string);
};

const registerAndLogin = async (_: unknown, { input }: { input: RegisterInput }, req: Request) => {
  await createUser(input);
  return login(_, { email: input.email, password: input.password }, req);
};

// The email's unique index is the last word on two requests for one address at the same moment:
// the one that loses gets the same answer as if it had come second
const saveWithUniqueEmail = async (user: { save: () => Promise<unknown> }) => {
  try {
    await user.save();
  } catch (error) {
    const { code, keyPattern } = (error ?? {}) as { code?: number; keyPattern?: object };
    if (code === 11000 && keyPattern && 'email' in keyPattern) throw USER_EXISTS();
    throw error;
  }
};

// Registration. A new user always starts without a budget, which is made afterwards with
// createBudget.
const createUser = async (user: RegisterInput) => {
  user = parseInput(newUser, user);
  validatePassword(user.password);

  const existingUser = await findUserByEmail(user.email);
  if (existingUser) {
    throw USER_EXISTS();
  }
  const hashedPassword = await hashPassword(user.password, { cost: PASSWORD_HASH_COST });

  const createdUser = new User({
    firstName: user.firstName,
    surname: user.surname,
    email: user.email,
    password: hashedPassword
  });
  await saveWithUniqueEmail(createdUser);
  authLog.info({ event: 'registered', userId: createdUser.id }, 'Registered');
};

// Makes the reset token and emails the link. Runs after the response has gone, so how long the
// reply takes doesn't depend on whether the account exists or the email sends.
const sendPasswordReset = async (email: string) => {
  const user = await findUserByEmail(email);
  if (!user) return;

  // Requesting again replaces the previous token, so only the latest emailed link works
  const token = crypto.randomBytes(32).toString('hex');
  user.passwordResetTokenHash = hashToken(token);
  user.passwordResetExpires = new Date(Date.now() + PASSWORD_RESET_EXPIRY_MINUTES * 60 * 1000);
  await user.save();

  authLog.info({ event: 'password_reset_requested', userId: user.id }, 'Password reset requested');
  await sendPasswordResetEmail({
    to: user.email,
    firstName: user.firstName,
    token,
    expiresInMinutes: PASSWORD_RESET_EXPIRY_MINUTES
  });
};

// Always answers the same way straight away, so the response doesn't reveal whether an account
// exists for the email
const requestPasswordReset = async (_: unknown, { email }: { email: string }) => {
  sendPasswordReset(email).catch(error =>
    authLog.error({ event: 'password_reset_failed', err: error }, 'Password reset email failed')
  );
  return { success: true };
};

const findUserByResetToken = (token: string) =>
  User.findOne({
    passwordResetTokenHash: hashToken(token),
    passwordResetExpires: { $gt: new Date() }
  });

// Lets the reset page show an expired link before the user types a new password
const passwordResetTokenValid = async (_: unknown, { token }: { token: string }) => {
  const user = await findUserByResetToken(token);
  return { valid: Boolean(user), email: user?.email ?? null };
};

// Sets the new password, uses up the token and signs the user in
const resetPassword = async (
  _: unknown,
  { token, password }: { token: string; password: string },
  req: Request
) => {
  validatePassword(password);
  const hashedPassword = await hashPassword(password, { cost: PASSWORD_HASH_COST });

  // Clearing the token is what claims it: the match and the write are one step, so of two requests
  // with the same link only one finds a user
  const user = await User.findOneAndUpdate(
    { passwordResetTokenHash: hashToken(token), passwordResetExpires: { $gt: new Date() } },
    {
      $set: { password: hashedPassword },
      $unset: { passwordResetTokenHash: '', passwordResetExpires: '' },
      $inc: { tokenVersion: 1 }
    },
    { returnDocument: 'after' }
  );
  if (!user) {
    throw PASSWORD_RESET_TOKEN_INVALID();
  }
  // Whoever knew the old password is signed out everywhere
  await signOutEverywhere(user);
  authLog.info({ event: 'password_reset', userId: user.id, ip: req.ip }, 'Password reset');

  return startSession(user, req);
};

// Changing the email or deleting the account needs the current password, so a stolen or left-open
// session can't take the account over. A missing password gets its own code, for tabs opened
// before the password prompt existed
const confirmPassword = async (user: UserDocument, currentPassword?: string | null) => {
  if (!currentPassword) {
    throw CURRENT_PASSWORD_REQUIRED();
  }
  if (!(await verifyPassword(currentPassword, user.password))) {
    throw INVALID_CREDENTIALS();
  }
};

// Acts on the user the token belongs to, so nobody can change someone else's details. Name changes
// alone need no password; a different email does.
const updateCurrentUser = async (
  _: unknown,
  { input, currentPassword }: { input: UserDetailsInput; currentPassword?: string | null },
  req: Request
) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);

  const { firstName, surname, email } = parseInput(userDetails, input);
  const emailChanged = email !== user.email;
  if (emailChanged) {
    await confirmPassword(user, currentPassword);
    const taken = await findOtherUserByEmail(email, user._id);
    if (taken) {
      throw USER_EXISTS();
    }
  }

  const previousEmail = user.email;
  user.firstName = firstName;
  user.surname = surname;
  user.email = email;
  if (emailChanged) {
    // A reset link already sent to the old address must not work any more
    user.passwordResetTokenHash = undefined;
    user.passwordResetExpires = undefined;
  }
  user.increment();
  await saveWithUniqueEmail(user);

  if (emailChanged) {
    // Anyone else signed in, such as whoever held a stolen session, has to sign in again
    // The email has already changed, so a failure here is logged rather than reported as one
    await signOutOtherDevices(user, req).catch(error =>
      logger.error({ err: error, userId: user.id }, 'Could not sign out other devices')
    );
    authLog.info({ event: 'email_changed', userId: user.id, ip: req.ip }, 'Email changed');
    // Not awaited: the change stands even if the mail server is down
    sendEmailChangedEmail({ to: previousEmail, firstName, newEmail: email }).catch(error =>
      logger.error({ err: error, userId: user.id }, 'Could not send the email-changed notice')
    );
  }

  return { user, success: true };
};

const changePassword = async (
  _: unknown,
  { currentPassword, newPassword }: { currentPassword: string; newPassword: string },
  req: Request
) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);

  const isEqual = await verifyPassword(currentPassword, user.password);
  if (!isEqual) {
    throw INVALID_CREDENTIALS();
  }
  validatePassword(newPassword);

  user.password = await hashPassword(newPassword, { cost: PASSWORD_HASH_COST });
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  user.increment();
  await user.save();
  // Every other device is signed out; this one carries on with a fresh session
  await signOutEverywhere(user);
  await startSession(user, req);
  authLog.info({ event: 'password_changed', userId: user.id, ip: req.ip }, 'Password changed');

  return { user, success: true };
};

// Swaps the refresh cookie for a new access token and a new cookie. A refresh token works once, so a
// copied one stops working as soon as the real device has used it. The exception is a few seconds
// after use: two tabs refreshing together, or a retry after a lost reply, are answered with what the
// first use got rather than signed out. A used token presented after that ends the whole session.
const refreshSession = async (_: unknown, _1: unknown, req: Request) => {
  const token = readRefreshCookie(req);
  if (!token) {
    authLog.debug(
      { event: 'refresh_rejected', reason: 'no_cookie', ip: req.ip },
      'Session refresh rejected'
    );
    throw REFRESH_TOKEN_INVALID();
  }

  const hash = hashToken(token);
  const now = new Date();
  // Moving the token from live to used in one step is what claims it, so two requests can't both
  // take the normal path and a repeat always finds it in one place or the other
  const claimed = await User.findOneAndUpdate(
    { refreshTokens: { $elemMatch: { hash, expires: { $gt: now } } } },
    [
      {
        $set: {
          claim: {
            $first: { $filter: { input: '$refreshTokens', cond: { $eq: ['$$this.hash', hash] } } }
          }
        }
      },
      {
        $set: {
          spentRefreshTokens: {
            $concatArrays: [
              { $ifNull: ['$spentRefreshTokens', []] },
              [
                {
                  hash,
                  family: { $ifNull: ['$claim.family', hash] },
                  usedAt: now,
                  expires: '$claim.expires'
                }
              ]
            ]
          },
          refreshTokens: {
            $filter: { input: '$refreshTokens', cond: { $ne: ['$$this.hash', hash] } }
          }
        }
      },
      { $unset: 'claim' }
    ],
    { updatePipeline: true }
  );
  if (claimed) {
    const entry = claimed.refreshTokens?.find(t => t.hash === hash);
    return startSession(claimed, req, { family: entry?.family ?? hash, keepHash: hash });
  }

  const user = await User.findOne({
    spentRefreshTokens: { $elemMatch: { hash, expires: { $gt: now } } }
  });
  const used = user?.spentRefreshTokens?.find(t => t.hash === hash);
  if (user && used) {
    if (now.getTime() - used.usedAt.getTime() <= REFRESH_GRACE_MS) {
      return answerRepeat(user, hash, req);
    }
    // Used, and not recently: a copy of the cookie is in use somewhere, so end this session
    await endSessionFamily(user._id, used.family);
    authLog.warn(
      { event: 'refresh_reuse', userId: user.id, ip: req.ip },
      'Used refresh token presented again, session ended'
    );
    clearRefreshCookie(req.res as Response);
    throw REFRESH_TOKEN_INVALID();
  }

  // Expired, signed out, or never issued
  authLog.warn(
    { event: 'refresh_rejected', reason: 'unknown_token', ip: req.ip },
    'Session refresh rejected'
  );
  clearRefreshCookie(req.res as Response);
  throw REFRESH_TOKEN_INVALID();
};

// A used token presented again within the grace period gets a new access token and the cookie its
// first use set, so no second session is made. That cookie is only set again while it's still
// unused, so an answer arriving late can't put an older one over a newer one. Without it on record
// (the first request died, or is still finishing) the request is refused but the cookie is left.
const answerRepeat = async (first: UserDocument, hash: string, req: Request) => {
  const next = createRefreshToken(hash);
  let user: UserDocument | null = first;
  for (let attempt = 0; user; attempt++) {
    if (user.refreshTokens?.some(t => t.hash === next.hash)) {
      setRefreshCookie(req.res as Response, next.token);
      return { user, token: createAccessToken(user), tokenExpiration: ACCESS_TOKEN_HOURS };
    }
    if (user.spentRefreshTokens?.some(t => t.hash === next.hash)) {
      // Already used since, so the browser has a newer cookie than this one
      return { user, token: createAccessToken(user), tokenExpiration: ACCESS_TOKEN_HOURS };
    }
    if (attempt >= REPEAT_RETRIES) break;
    await wait(REPEAT_RETRY_MS);
    user = await User.findById(first._id);
  }
  throw REFRESH_TOKEN_INVALID();
};

const logout = async (_: unknown, _1: unknown, req: Request) => {
  const token = readRefreshCookie(req);
  if (token) {
    const hash = hashToken(token);
    // The whole session, so a token used moments ago can't carry on for the grace period
    const user = await User.findOne({
      $or: [{ 'refreshTokens.hash': hash }, { 'spentRefreshTokens.hash': hash }]
    });
    const family =
      user?.refreshTokens?.find(t => t.hash === hash)?.family ??
      user?.spentRefreshTokens?.find(t => t.hash === hash)?.family ??
      hash;
    if (user) await endSessionFamily(user._id, family);
  }
  clearRefreshCookie(req.res as Response);
  return { success: true };
};

// Cancels every access token already handed out, and every refresh token, on every device
const logoutEverywhere = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
  await User.updateOne(
    { _id: req.userId },
    { $set: { refreshTokens: [], spentRefreshTokens: [] }, $inc: { tokenVersion: 1 } }
  );
  clearRefreshCookie(req.res as Response);
  authLog.info(
    { event: 'logout_everywhere', userId: req.userId, ip: req.ip },
    'Signed out everywhere'
  );
  return { success: true };
};

const updatePreferences = async (
  _: unknown,
  { theme, accent }: { theme?: ThemePreference | null; accent?: string | null },
  req: Request
) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);

  if (accent) validateAccent(accent);
  if (theme) user.theme = theme;
  if (accent) user.accent = accent.toUpperCase();
  user.increment();
  await user.save();

  return { user, success: true };
};

// Deletes a user and everything on their budget
const deleteUserAndBudget = (id: string) =>
  withTransaction(async session => {
    const user = await User.findById(id).session(session);
    if (!user) {
      throw USER_NOT_FOUND(id);
    }

    // Everything on the budget is found by its own budget field, so nothing can be left behind
    if (user.budget) {
      const budget = user.budget;
      await Note.deleteMany({ budget }).session(session);
      await OneOffPayment.deleteMany({ budget }).session(session);
      await RecurringPayment.deleteMany({ budget }).session(session);
      await PaymentRecord.deleteMany({ budget }).session(session);
      await Payday.deleteMany({ budget }).session(session);
      await ReminderState.deleteMany({ budget }).session(session);
      await Account.deleteMany({ budget }).session(session);
      await AccountRecord.deleteMany({ budget }).session(session);
      await Budget.deleteOne({ _id: budget }).session(session);
    }

    const response = await User.deleteOne({ _id: id }).session(session);
    if (response.deletedCount !== 1) {
      throw USER_DELETE_FAILED();
    }

    return { success: true };
  });

const markTourSeen = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);
  user.tourSeen = true;
  user.increment();
  await user.save();

  return { user, success: true };
};

// Deletes the signed-in user and everything on their budget. It takes no id, so it can only ever
// remove the caller.
const deleteCurrentUser = async (
  _: unknown,
  { currentPassword }: { currentPassword?: string | null },
  req: Request
) => {
  checkAuth(req);
  await confirmPassword(await getUser(req.userId as string), currentPassword);
  const result = await deleteUserAndBudget(req.userId as string);
  clearRefreshCookie(req.res as Response);
  authLog.info({ event: 'account_deleted', userId: req.userId, ip: req.ip }, 'User deleted');
  return result;
};

export const userResolvers = {
  Query: {
    tokenFindUser,
    passwordResetTokenValid
  },
  Mutation: {
    login,
    refreshSession,
    logout,
    logoutEverywhere,
    updatePreferences,
    markTourSeen,
    registerAndLogin,
    requestPasswordReset,
    resetPassword,
    updateCurrentUser,
    changePassword,
    deleteCurrentUser
  }
};
