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
  it("does not exist in the current look", () => {
    const { container } = render(<AppearanceSettings />);
    expect(container).toBeEmptyDOMElement();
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

  it("goes back to the current look", async () => {
    setRedesign(true);
    const { container } = render(<AppearanceSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Voltar ao visual anterior" }));
    expect(getAppearance().redesign).toBe(false);
    expect(container).toBeEmptyDOMElement();
  });
});
