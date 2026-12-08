import countryCurrencies from './countryCurrencies';

// Unicode CLDR supplemental/currencyData, current legal-tender currencies.
// Source: https://github.com/unicode-org/cldr-json/blob/main/cldr-json/cldr-core/supplemental/currencyData.json
// Country supplies an onboarding default; Company Finance Setup manages it afterwards.
export function countryBaseCurrency(iso2: string): string {
  const currency = (countryCurrencies as Record<string, string>)[String(iso2).trim().toUpperCase()];
  if (!currency) throw new Error('The selected country has no accounting currency default. Contact Bayanat to configure your company.');
  return currency;
}

export function currencyDecimals(currency: string): number {
  return new Intl.NumberFormat('en', {style:'currency',currency}).resolvedOptions().maximumFractionDigits ?? 2;
}
