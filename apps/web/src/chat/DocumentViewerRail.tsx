/**
 * Floating vertical rail (desktop) / bottom pill (mobile) for continuous
 * documents: dominant page counter with direct page jump, step arrows, and
 * accessible zoom controls with fit presets (issue #1207, epic #806).
 */

import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";

import {
  DOCUMENT_ZOOM_PRESETS,
  MAX_DOCUMENT_ZOOM,
  MIN_MANUAL_DOCUMENT_ZOOM,
  parsePageJumpInput,
  type DocumentZoomMode,
} from "./documentZoom";
import { useDocumentPageWords } from "./documentPageWords";
import "./DocumentViewerRail.css";

interface DocumentViewerRailProps {
  page: number;
  pageCount: number;
  effectiveZoom: number;
  zoomMode: DocumentZoomMode;
  onGoToPage: (page: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onSelectFitWidth: () => void;
  onSelectFitPage: () => void;
  onSelectZoomPreset: (zoom: number) => void;
  searching: boolean;
  onSearch: () => void;
}

type OpenPopover = "none" | "jump" | "zoom";

const ZOOM_DISABLED_EPSILON = 0.005;

function usePopoverDismiss(
  open: OpenPopover,
  containerRef: React.RefObject<HTMLDivElement | null>,
  onClose: (restoreFocus: boolean) => void,
) {
  useEffect(() => {
    if (open === "none") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose(true);
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && containerRef.current?.contains(target)) return;
      onClose(false);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("mousedown", handlePointerDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("mousedown", handlePointerDown, true);
    };
  }, [containerRef, onClose, open]);
}

export function DocumentViewerRail({
  page,
  pageCount,
  effectiveZoom,
  zoomMode,
  onGoToPage,
  onZoomIn,
  onZoomOut,
  onSelectFitWidth,
  onSelectFitPage,
  onSelectZoomPreset,
  searching,
  onSearch,
}: DocumentViewerRailProps) {
  const words = useDocumentPageWords();
  const position = `${words.name} ${page} de ${pageCount}`;
  const [openPopover, setOpenPopover] = useState<OpenPopover>("none");
  const railRef = useRef<HTMLDivElement>(null);
  const jumpTriggerRef = useRef<HTMLButtonElement>(null);
  const zoomTriggerRef = useRef<HTMLButtonElement>(null);
  const jumpPopoverId = useId();
  const zoomMenuId = useId();

  const closePopover = useCallback((restoreFocus: boolean) => {
    setOpenPopover((current) => {
      if (restoreFocus && current === "jump") jumpTriggerRef.current?.focus();
      if (restoreFocus && current === "zoom") zoomTriggerRef.current?.focus();
      return "none";
    });
  }, []);

  usePopoverDismiss(openPopover, railRef, closePopover);

  const percent = Math.round(effectiveZoom * 100);
  const canZoomIn = effectiveZoom < MAX_DOCUMENT_ZOOM - ZOOM_DISABLED_EPSILON;
  const canZoomOut = effectiveZoom > MIN_MANUAL_DOCUMENT_ZOOM + ZOOM_DISABLED_EPSILON;

  function handleJumpSubmit(target: number) {
    onGoToPage(target);
    closePopover(true);
  }

  function applyZoomAction(action: () => void) {
    action();
    closePopover(true);
  }

  return (
    <div
      ref={railRef}
      className="document-viewer-rail"
      role="toolbar"
      aria-label="Controles do documento"
      aria-orientation="vertical"
    >
      <button
        type="button"
        className={
          searching
            ? "document-viewer-rail__icon-button document-viewer-rail__button--active"
            : "document-viewer-rail__icon-button"
        }
        aria-label="Pesquisar no documento"
        title="Pesquisar no documento (Ctrl+F)"
        aria-expanded={searching}
        onClick={(event) => {
          // Safari does not focus a clicked button, and closing returns the focus here.
          event.currentTarget.focus();
          onSearch();
        }}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          search
        </span>
      </button>

      <span className="document-viewer-rail__divider" aria-hidden="true" />

      <div className="document-viewer-rail__anchor">
        <button
          ref={jumpTriggerRef}
          type="button"
          className={
            openPopover === "jump"
              ? "document-viewer-rail__counter document-viewer-rail__button--active"
              : "document-viewer-rail__counter"
          }
          aria-label={`${position}. ${words.goTo}`}
          title={words.goTo}
          aria-expanded={openPopover === "jump"}
          aria-controls={jumpPopoverId}
          onClick={() => setOpenPopover((current) => (current === "jump" ? "none" : "jump"))}
        >
          <span className="document-viewer-rail__counter-text" aria-hidden="true">
            <span className="document-viewer-rail__counter-current">{page}</span>
            <span className="document-viewer-rail__counter-sep">/</span>
            <span className="document-viewer-rail__counter-total">{pageCount}</span>
          </span>
          <span
            className="document-viewer-rail__sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {position}
          </span>
        </button>
        {openPopover === "jump" && (
          <PageJumpPopover
            id={jumpPopoverId}
            page={page}
            pageCount={pageCount}
            onJump={handleJumpSubmit}
          />
        )}
      </div>

      <span className="document-viewer-rail__divider" aria-hidden="true" />

      <button
        type="button"
        className="document-viewer-rail__icon-button"
        aria-label={words.previous}
        title={words.previous}
        disabled={page <= 1}
        onClick={() => onGoToPage(page - 1)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          keyboard_arrow_up
        </span>
      </button>
      <button
        type="button"
        className="document-viewer-rail__icon-button"
        aria-label={words.next}
        title={words.next}
        disabled={page >= pageCount}
        onClick={() => onGoToPage(page + 1)}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          keyboard_arrow_down
        </span>
      </button>

      <span className="document-viewer-rail__divider" aria-hidden="true" />

      <button
        type="button"
        className="document-viewer-rail__icon-button"
        aria-label="Aumentar zoom"
        title="Aumentar zoom (+)"
        disabled={!canZoomIn}
        onClick={onZoomIn}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          add
        </span>
      </button>

      <div className="document-viewer-rail__anchor">
        <button
          ref={zoomTriggerRef}
          type="button"
          className={
            openPopover === "zoom"
              ? "document-viewer-rail__zoom-trigger document-viewer-rail__button--active"
              : "document-viewer-rail__zoom-trigger"
          }
          aria-label={`Opções de zoom (${percent}%)`}
          title="Opções de zoom"
          aria-haspopup="menu"
          aria-expanded={openPopover === "zoom"}
          aria-controls={zoomMenuId}
          onClick={() => setOpenPopover((current) => (current === "zoom" ? "none" : "zoom"))}
        >
          {`${percent}%`}
        </button>
        {openPopover === "zoom" && (
          <ZoomPresetsMenu
            id={zoomMenuId}
            zoomMode={zoomMode}
            effectiveZoom={effectiveZoom}
            onSelectFitWidth={() => applyZoomAction(onSelectFitWidth)}
            onSelectFitPage={() => applyZoomAction(onSelectFitPage)}
            onSelectPreset={(preset) => applyZoomAction(() => onSelectZoomPreset(preset))}
          />
        )}
      </div>

      <button
        type="button"
        className="document-viewer-rail__icon-button"
        aria-label="Reduzir zoom"
        title="Reduzir zoom (-)"
        disabled={!canZoomOut}
        onClick={onZoomOut}
      >
        <span className="material-symbols-outlined" aria-hidden="true">
          remove
        </span>
      </button>
    </div>
  );
}

interface PageJumpPopoverProps {
  id: string;
  page: number;
  pageCount: number;
  onJump: (target: number) => void;
}

function PageJumpPopover({ id, page, pageCount, onJump }: PageJumpPopoverProps) {
  const { goTo } = useDocumentPageWords();
  const [value, setValue] = useState(String(page));
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = parsePageJumpInput(value, pageCount);
    if (target === null) {
      setError(`Digite um número entre 1 e ${pageCount}.`);
      return;
    }
    setError(null);
    onJump(target);
  }

  return (
    <div id={id} className="document-viewer-rail__popover document-viewer-rail__jump-popover">
      <form className="document-viewer-rail__jump-form" onSubmit={handleSubmit} noValidate>
        <div className="document-viewer-rail__jump-row">
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={5}
            className="document-viewer-rail__jump-input"
            aria-label={goTo}
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            placeholder={String(page)}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(null);
            }}
          />
          <button type="submit" className="document-viewer-rail__jump-submit">
            Ir
          </button>
        </div>
        {error && (
          <p id={errorId} className="document-viewer-rail__jump-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </div>
  );
}

interface ZoomPresetsMenuProps {
  id: string;
  zoomMode: DocumentZoomMode;
  effectiveZoom: number;
  onSelectFitWidth: () => void;
  onSelectFitPage: () => void;
  onSelectPreset: (zoom: number) => void;
}

function ZoomPresetItem({
  label,
  hint,
  checked,
  onSelect,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      className={
        checked
          ? "document-viewer-rail__menu-item document-viewer-rail__menu-item--active"
          : "document-viewer-rail__menu-item"
      }
      onClick={onSelect}
    >
      <span
        className="document-viewer-rail__menu-check material-symbols-outlined"
        aria-hidden="true"
      >
        {checked ? "check" : ""}
      </span>
      <span className="document-viewer-rail__menu-label">{label}</span>
      {hint && <span className="document-viewer-rail__menu-hint">{hint}</span>}
    </button>
  );
}

function ZoomPresetsMenu({
  id,
  zoomMode,
  effectiveZoom,
  onSelectFitWidth,
  onSelectFitPage,
  onSelectPreset,
}: ZoomPresetsMenuProps) {
  const { fit } = useDocumentPageWords();
  return (
    <div
      id={id}
      role="menu"
      aria-label="Opções de zoom"
      className="document-viewer-rail__popover document-viewer-rail__zoom-menu"
    >
      <ZoomPresetItem
        label="Ajustar à largura"
        hint="0"
        checked={zoomMode === "fit-width"}
        onSelect={onSelectFitWidth}
      />
      <ZoomPresetItem label={fit} checked={zoomMode === "fit-page"} onSelect={onSelectFitPage} />
      <span className="document-viewer-rail__menu-divider" aria-hidden="true" />
      {DOCUMENT_ZOOM_PRESETS.map((preset) => (
        <ZoomPresetItem
          key={preset}
          label={`${Math.round(preset * 100)}%`}
          checked={zoomMode === "custom" && Math.abs(effectiveZoom - preset) < 0.01}
          onSelect={() => onSelectPreset(preset)}
        />
      ))}
    </div>
  );
}
