import { toStellarAmount } from "@kopesha/stellar";

/** An amount as whole stroops, so two sides can be compared exactly. Accepts Fineract numbers and Stellar strings. */
export function toStroops(value: number | string): bigint {
  const s = typeof value === "number" && value === 0 ? "0.0000000" : toStellarAmount(value);
  return BigInt(s.replace(".", ""));
}

export function fromStroops(n: bigint): string {
  const abs = n < 0n ? -n : n;
  return `${n < 0n ? "-" : ""}${abs / 10_000_000n}.${(abs % 10_000_000n).toString().padStart(7, "0")}`;
}
