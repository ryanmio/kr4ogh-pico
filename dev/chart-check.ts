/**
 * Checks that a chart with its nights folded away (src/lib/charts.ts) still
 * runs left to right however long the flight, at desktop and phone widths:
 *
 * 1. Every report is drawn at or right of the one before it, inside the plot.
 * 2. The days keep at least a third of the width between them.
 * 3. A flight short enough keeps its nights at their full width.
 *
 * Run:  npm run chart-check
 */
import { renderChart } from "../src/lib/charts";

let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

/** The markup renderChart writes, from just enough of an element to take it. */
function svgOf(values: { t: number; v: number }[], width: number, compact: boolean): string {
  const el = {
    innerHTML: "", hidden: true, style: {}, classList: { add() {}, toggle() {} },
    addEventListener() {}, setAttribute() {}, querySelector: () => el,
  };
  renderChart(el as unknown as HTMLElement, {
    label: "Altitude", unit: "m", color: "#fff", values, foldGaps: true, width, compact,
    domain: [values[0]!.t, values.at(-1)!.t],
  });
  return el.innerHTML;
}

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1, 12);
/** Ten hours of reports a day, then a fourteen-hour night. */
const flight = (nights: number) => Array.from({ length: nights + 1 }, (_, day) =>
  Array.from({ length: 11 }, (_, h) => ({
    t: START + (day * 24 + h) * HOUR, v: 12_000 + 50 * h,
  }))).flat();

for (const [name, width, compact, full] of [
  ["desktop", 1000, false, 11.232], ["phone", 354, true, 4], ["small phone", 284, true, 4],
] as const) {
  console.log(`\n${name}, ${width} wide\n`);
  for (const nights of [5, 47, 60, 90, 200, 400]) {
    const html = svgOf(flight(nights), width, compact);
    const lines = [...html.matchAll(/class="chart-line"[^>]* d="([^"]+)"/g)]
      .map((m) => [...m[1]!.matchAll(/[ML](-?[\d.]+),/g)].map((c) => Number(c[1])));
    const xs = lines.flat();
    const box = html.match(/class="chart-hover" x="([\d.]+)" y="\d+"\s+width="([\d.]+)"/)!;
    const left = Number(box[1]), plot = Number(box[2]);
    check(lines.length === nights + 1 && xs.every((x, i) => i === 0 || x >= xs[i - 1]!)
      && Math.abs(xs[0]! - left) < 0.1 && Math.abs(xs.at(-1)! - left - plot) < 0.1,
    `${nights} nights: left to right, edge to edge`);
    // Coordinates are written to a tenth, so each day can be out by one.
    const days = lines.reduce((sum, l) => sum + l.at(-1)! - l[0]!, 0);
    check(days >= plot / 3 - 0.1 * lines.length, `${nights} nights: the days have ${
      Math.round((100 * days) / plot)}% of the width`);
    if (nights === 5) {
      check(Math.abs(lines[1]![0]! - lines[0]!.at(-1)! - full) < 0.11,
        "a short flight's nights are at their full width");
    }
  }
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
