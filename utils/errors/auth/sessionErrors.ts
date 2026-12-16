import { GraphQLError } from 'graphql';

// Signing in, staying signed in, and resetting a password

export const INVALID_CREDENTIALS = () =>
  new GraphQLError('Password is incorrect', {
    extensions: { code: 'INVALID_CREDENTIALS' }
  });

// Sign in refuses an unknown email and a wrong password the same way. The code stays
// INVALID_CREDENTIALS, which sign in already handles.
export const INVALID_LOGIN = () =>
  new GraphQLError('Email or password is incorrect', {
    extensions: { code: 'INVALID_CREDENTIALS' }
  });

export const REFRESH_TOKEN_INVALID = () =>
  new GraphQLError('Your session has ended. Sign in again', {
    extensions: { code: 'UNAUTHENTICATED', invalid: true }
  });

export const PASSWORD_RESET_TOKEN_INVALID = () =>
  new GraphQLError('This password reset link is invalid or has expired', {
    extensions: { code: 'PASSWORD_RESET_TOKEN_INVALID' }
  });

// Sent when an older open tab, which doesn't know about the password prompt, tries to change the
// email or delete the account
export const CURRENT_PASSWORD_REQUIRED = () =>
  new GraphQLError('Enter your current password to do this. Refresh the page and try again', {
    extensions: { code: 'CURRENT_PASSWORD_REQUIRED' }
  });
