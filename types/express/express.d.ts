declare global {
  namespace Express {
    // Fields attached by the isAuth middleware and read by resolvers via the GraphQL context
    interface Request {
      isAuth: boolean;
      isExpired: boolean;
      // The token is genuine but was cancelled by signing out everywhere or a password change
      isRevoked: boolean;
      userId?: string;
      // The signed-in user's budget, if they have one, as read when checking the token
      userBudgetId?: string;
    }
  }
}

export {};
