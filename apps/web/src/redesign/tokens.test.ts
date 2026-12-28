import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type RGBA = [number, number, number, number];
type Tokens = Record<string, string>;

const css = readFileSync("src/redesign/tokens.css", "utf8");

function readBlock(selector: string): Tokens {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
  );
}

const light = readBlock(':root[data-ui="redesign"]');
const dark = { ...light, ...readBlock(':root[data-ui="redesign"][data-theme="dark"]') };

function parse(value: string): RGBA {
  if (value.startsWith("#")) {
    const channel = (at: number) => parseInt(value.slice(at, at + 2), 16);
    return [channel(1), channel(3), channel(5), 1];
  }
  return value.match(/[\d.]+/g)!.map(Number) as RGBA;
}

function over(top: RGBA, below: RGBA): RGBA {
  const mix = (i: number) => top[i] * top[3] + below[i] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
}

function luminance([r, g, b]: RGBA): number {
  const linear = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** Contrast of a token on a stack of surfaces, topmost first. */
function contrast(tokens: Tokens, foreground: string, ...surfaces: string[]): number {
  const background = surfaces
    .map((name) => parse(tokens[name]))
    .reduceRight((below, top) => over(top, below));
  const [a, b] = [luminance(parse(tokens[foreground])), luminance(background)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const surfaces = ["surface-base", "surface-raised", "surface-inset", "surface-own"];
const glass = [
  ["overlay-glass", "overlay-veil", "surface-base"],
  ["overlay-control", "overlay-glass", "overlay-veil", "surface-base"],
];

const textPairs: string[][] = [
  ...["text-ink", "text-muted", "text-brand"].flatMap((text) => surfaces.map((s) => [text, s])),
  ...["text-ink", "text-on-glass", "text-brand"].flatMap((text) => glass.map((g) => [text, ...g])),
  ["text-on-brand", "brand-violet"],
  ["text-on-brand", "brand-hover"],
  ["text-on-brand", "brand-pressed"],
  ["text-on-brand", "status-danger"],
  ["attention-ink", "attention-amber"],
  ["attention-text", "attention-soft"],
  ["status-online-text", "surface-base"],
  ["status-online-text", "status-success-soft"],
  ["status-danger-text", "surface-base"],
  ["status-danger-text", "status-danger-soft"],
  ["text-ink", "attention-soft"],
  ["text-ink", "status-danger-soft"],
  ["stage-ink", "stage-base"],
  ["stage-ink", "stage-tile"],
  ["stage-ink", "stage-control"],
  ["stage-muted", "stage-base"],
  ["stage-warn", "stage-control"],
  ["stage-base", "stage-on"],
];

// WCAG 1.4.11: what identifies a control or a state, not its text.
const graphicPairs: string[][] = [
  ...["surface-base", "surface-raised"].flatMap((s) => [
    ["border-field", s],
    ["focus-ring-source", s],
    ["status-online", s],
    ["status-away", s],
  ]),
  ["status-glyph", "status-online"],
  ["stage-speaking", "stage-tile"],
  // Only ever an icon: the word sits outside the red button.
  ["stage-ink", "stage-danger"],
];

describe.each([
  ["light", light],
  ["dark", dark],
])("redesign tokens, %s", (_, source) => {
  const tokens = { ...source, "focus-ring-source": source["text-brand"] };

  it.each(textPairs)("%s reads on %s at AA", (text, ...on) => {
    expect(contrast(tokens, text, ...on)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(graphicPairs)("%s stands out on %s", (graphic, ...on) => {
    expect(contrast(tokens, graphic, ...on)).toBeGreaterThanOrEqual(3);
  });
});

it("redefines every colour of the light theme in the dark one", () => {
  const themed = Object.keys(light).filter((name) =>
    /^(surface|text|border|attention|status|brand|overlay|relief)-/.test(name),
  );
  const darkOnly = readBlock(':root[data-ui="redesign"][data-theme="dark"]');
  const same = ["overlay-blur"];
  expect(themed.filter((name) => !(name in darkOnly) && !same.includes(name))).toEqual([]);
});

it("reaches nothing while the switch is off", () => {
  const selectors = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("}")
    .map((rule) => rule.split("{")[0].trim())
    .filter(Boolean);
  expect(selectors.length).toBeGreaterThan(0);
  expect(selectors.filter((s) => !s.startsWith(':root[data-ui="redesign"]'))).toEqual([]);
});
