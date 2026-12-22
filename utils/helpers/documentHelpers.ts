import type { Request } from 'express';
import {
  isValidObjectId,
  type ClientSession,
  type QueryFilter,
  type Model,
  type Types
} from 'mongoose';
import { Budget } from '../../models/budget/Budget';
import { BUDGET_NOT_FOUND } from '../errors/budget/budgetErrors';

/* A budget by id, in the transaction when there is one */
export const budgetOrThrow = async (id: Types.ObjectId | string, session?: ClientSession) => {
  const budget = await Budget.findById(id).session(session ?? null);
  if (!budget) throw BUDGET_NOT_FOUND(id);
  return budget;
};

/*
 * A document the signed-in user can change: it has to be in one of their budgets. Someone else's
 * document is not found, the same as an id that doesn't exist, so the answer never says which ids
 * are real.
 */
export const ownDocumentOrThrow = async <T extends { budget: Types.ObjectId }>(
  model: Model<T>,
  {
    id,
    req,
    notFound,
    filter = {},
    session = null
  }: {
    id: string;
    req: Request;
    notFound: (id: string) => Error;
    // More it has to match, e.g. not archived
    filter?: QueryFilter<T>;
    session?: ClientSession | null;
  }
) => {
  const document = isValidObjectId(id)
    ? await model.findOne({ _id: id, ...filter }).session(session)
    : null;
  // Their own budget was read with the token, so only another one needs looking up
  const owned =
    document &&
    req.userId &&
    (String(document.budget) === req.userBudgetId ||
      (await Budget.exists({ _id: document.budget, user: req.userId }).session(session)));
  if (!document || !owned) throw notFound(id);
  return document;
};
