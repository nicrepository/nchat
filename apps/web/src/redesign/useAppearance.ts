import { useSyncExternalStore } from "react";

import { getAppearance, subscribeToAppearance, type Appearance } from "./appearance";

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribeToAppearance, getAppearance);
}
