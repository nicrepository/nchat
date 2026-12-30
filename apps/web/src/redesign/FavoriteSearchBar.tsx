import { useRef } from "react";

import {
  favoriteViews,
  MAX_FAVORITE_SEARCH,
  type FavoriteSearch,
  type FavoriteView,
} from "./favoriteSearch";
import "./favorites.css";

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

/** Search and filters of the favorites (issue #1398). */
export function FavoriteSearchBar({
  search,
  onText,
  onView,
}: {
  search: FavoriteSearch;
  onText: (text: string) => void;
  onView: (view: FavoriteView) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <search className="favorite-search">
      <div className="favorite-search__field">
        <Icon name="search" />
        <input
          id="favorite-search-input"
          ref={inputRef}
          type="search"
          autoComplete="off"
          aria-label="Buscar nos favoritos"
          placeholder="Buscar por texto ou pessoa"
          maxLength={MAX_FAVORITE_SEARCH}
          value={search.text}
          onChange={(event) => onText(event.target.value)}
        />
        {search.text && (
          <button
            type="button"
            aria-label="Limpar busca"
            onClick={() => {
              onText("");
              inputRef.current?.focus();
            }}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
      <fieldset className="favorite-search__views">
        <legend>Mostrar</legend>
        {favoriteViews.map(({ view, label, icon }) => (
          <label key={view}>
            <input
              type="radio"
              id={`favorite-view-${view}`}
              name="favorite-view"
              checked={search.view === view}
              onChange={() => onView(view)}
            />
            <Icon name={search.view === view ? "check" : icon} />
            {label}
          </label>
        ))}
      </fieldset>
    </search>
  );
}
