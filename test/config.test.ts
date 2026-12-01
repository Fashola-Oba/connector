import { Keypair } from "@kopesha/stellar";
import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../src/config.js";

// generated here, never a real account
const FAKE_SECRET = Keypair.random().secret();

const base = {
  DATABASE_URL: "postgres://u:p@localhost:5433/kopesha",
  TREASURY_SECRET: FAKE_SECRET,
  USDC_ISSUER: Keypair.random().publicKey(),
  WEBHOOK_SECRET: "0123456789abcdef",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.stellar.network).toBe("testnet");
    expect(c.stellar.horizonUrl).toBe("https://horizon-testnet.stellar.org");
    expect(c.stellar.passphrase).toBe("Test SDF Network ; September 2015");
    expect(c.fineract.tenant).toBe("default");
    expect(c.stellar.usdc).toEqual({ code: "USDC", issuer: base.USDC_ISSUER });
  });

  it("rejects a secret key with a bad checksum, not just a bad shape", () => {
    const wrong = "S" + "A".repeat(55);
    expect(() => loadConfig({ ...base, TREASURY_SECRET: wrong })).toThrow(ConfigError);
  });

  it("defaults the repayment poll to every 5 seconds from now, and takes overrides", () => {
    expect(loadConfig(base).repayments).toEqual({ pollSeconds: 5, startFrom: "now" });
    const c = loadConfig({ ...base, REPAYMENT_POLL_SECONDS: "30", REPAYMENT_START_FROM: "beginning" });
    expect(c.repayments).toEqual({ pollSeconds: 30, startFrom: "beginning" });
    expect(() => loadConfig({ ...base, REPAYMENT_POLL_SECONDS: "0" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, REPAYMENT_START_FROM: "yesterday" })).toThrow(ConfigError);
  });

  it("rejects a bad USDC issuer or code", () => {
    expect(() => loadConfig({ ...base, USDC_ISSUER: "GNOPE" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, USDC_CODE: "not a code" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, USDC_ISSUER: undefined })).toThrow(ConfigError);
  });

  it("switches passphrase and horizon with the network", () => {
    const c = loadConfig({ ...base, STELLAR_NETWORK: "public" });
    expect(c.stellar.horizonUrl).toBe("https://horizon.stellar.org");
    expect(c.stellar.passphrase).toBe("Public Global Stellar Network ; September 2015");
  });

  it("strips trailing slashes from the fineract url", () => {
    const c = loadConfig({ ...base, FINERACT_BASE_URL: "http://fineract:8080//" });
    expect(c.fineract.baseUrl).toBe("http://fineract:8080");
  });

  it("refuses to load when required values are missing", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (e) {
      const problems = (e as ConfigError).problems.join("\n");
      expect(problems).toContain("DATABASE_URL");
      expect(problems).toContain("TREASURY_SECRET");
      expect(problems).toContain("USDC_ISSUER");
      expect(problems).toContain("WEBHOOK_SECRET");
    }
  });

  it("rejects a malformed secret without echoing it", () => {
    const bad = "not-a-secret-key-value";
    try {
      loadConfig({ ...base, TREASURY_SECRET: bad });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).message).toContain("TREASURY_SECRET");
      expect((e as ConfigError).message).not.toContain(bad);
    }
  });

  it("rejects a short webhook secret", () => {
    expect(() => loadConfig({ ...base, WEBHOOK_SECRET: "short" })).toThrow(ConfigError);
  });

  it("rejects a webhook secret that would break a url path", () => {
    expect(() => loadConfig({ ...base, WEBHOOK_SECRET: "0123456789/abcdef?x=1" })).toThrow(ConfigError);
  });

  it("rejects an unknown network", () => {
    expect(() => loadConfig({ ...base, STELLAR_NETWORK: "mainnet" })).toThrow(ConfigError);
  });

  it("keeps secrets out of the loggable summary", () => {
    const summary = JSON.stringify(describeConfig(loadConfig(base)));
    expect(summary).not.toContain(FAKE_SECRET);
    expect(summary).not.toContain(base.WEBHOOK_SECRET);
    expect(summary).not.toContain("password");
  });
});
