import { isIsoDate } from "./time.ts";

const TIMEOUT = 2_500;

const fetchJson = async <T>(url: string, signal = AbortSignal.timeout(TIMEOUT)): Promise<T | null> => {
  try {
    const response = await fetch(url, { signal });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
};

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

// Latest rates can lag over weekends. Never use a latest quote for a historical purchase.
const validDay = (day: unknown, date: string, today: string) => {
  if (typeof day !== "string" || !isIsoDate(day)) return false;
  if (date !== today) return day === date;
  const age = (Date.parse(today) - Date.parse(day)) / 86_400_000;
  return age >= -1 && age <= 4;
};

type Quote = { base: string; quote: string; date: string; rate: number };
type HexaRate = { status_code: number; data?: { base: string; target: string; timestamp: string; mid: number; unit: number } };

export class RateUnavailable extends Error {}

export const rate = async (from: string, date: string, to: string, today: string): Promise<number> => {
  if (from === to) return 1;
  const tag = date === today ? "latest" : date;
  const quotes = await fetchJson<Quote[]>(
    `https://api.frankfurter.dev/v2/rates?base=${from}&quotes=${to}${date === today ? "" : "&date=" + date}`,
  );
  if (Array.isArray(quotes)) {
    const match = quotes.find(q => q?.base === from && q.quote === to && validDay(q.date, date, today));
    if (positive(match?.rate)) return match.rate;
  }

  const hex = await fetchJson<HexaRate>(`https://hexarate.paikama.co/api/rates/${from}/${to}/${tag}`);
  const data = hex?.data;
  if (hex?.status_code === 200 && data?.base === from && data.target === to &&
      typeof data.timestamp === "string" && validDay(data.timestamp.slice(0, 10), date, today) &&
      positive(data.mid) && positive(data.unit) && positive(data.mid / data.unit)) {
    return data.mid / data.unit;
  }

  const base = from.toLowerCase();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    return await Promise.any([
      `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${tag}/v1/currencies/${base}.json`,
      `https://${tag}.currency-api.pages.dev/v1/currencies/${base}.json`,
    ].map(async url => {
      const row = await fetchJson<Record<string, Record<string, number>>>(url, controller.signal);
      const value = row?.[base]?.[to.toLowerCase()];
      if (!positive(value) || !validDay(row?.date, date, today)) throw new Error("Missing quote");
      return value;
    }));
  } catch {
    throw new RateUnavailable(`fx ${from}->${to} (${date}) unavailable`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};
