import { commonTypeDefs } from './common';
import { userTypeDefs } from './user';
import { budgetTypeDefs } from './budget';
import { accountTypeDefs } from './account';
import { oneOffPaymentTypeDefs, recurringPaymentTypeDefs } from './payment';
import { noteTypeDefs } from './note';
import { paydayTypeDefs } from './payday';
import { reminderTypeDefs } from './reminder';

// Every topic's part of the schema; makeExecutableSchema merges them
export const typeDefs = [
  commonTypeDefs,
  userTypeDefs,
  budgetTypeDefs,
  accountTypeDefs,
  oneOffPaymentTypeDefs,
  recurringPaymentTypeDefs,
  noteTypeDefs,
  paydayTypeDefs,
  reminderTypeDefs
];
