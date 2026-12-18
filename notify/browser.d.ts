// The site's own modules are shared with the Worker, and one of them
// (src/lib/units.ts, by way of spoof.ts) remembers a reader's choice in the
// browser. Nothing here calls that; this only lets it type-check where
// there is no browser.
declare const localStorage: {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};
