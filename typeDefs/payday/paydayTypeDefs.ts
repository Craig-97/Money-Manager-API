import { BankHolidayRegion, PayFrequency, PaydayType, Weekday } from '../../constants/payday';
import { gqlEnum } from '../../utils/helpers/enumHelpers';

export const paydayTypeDefs = `
  ${gqlEnum('PayFrequency', PayFrequency)}
  ${gqlEnum('PaydayType', PaydayType)}
  ${gqlEnum('Weekday', Weekday)}
  ${gqlEnum('BankHolidayRegion', BankHolidayRegion)}

  """One payday moved to another day, for that date only"""
  type PaydayOverride {
    """The payday as the schedule gives it, YYYY-MM-DD"""
    for: String!
    """When pay lands instead, YYYY-MM-DD"""
    date: Date!
  }

  """The last change to the schedule, which gives paydays from that day on"""
  type PaydayScheduleChange {
    """The day it changed, YYYY-MM-DD"""
    on: Date!
    """The latest payday before the change, which the cycle then carried on from, YYYY-MM-DD"""
    lastPayday: Date!
  }

  type Payday {
    id: ID!
    frequency: PayFrequency!
    type: PaydayType!
    """For SET_DAY: the day of the month, 1 to 31"""
    dayOfMonth: Int
    """For LAST_WEEKDAY and SET_WEEKDAY"""
    weekday: Weekday
    """
    A payday, YYYY-MM-DD, that pay every few weeks counts from; quarterly and longer count from
    its month
    """
    firstPayDate: Date
    """Whose bank holidays a payday moves back off, along with weekends"""
    bankHolidayRegion: BankHolidayRegion
    """Paydays moved for one date only, soonest first"""
    overrides: [PaydayOverride!]!
    """Null when the schedule hasn't changed since setup"""
    scheduleChange: PaydayScheduleChange
  }

  """How someone is paid. Set up with the budget, and replaced whole when it changes."""
  input PaydayInput {
    frequency: PayFrequency!
    type: PaydayType!
    """For SET_DAY: the day of the month, 1 to 31"""
    dayOfMonth: Int
    """For LAST_WEEKDAY and SET_WEEKDAY"""
    weekday: Weekday
    """
    A payday, YYYY-MM-DD, that pay every few weeks counts from; quarterly and longer count from
    its month
    """
    firstPayDate: String
    """Whose bank holidays a payday moves back off, along with weekends"""
    bankHolidayRegion: BankHolidayRegion
  }

  type PaydayResponse {
    payday: Payday
    success: Boolean!
  }

  type Mutation {
    """Changes the schedule from the next payday; the current cycle keeps its start"""
    updatePayday(id: ID!, input: PaydayInput!): PaydayResponse!
    """Moves one payday to another day, or puts it back"""
    setPaydayOverride(
      id: ID!
      """The payday as the schedule gives it, YYYY-MM-DD"""
      for: String!
      """When pay lands instead, YYYY-MM-DD; null or the usual day puts it back"""
      date: String
    ): PaydayResponse!
  }
`;
