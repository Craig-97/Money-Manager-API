import { dateResolvers } from './common';
import { userResolvers } from './user';
import { budgetResolvers, payCycleResolvers } from './budget';
import { accountRecordResolvers, accountResolvers } from './account';
import {
  oneOffPaymentResolvers,
  paymentRecordResolvers,
  recurringPaymentResolvers
} from './payment';
import { noteResolvers } from './note';
import { paydayResolvers } from './payday';
import { reminderResolvers } from './reminder';

// Every topic's resolvers; makeExecutableSchema merges them
export const resolvers = [
  dateResolvers,
  userResolvers,
  budgetResolvers,
  payCycleResolvers,
  accountResolvers,
  accountRecordResolvers,
  oneOffPaymentResolvers,
  recurringPaymentResolvers,
  paymentRecordResolvers,
  noteResolvers,
  paydayResolvers,
  reminderResolvers
];
