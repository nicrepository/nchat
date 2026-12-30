import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { getAppearance, setRedesign, setTheme } from "./appearance";
import AppearanceSettings from "./AppearanceSettings";

afterEach(() => {
  act(() => {
    setTheme("system");
    setRedesign(false);
  });
  localStorage.clear();
});

describe("AppearanceSettings", () => {
  it("offers only the way to the new look in the previous one", async () => {
    render(<AppearanceSettings />);
    expect(screen.queryByRole("radio")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Usar o visual novo" }));
    expect(getAppearance().redesign).toBe(true);
    expect(screen.getByRole("radio", { name: "Igual ao sistema" })).toBeChecked();
  });

  it("changes the theme by keyboard and shows the choice", async () => {
    setRedesign(true);
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    expect(screen.getByRole("radio", { name: "Igual ao sistema" })).toBeChecked();

    await user.tab();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("radio", { name: "Escuro" })).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("goes back to the previous look, and remembers it", async () => {
    setRedesign(true);
    render(<AppearanceSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Voltar ao visual anterior" }));
    expect(getAppearance().redesign).toBe(false);
    expect(localStorage.getItem("nchat.appearance.redesign")).toBe("off");
    expect(screen.getByRole("button", { name: "Usar o visual novo" })).toBeVisible();
  });
});
