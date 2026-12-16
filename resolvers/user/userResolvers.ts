import type { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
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
  USER_EMAIL_NOT_FOUND,
  USER_EXISTS,
  USER_DELETE_FAILED,
  INVALID_CREDENTIALS,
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
  authLog,
  sendPasswordResetEmail
} from '../../utils';

const PASSWORD_RESET_EXPIRY_MINUTES = 60;

const createAccessToken = (user: UserDocument) =>
  jwt.sign(
    { userId: user.id, email: user.email, tv: user.tokenVersion ?? 0 },
    process.env.JWT_KEY as string,
    { expiresIn: '1h' }
  );

// Written on its own rather than through user.save(), which would clash with the session pushed
// by startSession
const signOutEverywhere = (user: UserDocument) =>
  User.updateOne({ _id: user._id }, { $set: { refreshTokens: [] } });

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
  if (continuing) {
    // Used tokens are kept for the grace period, then dropped
    await User.updateOne(
      { _id: user._id },
      {
        $pull: {
          refreshTokens: {
            usedAt: { $lt: new Date(Date.now() - REFRESH_GRACE_MS) },
            hash: { $ne: continuing.keepHash },
            $or: [{ family }, { hash: family }]
          }
        }
      }
    );
  }
  await User.updateOne(
    { _id: user._id },
    {
      $push: {
        refreshTokens: {
          $each: [{ hash: refresh.hash, expires: refresh.expires, family }],
          $slice: -MAX_REFRESH_TOKENS
        }
      }
    }
  );
  setRefreshCookie(req.res as Response, refresh.token);

  return { user, token: createAccessToken(user), tokenExpiration: 1 };
};

const getUser = async (id: string) => {
  const user = await User.findById(id);
  if (!user) {
    throw USER_NOT_FOUND(id);
  }
  return user;
};

const login = async (
  _: unknown,
  { email, password }: { email: string; password: string },
  req: Request
) => {
  // Saved trimmed, so a stray space when signing in still matches
  const user = await User.findOne({ email: email.trim() });
  if (!user) {
    authLog.warn({ event: 'login_failed', reason: 'unknown_email', ip: req.ip }, 'Sign in failed');
    throw USER_EMAIL_NOT_FOUND();
  }
  const isEqual = await bcrypt.compare(password, user.password);
  if (!isEqual) {
    authLog.warn(
      { event: 'login_failed', reason: 'wrong_password', userId: user.id, ip: req.ip },
      'Sign in failed'
    );
    throw INVALID_CREDENTIALS();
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

// Registration. A new user always starts without a budget, which is made afterwards with
// createBudget.
const createUser = async (user: RegisterInput) => {
  user = parseInput(newUser, user);
  validatePassword(user.password);

  const existingUser = await User.findOne({ email: user.email });
  if (existingUser) {
    throw USER_EXISTS();
  }
  const hashedPassword = await bcrypt.hash(user.password, 12);

  const createdUser = new User({
    firstName: user.firstName,
    surname: user.surname,
    email: user.email,
    password: hashedPassword
  });
  await createdUser.save();
  authLog.info({ event: 'registered', userId: createdUser.id }, 'Registered');
};

// Always succeeds so the response doesn't reveal whether an account exists for the email
const requestPasswordReset = async (_: unknown, { email }: { email: string }) => {
  const user = await User.findOne({ email: email });
  if (!user) {
    return { success: true };
  }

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
  const user = await findUserByResetToken(token);
  if (!user) {
    throw PASSWORD_RESET_TOKEN_INVALID();
  }

  validatePassword(password);

  user.password = await bcrypt.hash(password, 12);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  user.passwordResetTokenHash = undefined;
  user.passwordResetExpires = undefined;
  await user.save();
  // Whoever knew the old password is signed out everywhere
  await signOutEverywhere(user);
  authLog.info({ event: 'password_reset', userId: user.id, ip: req.ip }, 'Password reset');

  return startSession(user, req);
};

// Acts on the user the token belongs to, so nobody can change someone else's details
const updateCurrentUser = async (
  _: unknown,
  { input }: { input: UserDetailsInput },
  req: Request
) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);

  const { firstName, surname, email } = parseInput(userDetails, input);
  const taken = await User.findOne({ email, _id: { $ne: user._id } });
  if (taken) {
    throw USER_EXISTS();
  }

  user.firstName = firstName;
  user.surname = surname;
  user.email = email;
  user.increment();
  await user.save();

  return { user, success: true };
};

const changePassword = async (
  _: unknown,
  { currentPassword, newPassword }: { currentPassword: string; newPassword: string },
  req: Request
) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);

  const isEqual = await bcrypt.compare(currentPassword, user.password);
  if (!isEqual) {
    throw INVALID_CREDENTIALS();
  }
  validatePassword(newPassword);

  user.password = await bcrypt.hash(newPassword, 12);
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
// after use: two tabs refreshing together, or a retry after a lost reply, are given a new session
// rather than signed out. Presenting a used token after that ends the whole session.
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
  // Marking the token used is what claims it, so two requests can't both take the normal path
  const claimed = await User.findOneAndUpdate(
    { refreshTokens: { $elemMatch: { hash, expires: { $gt: now }, usedAt: { $exists: false } } } },
    { $set: { 'refreshTokens.$.usedAt': now } }
  );
  if (claimed) {
    const entry = claimed.refreshTokens?.find(t => t.hash === hash);
    return startSession(claimed, req, { family: entry?.family ?? hash, keepHash: hash });
  }

  const user = await User.findOne({
    refreshTokens: { $elemMatch: { hash, expires: { $gt: now }, usedAt: { $exists: true } } }
  });
  const used = user?.refreshTokens?.find(t => t.hash === hash);
  if (user && used?.usedAt) {
    const family = used.family ?? hash;
    if (now.getTime() - used.usedAt.getTime() <= REFRESH_GRACE_MS) {
      // Not a second session: the replacement is the one the first use handed out, so the cookie is
      // set to that again, unless it has been used since, when the browser's is already newer. It's
      // never cleared here, as the other request may have set the cookie in use.
      const next = createRefreshToken(hash);
      const successor = user.refreshTokens?.find(t => t.hash === next.hash);
      // (it may not be stored yet if the first request is still finishing)
      if (!successor?.usedAt) setRefreshCookie(req.res as Response, next.token);
      return { user, token: createAccessToken(user), tokenExpiration: 1 };
    }
    // Used, and not recently: a copy of the cookie is in use somewhere, so end this session
    await User.updateOne(
      { _id: user._id },
      { $pull: { refreshTokens: { $or: [{ family }, { hash: family }] } } }
    );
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

const logout = async (_: unknown, _1: unknown, req: Request) => {
  const token = readRefreshCookie(req);
  if (token) {
    const hash = hashToken(token);
    // The whole session, so a token used moments ago can't carry on for the grace period
    const user = await User.findOne({ 'refreshTokens.hash': hash });
    const family = user?.refreshTokens?.find(t => t.hash === hash)?.family ?? hash;
    await User.updateOne(
      { 'refreshTokens.hash': hash },
      { $pull: { refreshTokens: { $or: [{ hash }, { family }, { hash: family }] } } }
    );
  }
  clearRefreshCookie(req.res as Response);
  return { success: true };
};

// Cancels every access token already handed out, and every refresh token, on every device
const logoutEverywhere = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
  await User.updateOne(
    { _id: req.userId },
    { $set: { refreshTokens: [] }, $inc: { tokenVersion: 1 } }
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

// Deletes the signed-in user and everything on their budget. It takes no id, so it can only ever
// remove the caller.
const markTourSeen = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
  const user = await getUser(req.userId as string);
  user.tourSeen = true;
  user.increment();
  await user.save();

  return { user, success: true };
};

const deleteCurrentUser = async (_: unknown, _1: unknown, req: Request) => {
  checkAuth(req);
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
