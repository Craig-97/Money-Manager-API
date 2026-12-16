# Money-Manager-API

Backend API built for tracking finances using Node, Express JS, MongoDB and GraphQL

[See Front-end app here](https://github.com/Craig-97/Money-Manager)

## Running locally

Needs Node 24 or later and a MongoDB database to use as the dev copy.

1. `npm install`
2. Add a `.env` file with at least `MONGODB_DEV_CONNECTION_STRING` and `JWT_KEY` (see below)
3. `npm start` runs the API on `http://localhost:4000/graphql` and restarts it when files change

`npm start` runs with `NODE_OPTIONS=--no-experimental-require-module` (set in `nodemon.json`). Apollo Server 6 is an ES module, and `tsx` loads `graphql` for our code as CommonJS while Node gives Apollo the ES module build, so without the flag there are two copies of `graphql` and Apollo fails at start. The flag makes Node give Apollo the CommonJS build too. Production runs the compiled build with plain Node (`npm run start:prod`), which loads one copy, so it doesn't need the flag. Remove the flag once `tsx` resolves the `module-sync` export condition the way Node does. Anything else that starts the API with `tsx`, such as the app's browser test, needs the same flag.

The front end's dev server sends `/graphql` here through its proxy, and its `npm run start:local` starts this API and the app together when both repos are cloned side by side. `npm test` runs the Jest tests, and `npm run typecheck` checks the types. `npm run lint` runs ESLint (including checks for promises that are never awaited); run `npm run lint:install` once first, as ESLint has its own packages in `tools/lint` (see [its README](tools/lint/README.md) for why).

## Health check

`GET /health` needs no sign-in. It returns `200 {"ok":true}` when the database answers a ping and `503 {"ok":false}` when it doesn't. Point the host's health check at it. If the database can't be reached when the server starts, it logs the failure and exits with code 1 rather than serving requests.

## Environment variables

The settings are checked when the server starts. If a required one is missing or malformed, it logs which setting and why (never the value) and exits with code 1. In production `JWT_KEY`, `CLIENT_URL` and `MONGODB_CONNECTION_STRING` are required; `TRUST_PROXY` and `SMTP_HOST` log a warning when unset.

| Variable                        | Required        | Description                                                                                                                                                                                                                  |
| ------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_CONNECTION_STRING`     | In production   | The live database. Used when `NODE_ENV` is `production`, and read by `db:copy`                                                                                                                                               |
| `MONGODB_DEV_CONNECTION_STRING` | Everywhere else | The dev database, used whenever `NODE_ENV` isn't `production`, so local runs never touch live data. There's no fall back: the API won't start without it                                                                     |
| `NODE_ENV`                      | In production   | Set to `production` on the live server: it picks the live database and secure cookies                                                                                                                                        |
| `JWT_KEY`                       | Yes             | Secret used to sign login tokens                                                                                                                                                                                             |
| `PORT`                          | No              | Port to listen on (default `4000`)                                                                                                                                                                                           |
| `TRUST_PROXY`                   | No              | Number of proxies or load balancers in front of the API (e.g. `1`), so login and reset limits count each visitor's own IP. Leave unset when the API is reached directly                                                      |
| `CORS_ORIGINS`                  | No              | Comma-separated front-end origins allowed to call the API from another origin, with cookies. `CLIENT_URL` is always allowed. The browser app normally calls the API through its own origin, so this is only for direct calls |
| `LOG_LEVEL`                     | No              | How much to log: `debug`, `info` (default), `warn` or `error`                                                                                                                                                                |
| `CLIENT_URL`                    | No              | Front-end origin used in password reset links (default `http://localhost:5173`)                                                                                                                                              |
| `SMTP_HOST`                     | No              | SMTP server for outgoing email. When unset, emails are logged to the console instead of sent                                                                                                                                 |
| `SMTP_PORT`                     | No              | SMTP port (default `587`)                                                                                                                                                                                                    |
| `SMTP_SECURE`                   | No              | `true` to connect over TLS (usually with port `465`)                                                                                                                                                                         |
| `SMTP_USER` / `SMTP_PASS`       | No              | SMTP credentials                                                                                                                                                                                                             |
| `EMAIL_FROM`                    | No              | Sender address (default `Money Manager <no-reply@moneymanager.app>`)                                                                                                                                                         |
| `BANK_HOLIDAYS_URL`             | No              | Where the calendar feed reads UK bank holidays from, to place paydays (default gov.uk's `bank-holidays.json`). Set it empty to go without                                                                                    |

## Sessions

`login`, `registerAndLogin` and `resetPassword` return a short-lived access token (15 minutes) for the client to keep in memory, and set a 30-day refresh token in an httpOnly `mm_refresh` cookie (`Secure` when `NODE_ENV=production`, `SameSite=Lax`, path `/graphql`). `refreshSession` swaps that cookie for a new access token and a new cookie; each refresh token works once. `logout` ends the current device's session, and `logoutEverywhere` ends every device's, cancelling access tokens already issued as well (each carries the user's `tokenVersion`, which signing out everywhere and changing or resetting a password raise). Changing or resetting a password signs out every other device.

`SameSite=Lax` only works when the app and the API share a site, so the front end has to reach `/graphql` through its own origin (a Netlify rewrite to this API in production, Vite's proxy in development) rather than calling this API's domain directly.

## Access

Every operation acts only on the signed-in user's own data. A budget id that belongs to someone else is refused with `FORBIDDEN`, the same as one that doesn't exist, and a payment, account, note or payday id that belongs to someone else gets its usual `..._NOT_FOUND` error, the same as one that doesn't exist, so the API never reveals which ids are real. The user operations take no id and always act on the caller. A budget belongs to the user who created it (`Budget.user`), and every record belongs to a budget through its own `budget` field, so access is checked by who owns that budget. Creates and budget-wide operations name the budget with `input.budgetId`; updates and deletes go by the record's id and use the budget it's already in, so a record can never be moved to another budget. `budget` with no id gives the user's default budget, the one set up first.

## Accounts

Money sits in a budget's accounts (`Account`): one spending account, made with the budget, where pay lands (`paidInto`), any other spending accounts, such as a joint one for bills, and any number of savings accounts. Balances are typed in, never linked to a bank. `Budget.bankBalance` is the accounts that count in free to spend, added up: the one pay lands in always does, other spending accounts do unless switched off, and savings only when switched on. Once a budget has more than one account to spend from, each recurring expense says which it goes out of (`account`); marking payments paid, payday and overpayments move that account. A recurring payment can pay into a savings account (`paysInto`), like a standing order: marking it paid adds its amount there too, and undoing takes it back off.

A savings account can earn interest (`interest`): an AER, and optionally how often it's paid (monthly, quarterly, yearly or at maturity) and on which day. With a frequency, interest is worked out on each day's closing balance and added on the day it's paid, kept in `interest.added` for the user to check against their bank. Without one, the rate is only shown.

Every change to an account's balance is kept as history: `AccountRecord`s for the opening balance, balances typed in and interest added, alongside the payment records that moved money in or out of it.

## Debts

A recurring expense can be paying off a debt (`RecurringPayment.debt`): what's left to pay, what was borrowed if known, and the APR. Interest builds up daily on the balance and is added when the next payment is marked paid, then the payment comes off. Each payment record keeps what it did to the debt (interest added, amount off, balance after), so undoing puts it back exactly. `logDebtOverpayment` pays extra off today: it's money out of the bank like any payment, comes straight off what's left, and can be taken back with `undoDebtOverpayment` in the same cycle.

## Reminders and the calendar feed

The app works reminders out itself from the payments, notes and payday, so the API only keeps what the user did with each one (`ReminderState`: read, cleared, or put away until a day), keyed by what it's about and the date it's for. Each budget has its usual reminder timing (`reminderSettings`), and each recurring payment can have its own timing for when it's due and when it renews.

`GET /cal/<token>.ics` is the budget's calendar feed: an iCalendar file of payments due, paydays, renewals, dated notes and, if chosen, debt-free dates, a month back and a year ahead, with alarms at 8:00 when each reminder is due. Calendar apps fetch it with nothing but the address, so the token is the only thing protecting it: it's random, turning the feed off or resetting it stops the old address working, and amounts are left out unless the user asks for them. The front end reaches it through its own origin, like `/graphql`. It's limited to 60 requests per 15 minutes per IP.

## Validation

Inputs are checked with Zod (`utils/validation`, one folder per topic) on top of the types GraphQL checks: email format, name and note lengths, amounts (under a billion, payments not negative) and real `YYYY-MM-DD` dates. A rejected input returns `BAD_USER_INPUT` with the field in `extensions.field`, except passwords (`INVALID_PASSWORD`) and accents (`INVALID_ACCENT`), which keep their own codes.

## Logging

Logs are JSON lines from [pino](https://getpino.io), which Render's log view can search. Unexpected errors are logged in full and the client only gets `Something went wrong`. Sign-ins, failed sign-ins, rejected session refreshes, password changes and resets, signing out everywhere, deleted users and rate limiting are logged with the user id and IP, never passwords, tokens or cookies. Locally, `npm start | npx pino-pretty` makes them readable.

## Rate limits

Login and password reset operations are limited per client IP (and per email where noted). Going over a limit returns HTTP 429 with a `TOO_MANY_REQUESTS` error that says how long to wait.

| Operation                                  | Limit                                                            |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `login`                                    | 10 per 15 minutes per IP and email, and 50 per 15 minutes per IP |
| `requestPasswordReset`                     | 3 per hour per IP and email, and 10 per hour per IP              |
| `refreshSession`                           | 60 per 15 minutes per IP                                         |
| `resetPassword`, `passwordResetTokenValid` | 20 per 15 minutes per IP                                         |

Counts are kept in memory, so they reset when the server restarts and aren't shared between several server instances. Add a shared store (such as Redis) if the API ever runs as more than one instance.

## Copying live data to dev

`npm run db:copy [-- --apply] [--overwrite]` copies every collection in the live database, with its indexes, into the dev one, so changes can be tried on real data. It only reads from live, and only reports what it would copy unless given `--apply`. It won't write into a dev database that already has data unless given `--overwrite`, and it refuses if both connection strings lead to the same database.
