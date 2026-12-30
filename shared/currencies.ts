/**
 * Every currency Open Exchange Rates quotes, minus precious metals and crypto (nobody splits a
 * dinner in ounces of gold). Kept as one string: this ships in the app bundle.
 */
export const CURRENCY_CODES: readonly string[] = (
  "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD " +
  "CAD CDF CHF CLP CNH CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GGP " +
  "GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS IMP INR IQD IRR ISK JEP JMD JOD JPY KES KGS KHR " +
  "KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR " +
  "MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK " +
  "SGD SHP SLE SLL SOS SRD SSP STD STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU " +
  "UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL"
).split(" ");

const KNOWN = new Set(CURRENCY_CODES);
/** No minor unit in everyday use. */
const ZERO = new Set("BIF CLP DJF GNF HUF IDR ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF".split(" "));
/** Three decimals (fils, baisa, millimes). */
const THREE = new Set("BHD IQD JOD KWD LYD OMR TND".split(" "));
/** Symbols we keep exactly as they've always looked in this app. */
const FIXED: Record<string, string> = { INR: "₹", USD: "$", EUR: "€", GBP: "£", JPY: "¥" };

export const isCurrency = (code: string) => KNOWN.has(code);

export const currencyDecimals = (code: string) => (ZERO.has(code) ? 0 : THREE.has(code) ? 3 : 2);

const symbols = new Map<string, string>();

/** "₹", "A$", "CHF " (a letters-only symbol keeps a space before the number). */
export function currencySymbol(code: string): string {
  const fixed = FIXED[code];
  if (fixed) return fixed;
  let s = symbols.get(code);
  if (s === undefined) {
    try {
      s = new Intl.NumberFormat("en", { style: "currency", currency: code }).formatToParts(0).find((p) => p.type === "currency")?.value ?? code;
    } catch {
      s = code;
    }
    if (/^[A-Za-z]+$/.test(s)) s = `${s} `;
    symbols.set(code, s);
  }
  return s;
}

let names: Intl.DisplayNames | null | undefined;

/** "Thai Baht"; the code itself where the browser can't say. */
export function currencyName(code: string): string {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(["en"], { type: "currency" });
    } catch {
      names = null;
    }
  }
  return names?.of(code) ?? code;
}
