export const commonTypeDefs = `
  """A calendar day as YYYY-MM-DD, with no time or time zone"""
  scalar Date

  """A moment in time as an ISO 8601 timestamp in UTC, like 2026-06-30T09:15:00.000Z"""
  scalar DateTime

  """For operations with nothing to give back but whether they worked"""
  type SuccessResponse {
    success: Boolean!
  }

  """Every delete answers the same way, whether it removed one record or several"""
  type DeleteResponse {
    success: Boolean!
    deletedCount: Int!
    ids: [ID!]!
  }
`;
