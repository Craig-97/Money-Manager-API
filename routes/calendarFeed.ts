import type { Request, Response } from 'express';
import { rateLimit, MINUTE } from 'express-rate-limit';
import { NoteRepeat } from '../constants/note/noteRepeat';
import { Budget } from '../models/budget/Budget';
import { Note } from '../models/note/Note';
import { Payday } from '../models/payday/Payday';
import { OneOffPayment } from '../models/payment/OneOffPayment';
import { IN_USE, RecurringPayment } from '../models/payment/RecurringPayment';
import { calendarEvents } from '../utils/calendar/calendarEvents';
import { writeCalendar } from '../utils/calendar/ics';
import { ukDay } from '../utils/dates';
import { logger } from '../utils/logger';
import { budgetMoves } from '../utils/payday/nonWorkingDays';

// /cal/<token>.ics, where the token is the feed's secret
const FEED_FILE = /^([A-Za-z0-9_-]{20,64})\.ics$/;

// Calendar apps check every few hours; this leaves plenty of room while stopping token guessing
export const calendarFeedRateLimit = rateLimit({
  windowMs: 15 * MINUTE,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false
});

/*
 * The budget a feed token belongs to. The token index only holds text tokens, so the query has to
 * say it wants one or MongoDB won't use the index and reads every budget.
 */
export const budgetForToken = (token: string) =>
  Budget.findOne({ 'calendarFeed.token': { $eq: token, $type: 'string' } });

/*
 * The calendar feed: the budget's payments, paydays, renewals, note dates and debt-free dates as
 * an .ics file. Anyone with the address can read it, so it carries amounts only when asked to, and
 * an address that isn't a feed's gets the same answer as one that never was.
 */
export const calendarFeed = async (req: Request, res: Response) => {
  const token = FEED_FILE.exec(String(req.params.file ?? ''))?.[1];

  try {
    const budget = token ? await budgetForToken(token) : null;
    if (!budget) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }

    const [payments, oneOffPayments, notes, payday] = await Promise.all([
      RecurringPayment.find({ budget: budget._id, ...IN_USE }),
      OneOffPayment.find({ budget: budget._id, paidAt: null }),
      Note.find({
        budget: budget._id,
        $or: [{ date: { $ne: null } }, { repeat: NoteRepeat.WITH_PAYMENT }]
      }),
      Payday.findOne({ budget: budget._id })
    ]);
    const moves = await budgetMoves(budget, payday);
    const events = calendarEvents({
      feed: budget.calendarFeed,
      settings: budget.reminderSettings,
      monthlyIncome: budget.monthlyIncome,
      payments,
      oneOffPayments,
      notes,
      payday,
      holidays: moves.holidays,
      nonWorkingDay: moves.rule,
      today: ukDay()
    });

    res
      .status(200)
      .set({
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="money-manager.ics"',
        // Always the latest, and never kept by anything between the app and the calendar
        'Cache-Control': 'private, no-store'
      })
      .send(writeCalendar({ name: 'Money Manager', events }));
  } catch (error) {
    logger.error({ err: error }, 'Calendar feed failed');
    res.status(500).type('text/plain').send('Something went wrong');
  }
};
