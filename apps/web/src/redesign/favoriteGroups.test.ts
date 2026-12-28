import { describe, expect, it } from "vitest";

import type { FavoriteItem } from "../chat/chatTypes";
import { groupFavorites, shortWhen } from "./favoriteGroups";

// Local time on purpose: a day is the reader's day.
const now = new Date(2026, 11, 17, 15, 0).getTime();
const at = (month: number, day: number, hour = 9) => new Date(2026, month, day, hour).toISOString();
const kept = (favoritedAt: string) => ({ favoritedAt }) as FavoriteItem;

describe("when a favorite was kept", () => {
  it("groups by the day it was kept, in the order received", () => {
    const today = kept(at(11, 17, 0));
    const yesterday = kept(at(11, 16, 23));
    const weekEdge = kept(at(11, 11, 0));
    const month = kept(at(11, 10, 23));
    const old = kept(at(10, 17, 23));
    expect(groupFavorites([today, yesterday, weekEdge, month, old], now)).toEqual([
      { title: "Guardados hoje", items: [today] },
      { title: "Últimos 7 dias", items: [yesterday, weekEdge] },
      { title: "Últimos 30 dias", items: [month] },
      { title: "Mais antigos", items: [old] },
    ]);
  });

  it("keeps an item whose date cannot be read", () => {
    const odd = kept("?");
    expect(groupFavorites([odd], now)).toEqual([{ title: "Mais antigos", items: [odd] }]);
  });

  it("says the time as short as it can and still be right", () => {
    expect(shortWhen(at(11, 17), now)).toBe("09:00");
    expect(shortWhen(at(11, 15), now)).toBe("ter., 09:00");
    expect(shortWhen(at(9, 14), now)).toBe("14 de out.");
    expect(shortWhen(new Date(2025, 9, 14).toISOString(), now)).toBe("14 de out. de 2025");
    expect(shortWhen("?", now)).toBe("");
  });
});
