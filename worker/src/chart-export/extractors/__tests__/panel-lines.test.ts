import { expect, it } from "vitest";
import { extractDeterministicVisuals } from "../index.js";
import { detectHtmlEmbeds } from "../../../routing/html-embeds-guest.js";
import { CHART_EXTRACT_LIMITS } from "../limits.js";

function panel(id: number, scale: number) {
  const ticks = [0, 1, 2].map(i => `<g id="ytick_${i}"><path d="M 0 ${60-i*20} h -5" stroke="black"/><text x="-8" y="${60-i*20}">${i*scale}</text></g>`);
  return `<g id="axes_${id}"><g id="matplotlib.axis_${id}">${ticks.join("")}</g>
    <text x="20" y="5">Plot ${id}</text><g id="line2d_1"><path stroke="red" fill="none" d="M 10 40 L 20 20 L 30 60"/></g></g>`;
}

const image = (svg: string) => `<img src="data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}">`;
it("routes embedded charts without copying the URI and calibrates each scale separately", () => {
  const text = image(`<svg>${panel(1, 10)}${panel(2, 0.1)}</svg>`);
  expect(detectHtmlEmbeds(text).items).toMatchObject([{ kind: "embed", src: null }]);
  const result = extractDeterministicVisuals({ kind: "html", text });
  expect(result.visuals.map(v => v.spec?.kind === "chart" && v.spec.series[0]?.points.map(p => p.y)))
    .toEqual([[10, 20, 0], [0.1, 0.2, 0]]);
});
it("skips external images and rejects oversized data before SVG parsing", () => {
  const text = '<img src="https://example.org/plot.svg">' + image("a".repeat(CHART_EXTRACT_LIMITS.maxSvgBytes + 1));
  const result = extractDeterministicVisuals({ kind: "html", text });
  expect(result.visuals).toEqual([]);
  expect(result.refusals).toEqual([{ locator: "svg[0]", reason: "svg-too-large" }]);
});

it("keeps repeated stroke colours scoped to each panel's legend", () => {
  const plot = (i: number) => panel(i, 1).replace(/<\/g>$/,
    `<g id="legend_${i}"><path stroke="red" d="M 5 10 h 15"/><text x="24" y="10">Key ${i}</text></g></g>`);
  const text = image(`<svg>${plot(1)}${plot(2)}</svg>`);
  expect(extractDeterministicVisuals({ kind: "html", text }).visuals.map(v => v.spec?.title)).toEqual(["Key 1", "Key 2"]);
  expect(detectHtmlEmbeds(text.replace(" src=", " data-src=")).items).toEqual([]);
});
