import { describe, expect, it } from "vitest";

import {
  formatSendAt,
  fromInputs,
  scheduleTimeProblem,
  schedulePresets,
  toDateInput,
  toTimeInput,
} from "./scheduleTimes";

// Local times: the presets and labels are the device's own clock.
const wednesdayMorning = new Date(2026, 11, 23, 10, 15); // quarta-feira

describe("schedulePresets", () => {
  it("offers this evening, tomorrow morning and next Monday", () => {
    const presets = schedulePresets(wednesdayMorning);
    expect(presets.map((p) => [p.id, p.day, p.time])).toEqual([
      ["today", "Hoje", "18:00"],
      ["tomorrow", "Amanhã", "09:00"],
      ["monday", "Segunda-feira", "09:00"],
    ]);
    expect(presets[2].at).toEqual(new Date(2026, 11, 28, 9, 0));
  });

  it("drops this evening once it is less than half an hour away", () => {
    expect(schedulePresets(new Date(2026, 11, 23, 17, 31)).map((p) => p.id)).toEqual([
      "tomorrow",
      "monday",
    ]);
    expect(schedulePresets(new Date(2026, 11, 23, 17, 30)).map((p) => p.id)).toContain("today");
  });

  it("does not offer Monday twice on a Sunday, and on Monday means the next one", () => {
    expect(schedulePresets(new Date(2026, 11, 27, 20, 0)).map((p) => p.id)).toEqual(["tomorrow"]);
    const monday = schedulePresets(new Date(2026, 11, 28, 8, 0)).find((p) => p.id === "monday");
    expect(monday?.at).toEqual(new Date(2027, 0, 4, 9, 0));
  });
});

describe("formatSendAt", () => {
  it.each([
    [new Date(2026, 11, 23, 18, 0), "hoje às 18:00"],
    [new Date(2026, 11, 24, 9, 0), "amanhã às 09:00"],
    [new Date(2026, 11, 26, 9, 30), "sábado às 09:30"],
    [new Date(2026, 11, 30, 9, 0), "30 de dez. às 09:00"],
    [new Date(2027, 0, 3, 9, 0), "3 de jan. de 2027 às 09:00"],
  ])("%s reads %s", (at, label) => {
    expect(formatSendAt(at, wednesdayMorning)).toBe(label);
  });
});

describe("custom time", () => {
  it("round-trips the native inputs in local time", () => {
    const at = new Date(2026, 11, 24, 7, 5);
    expect(fromInputs(toDateInput(at), toTimeInput(at))).toEqual(at);
    expect(fromInputs("", "09:00")).toBeNull();
  });

  it("explains what is wrong with a time", () => {
    expect(scheduleTimeProblem(null, wednesdayMorning)).toMatch(/data e a hora/);
    expect(scheduleTimeProblem(new Date(2026, 11, 23, 10, 15, 30), wednesdayMorning)).toMatch(
      /1 minuto/,
    );
    expect(scheduleTimeProblem(new Date(2027, 6, 1), wednesdayMorning)).toMatch(/180 dias/);
    expect(scheduleTimeProblem(new Date(2026, 11, 23, 10, 17), wednesdayMorning)).toBeNull();
  });
});
