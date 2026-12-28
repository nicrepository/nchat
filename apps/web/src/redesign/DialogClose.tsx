import { useAppearance } from "./useAppearance";

/** The "Fechar" of the meeting dialogs: the word today, the usual icon in the redesign. */
export function DialogClose({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { redesign } = useAppearance();
  return (
    <button
      type="button"
      className={redesign ? "dialog-close" : undefined}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {redesign ? (
        <span className="material-symbols-outlined" aria-hidden="true">
          close
        </span>
      ) : (
        "Fechar"
      )}
    </button>
  );
}
