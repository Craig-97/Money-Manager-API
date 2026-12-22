import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { isValidObjectId, type ClientSession, type Types } from 'mongoose';
import { Budget } from '../models/budget/Budget';
import { User } from '../models/user/User';
import { authLog } from '../utils/logger';
import { FORBIDDEN, TOKEN_EXPIRED, TOKEN_INVALID, TOKEN_REVOKED } from '../utils/errors';

export const isAuth = async (req: Request, _: Response, next: NextFunction) => {
  const authHeader = req.get('Authorization');
  const token = authHeader?.split(' ')[1];
  req.isAuth = false;
  req.isExpired = false;
  req.isRevoked = false;

  // Check auth header with token has been passed in request
  if (!authHeader || !token || token === '') {
    return next();
  }

  // Check auth token hasn't expired
  let decodedToken: string | jwt.JwtPayload;
  try {
    decodedToken = jwt.verify(token, process.env.JWT_KEY as string);
  } catch (err) {
    if (err instanceof Error && err.message === 'jwt expired') {
      req.isExpired = true;
    } else {
      // Not signed by this API, or tampered with
      authLog.warn({ event: 'token_invalid', ip: req.ip }, 'Invalid access token');
    }
    return next();
  }

  // Check decoded token is actually returned
  if (!decodedToken) {
    return next();
  }

  const userId = (decodedToken as jwt.JwtPayload).userId;
  // Runs on every request, so only the fields it needs, as a plain object. The budget is read
  // alongside so loading the default budget doesn't read the user again.
  const user = await User.findById(userId).select('tokenVersion budget').lean();
  if (!user) {
    return next();
  }

  // Signing out everywhere, or changing the password, raised the version since this token was issued.
  // Tokens from before versions existed count as version 0.
  if (((decodedToken as jwt.JwtPayload).tv ?? 0) !== (user.tokenVersion ?? 0)) {
    req.isRevoked = true;
    return next();
  }

  // Request is now authorised and user id attached so user can be found via a token
  req.isAuth = true;
  req.userId = userId;
  req.userBudgetId = user.budget ? String(user.budget) : undefined;
  next();
};

// Throws GraphQL errors based on authentication status
export const checkAuth = (req: Request) => {
  if (req.isExpired) {
    throw TOKEN_EXPIRED();
  } else if (req.isRevoked) {
    throw TOKEN_REVOKED();
  } else if (!req.isAuth) {
    throw TOKEN_INVALID();
  }
};

// The budget has to belong to the signed-in user. Someone else's budget is refused the same as one
// that doesn't exist, so the answer doesn't reveal which ids are real. Returns the budget, so a
// resolver that needs it doesn't load it again.
export const checkBudgetAccess = async (
  budgetId: Types.ObjectId | string | null | undefined,
  req: Request,
  session?: ClientSession
) => {
  if (!req.userId || !budgetId || !isValidObjectId(budgetId)) {
    throw FORBIDDEN();
  }
  const budget = await Budget.findOne({ _id: budgetId, user: req.userId }).session(session ?? null);
  if (!budget) {
    throw FORBIDDEN();
  }
  return budget;
};

// The same check for a change that depends on what else is in the budget, like a name nothing else
// has. Writing to the budget makes two of them at the same moment clash, so the second is tried
// again and sees what the first one saved.
export const holdBudget = async (
  budgetId: Types.ObjectId | string,
  req: Request,
  session: ClientSession
) => {
  const budget = isValidObjectId(budgetId)
    ? await Budget.findOneAndUpdate(
        { _id: budgetId, user: req.userId },
        { $inc: { __v: 1 } },
        { returnDocument: 'after', session }
      )
    : null;
  if (!budget) {
    throw FORBIDDEN();
  }
  return budget;
};
