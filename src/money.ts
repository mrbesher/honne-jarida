export const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

export const signedMoney = (cents: number, currency: string) =>
  `${cents >= 0 ? "+" : "-"}${money(Math.abs(cents), currency)}`;

const currencies = new Set(Intl.supportedValuesOf("currency"));
export const currencyCode = (token: string) => currencies.has(token.toUpperCase()) ? token.toUpperCase() : null;

// Parse decimal digits directly so "1.15" never loses a cent to floating point.
export const parseCents = (input: string | number): number | null => {
  const match = /^\+?(\d*)(?:[.,](\d{0,2}))?$/.exec(String(input).trim());
  if (!match) return null;
  const cents = Number(match[1] + (match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
};

export class Clarify extends Error {}
