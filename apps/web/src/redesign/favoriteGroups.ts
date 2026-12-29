import type { FavoriteItem } from "../chat/chatTypes";

/** How the redesign says when a favorite was kept and written (issue #1387). */

const dayStart = (at: number, daysBefore = 0) => {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysBefore);
  return day.getTime();
};

/** Groups by when each one was kept, in the order the server lists them. */
export function groupFavorites(
  items: FavoriteItem[],
  now = Date.now(),
): { title: string; items: FavoriteItem[] }[] {
  const limits: [string, number][] = [
    ["Guardados hoje", dayStart(now)],
    ["Últimos 7 dias", dayStart(now, 6)],
    ["Últimos 30 dias", dayStart(now, 29)],
    ["Mais antigos", -Infinity],
  ];
  const groups = limits.map(([title]) => ({ title, items: [] as FavoriteItem[] }));
  for (const item of items) {
    const at = Date.parse(item.favoritedAt);
    const index = limits.findIndex(([, start]) => at >= start);
    // A date this client cannot read belongs to no day: it stays, at the end.
    groups.at(index)!.items.push(item);
  }
  return groups.filter((group) => group.items.length > 0);
}

/** "09:30" today, "ter., 08:15" this week, "12 de jan." after that. */
export function shortWhen(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const at = date.getTime();
  if (Number.isNaN(at)) return "";
  const time = date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  if (at >= dayStart(now)) return time;
  if (at >= dayStart(now, 6))
    return `${date.toLocaleDateString("pt-BR", { weekday: "short" })}, ${time}`;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString("pt-BR", {
    day: "numeric",
    month: "short",
    year: sameYear ? undefined : "numeric",
  });
}
