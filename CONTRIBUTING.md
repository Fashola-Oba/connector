# Contributing

Thanks for helping. This is a small project that moves money, so it is careful rather than quick.

## Set up

```sh
npm ci
docker run -d --name kopesha-test-db -e POSTGRES_USER=kopesha -e POSTGRES_PASSWORD=test -e POSTGRES_DB=kopesha_test -p 54331:5432 postgres:16
export TEST_DATABASE_URL=postgres://kopesha:test@localhost:54331/kopesha_test
npm run typecheck && npm run lint && npm test
```

To see it work end to end, use the [demo](https://github.com/kopesha/demo): it starts Fineract and runs a
loan from approval to repayment on the Stellar testnet.

## What a change needs

- **Tests, including the unhappy paths.** Anything that moves money or reads money needs a test for what
  happens when the network fails halfway, when the same event arrives twice, and when the data is not what
  you expected. Look at `test/disbursed.test.ts` for the style.
- **Real data where there is any.** The fixtures in `test/fixtures` came from running Fineract and Horizon.
  If you find a payload shape that is not covered, capture it and add it.
- **Verified against the real systems** when it touches Fineract or Stellar. Several of the rules in this code
  (webhook URLs, silent rounding, how an undone transaction shows in the journal) were only found by trying
  them, and the README says so where it matters.
- **Small commits** with a short message that says what changed.
- **No secrets** in code, tests, logs or issues. Secret keys are read from the environment and never printed.

## Adding to it

- **A new event handler:** add a file in `src/handlers` returning a `Handler`, register it by `ENTITY:ACTION`
  in `src/index.ts`. Throw `PermanentError` when retrying cannot help, and `DeferError` when it has to wait.
- **A new thing that needs a person:** call `raiseException` with a new `kind`. Kinds are free text, so no
  migration is needed. Add it to the table in the README.
- **A schema change:** add the next numbered file in `migrations/`. Never edit one that has been released.

## Where help is wanted

- Write-off handler, so a write-off in Fineract is reflected on the Stellar side.
- Savings deposits using the same muxed address idea.
- Fiat cash-out through an anchor (SEP-24 or SEP-31).
- A screen or API for the `exceptions` table, with a retry action.
- Setting a loan to closed when it is fully repaid.
- Reconciliation over a date range, and on a schedule.

Open an issue before starting anything large.
