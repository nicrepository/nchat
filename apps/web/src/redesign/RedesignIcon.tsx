import { useAppearance } from "./useAppearance";

/** A decorative icon that only exists in the redesign; the current look has none there. */
export function RedesignIcon({ name }: { name: string }) {
  const { redesign } = useAppearance();
  if (!redesign) return null;
  return (
    <span className="material-symbols-outlined" aria-hidden="true">
      {name}
    </span>
  );
}
