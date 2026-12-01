import { readFileSync } from "node:fs";
import { Asset, TESTNET, createStellar } from "@kopesha/stellar";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CURSOR_NAME, pollRepayments, type ListenerDeps } from "../src/repayments.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

// the treasury's real history: create_account, issuer funding, two payouts, direct repayment, path repayment
const history = JSON.parse(readFileSync(new URL("./fixtures/horizon/treasury-payments.json", import.meta.url), "utf8"));
const [, funding, , , direct, path] = history;

const treasury = "GADI6NKSRUO3IUGSD4UZM2A3DIACU3YDMMFV5K3RJIL6CNARJYXUPFMY";
const issuer = "GCDYQWHRGYAWE3YOAF4MZVV4K3IN7XRK7JOEDA7SIS6Q7YMEGM46IUHM";
const borrower = "GBAIFNSW63Z4V2WISV4APPI4NXKATNOU3WN7UHGP6O5EC6DF427B4CJ4";
const usdc = new Asset("USDC", issuer);

function feed(pages: unknown[][]) {
  const cursors: (string | undefined)[] = [];
  const server = {
    payments: () => {
      let cursor: string | undefined;
      const b = {
        forAccount: () => b,
        cursor: (c: string) => ((cursor = c), b),
        order: () => b,
        limit: () => b,
        call: async () => {
          cursors.push(cursor);
          return { records: pages.shift() ?? [] };
        },
      };
      return b;
    },
  };
  return { stellar: createStellar({ ...TESTNET, server: server as never, sleep: async () => {}, retryDelayMs: 0 }), cursors };
}

describe.skipIf(!TEST_DATABASE_URL)("repayment listener", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    for (const t of ["exceptions", "repayments", "stream_cursors", "loans"]) await db.pool.query(`delete from ${t}`);
    // loan 7 as the connector would have set it up, with the muxed address the repayments went to
    await db.pool.query(
      `insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal)
       values (7, 1, 'disbursed', $1, $2, 25)`,
      [borrower, direct.to_muxed],
    );
  });

  const deps = (pages: unknown[][], over: Partial<ListenerDeps> = {}) => {
    const f = feed(pages);
    return { cursors: f.cursors, d: { pool: db.pool, stellar: f.stellar, treasury, usdc, startFrom: "beginning", ...over } as ListenerDeps };
  };
  const rows = async () => (await db.pool.query("select * from repayments order by id")).rows;
  const open = async () => (await db.pool.query("select kind, fineract_loan_id, detail from exceptions where status = 'open' order by id")).rows;
  const cursor = async () => (await db.pool.query("select cursor from stream_cursors where name = $1", [CURSOR_NAME])).rows[0]?.cursor;

  it("records the direct and the path repayment against the loan, skipping the issuer's funding and payouts", async () => {
    const { d } = deps([history]);
    expect(await pollRepayments(d)).toEqual({ ingested: 2, scanned: 6 });
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ fineract_loan_id: "7", muxed_id: "7", asset_code: "USDC", amount: "5.0000000", status: "received", source_account: borrower });
    expect(r[1]).toMatchObject({ fineract_loan_id: "7", amount: "3.0000000", status: "received" });
    expect(r[1].stellar_operation_id).toBe(path.id);
    expect(await open()).toEqual([]);
    expect(await cursor()).toBe(path.paging_token);
  });

  it("starts from the newest payment on a first run, so history is not replayed", async () => {
    const { d, cursors } = deps([[path], []], { startFrom: "now" });
    expect(await pollRepayments(d)).toEqual({ ingested: 0, scanned: 0 });
    expect(await rows()).toEqual([]);
    expect(await cursor()).toBe(path.paging_token);
    expect(cursors[1]).toBe(path.paging_token);
  });

  it("picks up from the saved cursor next time", async () => {
    await pollRepayments(deps([history]).d);
    const { d, cursors } = deps([[]]);
    await pollRepayments(d);
    expect(cursors[0]).toBe(path.paging_token);
  });

  it("does not record anything twice when the same payments are read again", async () => {
    await pollRepayments(deps([history]).d);
    // as if the cursor had not been saved
    await db.pool.query("delete from stream_cursors");
    expect(await pollRepayments(deps([history]).d)).toEqual({ ingested: 0, scanned: 6 });
    expect(await rows()).toHaveLength(2);
  });

  it("reads on through several pages", async () => {
    const { d } = deps([history.slice(0, 2), history.slice(2, 4), history.slice(4, 6), []], { pageSize: 2 });
    expect(await pollRepayments(d)).toEqual({ ingested: 2, scanned: 6 });
    expect(await cursor()).toBe(path.paging_token);
  });

  it("parks a payment to a loan this connector does not know and says so", async () => {
    const stray = { ...direct, to_muxed_id: "99", to_muxed: "MADI6NKSRUO3IUGSD4UZM2A3DIACU3YDMMFV5K3RJIL6CNARJYXUOAAAAAAAAAAAAY2NA" };
    await pollRepayments(deps([[stray]]).d);
    const [r] = await rows();
    expect(r).toMatchObject({ status: "parked", fineract_loan_id: null, muxed_id: "99" });
    const [e] = await open();
    expect(e!.kind).toBe("unknown_loan");
    expect(e!.detail).toMatchObject({ muxedId: "99", amount: "5.0000000", asset: "USDC", txHash: stray.transaction_hash });
  });

  it("does not trust a muxed id whose address is not the one issued for the loan", async () => {
    const forged = { ...direct, to_muxed: "MADI6NKSRUO3IUGSD4UZM2A3DIACU3YDMMFV5K3RJIL6CNARJYXUOAAAAAAAAAAAAY2NA" };
    await pollRepayments(deps([[forged]]).d);
    expect((await open())[0]!.kind).toBe("unknown_loan");
    expect((await rows())[0].status).toBe("parked");
  });

  it("parks a payment in the wrong asset against its loan", async () => {
    const wrong = { ...direct, asset_code: "KESX" };
    await pollRepayments(deps([[wrong]]).d);
    expect((await rows())[0]).toMatchObject({ status: "parked", fineract_loan_id: "7", asset_code: "KESX" });
    expect((await open())[0]).toMatchObject({ kind: "wrong_asset", fineract_loan_id: "7" });
  });

  it("flags USDC sent to the plain treasury address from anyone but the issuer", async () => {
    const plain = { ...funding, from: borrower, source_account: borrower, id: "1", paging_token: "1", transaction_hash: "ab".repeat(32) };
    await pollRepayments(deps([[plain]]).d);
    expect((await rows())[0]).toMatchObject({ status: "parked", fineract_loan_id: null, muxed_id: null });
    expect((await open())[0]!.kind).toBe("unattributed_payment");
  });

  it("rolls back the whole page, cursor included, if a row cannot be stored", async () => {
    const bad = { ...direct, id: "2", paging_token: "2", amount: "0.0000000" };
    await expect(pollRepayments(deps([[direct, bad]]).d)).rejects.toThrow();
    expect(await rows()).toEqual([]);
    expect(await cursor()).toBe("0");
  });
});
