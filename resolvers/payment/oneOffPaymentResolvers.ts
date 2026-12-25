import type { Request } from 'express';
import { checkAuth, checkBudgetAccess, holdBudget } from '../../middleware/isAuth';
import { OneOffPayment, type OneOffPaymentDocument } from '../../models/payment/OneOffPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import type {
  CreateOneOffPaymentInput,
  UpdateOneOffPaymentInput
} from '../../types/payment/oneOffPaymentTypes';
import {
  FORBIDDEN,
  PAYMENT_NOT_FOUND,
  PAYMENTS_NOT_FOUND,
  PAYMENT_DELETE_FAILED,
  withTransaction,
  ownDocumentOrThrow,
  parseInput,
  batchIds,
  newOneOff,
  oneOffInput,
  roundPence
} from '../../utils';
import { accountFields, accountsOf, checkPaymentAccounts } from '../account/accountResolvers';
import { correctPaidOneOff, openPaidRecords, payOneOff, Writes } from './paymentWrites';

const createOneOffPayment = async (
  _: unknown,
  { input }: { input: CreateOneOffPaymentInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, id, paid, changeBalance, ...payment } = parseInput(newOneOff, input);

  return withTransaction(async session => {
    // Holding the budget has the same request sent twice at once take turns, so the second finds
    // what the first one saved
    const budget = await holdBudget(budgetId, req, session);
    const saved = id ? await OneOffPayment.findById(id).session(session) : null;
    if (saved) {
      if (!saved.budget.equals(budget._id)) throw PAYMENT_NOT_FOUND(id);
      return { oneOffPayment: saved, budget, success: true };
    }
    if (payment.account) checkPaymentAccounts(payment, await accountsOf(budgetId, session));

    const createdPayment = await new OneOffPayment({
      ...payment,
      ...(id ? { _id: id } : {}),
      budget: budgetId
    }).save({ session });
    if (paid) {
      const writes = new Writes(session, budgetId);
      await writes.load();
      await payOneOff(createdPayment, { changeBalance: changeBalance !== false, writes });
      await writes.flush();
    }

    return { oneOffPayment: createdPayment, budget, success: true };
  });
};

const updateOneOffPayment = async (
  _: unknown,
  { id, input }: { id: string; input: UpdateOneOffPaymentInput },
  req: Request
) => {
  checkAuth(req);

  return withTransaction(async session => {
    const currentPayment = await ownDocumentOrThrow(OneOffPayment, {
      id,
      req,
      notFound: PAYMENT_NOT_FOUND,
      session
    });
    const changes = parseInput(oneOffInput, input);
    const { budget } = currentPayment;
    // The account rules span the type too, so they're checked on the result
    if (changes.account !== undefined || changes.type !== undefined) {
      checkPaymentAccounts(
        { ...currentPayment.toObject(), ...changes },
        await accountsOf(budget, session)
      );
    }

    const { amount, type, account } = currentPayment;
    Object.assign(currentPayment, changes).increment();
    let balanceChange = 0;
    if (currentPayment.paidAt) {
      const writes = new Writes(session, budget);
      await writes.load();
      const before = { amount, type, account };
      balanceChange = await correctPaidOneOff(currentPayment, { before, writes });
      await writes.flush();
    }
    await currentPayment.save({ session });

    return {
      oneOffPayment: currentPayment,
      balanceChange,
      budget: await checkBudgetAccess(budget, req, session),
      success: true
    };
  });
};

/*
 * Deletes one-offs. A paid one's record goes too, as if it had never been logged, so what paying it
 * did to its account is put back.
 */
const batchDeleteOneOffPayments = async (_: unknown, args: { ids: string[] }, req: Request) => {
  checkAuth(req);
  const { ids } = parseInput(batchIds, args);

  return withTransaction(async session => {
    // Verify all payments exist and belong to the user's budgets
    const payments = await OneOffPayment.find({ _id: { $in: ids } }).session(session);
    if (payments.length !== ids.length) {
      throw PAYMENTS_NOT_FOUND(ids);
    }
    // A user has one budget, so these are all on it
    const budget = await checkBudgetAccess(payments[0]?.budget ?? req.userBudgetId, req, session);
    if (payments.some(payment => !payment.budget.equals(budget._id))) throw FORBIDDEN();

    let balanceChange = 0;
    if (payments.some(payment => payment.paidAt)) {
      const writes = new Writes(session, budget._id);
      await writes.load();
      for (const record of await openPaidRecords(ids, session)) {
        balanceChange += await writes.correct(record, {
          account: record.account,
          amount: -record.balanceChange
        });
      }
      await writes.flush();
    }

    const result = await OneOffPayment.deleteMany({ _id: { $in: ids } }).session(session);
    if (result.deletedCount !== ids.length) {
      throw PAYMENT_DELETE_FAILED();
    }
    await PaymentRecord.deleteMany({ oneOffPayment: { $in: ids } }).session(session);

    return {
      success: true,
      deletedCount: result.deletedCount,
      ids,
      balanceChange: roundPence(balanceChange),
      budget
    };
  });
};

export const oneOffPaymentResolvers = {
  OneOffPayment: {
    ...accountFields,
    paidAccount: (payment: OneOffPaymentDocument) =>
      payment.paidAccount ? String(payment.paidAccount) : null
  },
  Mutation: {
    createOneOffPayment,
    updateOneOffPayment,
    batchDeleteOneOffPayments
  }
};
