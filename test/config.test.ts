import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../src/config.js";

// well formed but not a real key
const FAKE_SECRET = "S" + "A".repeat(55);

const base = {
  DATABASE_URL: "postgres://u:p@localhost:5433/kopesha",
  TREASURY_SECRET: FAKE_SECRET,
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
