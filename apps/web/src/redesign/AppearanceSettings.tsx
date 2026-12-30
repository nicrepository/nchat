import { setRedesign, setTheme, type ThemePreference } from "./appearance";
import "./AppearanceSettings.css";
import { useAppearance } from "./useAppearance";

const THEMES: ReadonlyArray<{ value: ThemePreference; label: string; icon: string }> = [
  { value: "system", label: "Igual ao sistema", icon: "contrast" },
  { value: "light", label: "Claro", icon: "light_mode" },
  { value: "dark", label: "Escuro", icon: "dark_mode" },
];

/** Theme choice and the way back to the previous look, which only offers the way here again. */
export default function AppearanceSettings() {
  const { redesign, theme } = useAppearance();
  if (!redesign) {
    return (
      <section
        className="appearance-settings appearance-settings--previous"
        aria-labelledby="appearance-settings-title"
      >
        <h3 id="appearance-settings-title" className="appearance-settings__title">
          Aparência
        </h3>
        <button
          type="button"
          className="appearance-settings__leave"
          onClick={() => setRedesign(true)}
        >
          Usar o visual novo
        </button>
      </section>
    );
  }

  return (
    <section className="appearance-settings" aria-labelledby="appearance-settings-title">
      <h3 id="appearance-settings-title" className="appearance-settings__title">
        Aparência
      </h3>
      <fieldset className="appearance-settings__themes">
        <legend>Tema</legend>
        {THEMES.map(({ value, label, icon }) => (
          <label key={value} className="appearance-settings__theme">
            <input
              type="radio"
              name="appearance-theme"
              value={value}
              checked={theme === value}
              onChange={() => setTheme(value)}
            />
            <span className="material-symbols-outlined" aria-hidden="true">
              {icon}
            </span>
            {label}
          </label>
        ))}
      </fieldset>
      <p className="appearance-settings__note">A escolha vale só para este navegador.</p>
      <button
        type="button"
        className="appearance-settings__leave"
        onClick={() => setRedesign(false)}
      >
        Voltar ao visual anterior
      </button>
    </section>
  );
}
