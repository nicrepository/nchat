/**
 * Pointer, touch-pinch, double-click/tap, and keyboard interaction state for
 * ImageRenderer zoom, conditional pan, and fit-to-screen reset (issue #1203).
 */

import {
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type { Dimensions, ImageFitLayout } from "./imageFitLayout";
import {
  MIN_IMAGE_ZOOM,
  ZERO_PAN_BOUNDS,
  ZERO_POINT,
  canPanImage,
  clampImageZoom,
  clampPanOffset,
  computePanBounds,
  computePinchDistance,
  computePinchZoom,
  stepZoomIn,
  stepZoomOut,
  toggleQuickZoom,
  type PanBounds,
  type Point,
} from "./imageZoomPan";

const DOUBLE_TAP_MAX_MS = 300;
const DOUBLE_TAP_MAX_DISTANCE_PX = 28;
const TOUCH_DBLCLICK_SUPPRESS_MS = 400;
const TAP_MOVE_THRESHOLD_PX = 10;
const SWIPE_THRESHOLD_PX = 56;

interface ZoomState {
  key: string | undefined;
  zoom: number;
  pan: Point;
}

interface DragState {
  pointerId: number;
  start: Point;
  panStart: Point;
  moved: boolean;
}

interface PinchState {
  startDistance: number;
  startZoom: number;
}

interface LastTap {
  time: number;
  point: Point;
}

interface UseImageZoomPanOptions {
  viewportSize: Dimensions | null;
  fitLayout: ImageFitLayout | null;
  resetKey?: string;
  onSwipe?: (step: -1 | 1) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("button"));
}

function boundsForZoom(
  viewportSize: Dimensions | null,
  fitLayout: ImageFitLayout | null,
  zoom: number,
): PanBounds {
  if (!viewportSize || !fitLayout || zoom <= MIN_IMAGE_ZOOM) return ZERO_PAN_BOUNDS;
  return computePanBounds(viewportSize, {
    width: fitLayout.width * zoom,
    height: fitLayout.height * zoom,
  });
}

function readPinchPair(pointers: Map<number, Point>): [Point, Point] | null {
  if (pointers.size < 2) return null;
  const iterator = pointers.values();
  const first = iterator.next().value;
  const second = iterator.next().value;
  if (!first || !second) return null;
  return [first, second];
}

function isDoubleTap(previous: LastTap | null, now: number, point: Point): boolean {
  if (!previous) return false;
  if (now - previous.time > DOUBLE_TAP_MAX_MS) return false;
  return computePinchDistance(previous.point, point) <= DOUBLE_TAP_MAX_DISTANCE_PX;
}

export function useImageZoomPan({
  viewportSize,
  fitLayout,
  resetKey,
  onSwipe,
}: UseImageZoomPanOptions) {
  const [state, setState] = useState<ZoomState>({
    key: resetKey,
    zoom: MIN_IMAGE_ZOOM,
    pan: ZERO_POINT,
  });
  const [isDragging, setIsDragging] = useState(false);

  const pointersRef = useRef<Map<number, Point>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const lastTapRef = useRef<LastTap | null>(null);
  const lastTouchToggleAtRef = useRef(0);

  const active = state.key === resetKey;
  const zoom = active ? state.zoom : MIN_IMAGE_ZOOM;
  const rawPan = active ? state.pan : ZERO_POINT;
  const panBounds = boundsForZoom(viewportSize, fitLayout, zoom);
  const canPan = Boolean(viewportSize && fitLayout && canPanImage(viewportSize, fitLayout, zoom));
  const pan = canPan ? clampPanOffset(rawPan, panBounds) : ZERO_POINT;
  const isZoomed = zoom > MIN_IMAGE_ZOOM;
  const effectiveScale = fitLayout ? fitLayout.scale * zoom : zoom;

  const applyZoom = useCallback(
    (resolveNext: (currentZoom: number) => number) => {
      setState((current) => {
        const baseZoom = current.key === resetKey ? current.zoom : MIN_IMAGE_ZOOM;
        const basePan = current.key === resetKey ? current.pan : ZERO_POINT;
        const nextZoom = clampImageZoom(resolveNext(baseZoom));
        const nextBounds = boundsForZoom(viewportSize, fitLayout, nextZoom);
        const nextPan =
          nextZoom <= MIN_IMAGE_ZOOM ? ZERO_POINT : clampPanOffset(basePan, nextBounds);
        return { key: resetKey, zoom: nextZoom, pan: nextPan };
      });
    },
    [fitLayout, resetKey, viewportSize],
  );

  const zoomIn = useCallback(() => applyZoom(stepZoomIn), [applyZoom]);
  const zoomOut = useCallback(() => applyZoom(stepZoomOut), [applyZoom]);
  const quickZoom = useCallback(() => applyZoom(toggleQuickZoom), [applyZoom]);
  const resetZoom = useCallback(() => {
    setState({ key: resetKey, zoom: MIN_IMAGE_ZOOM, pan: ZERO_POINT });
  }, [resetKey]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || isEditableTarget(event.target)) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [resetZoom, zoomIn, zoomOut]);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (isButtonTarget(event.target)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, point);

    const pair = readPinchPair(pointersRef.current);
    if (pair) {
      dragRef.current = null;
      lastTapRef.current = null;
      pinchRef.current = {
        startDistance: computePinchDistance(pair[0], pair[1]),
        startZoom: zoom,
      };
      setIsDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }

    if (!canPan && event.pointerType !== "touch") return;
    dragRef.current = { pointerId: event.pointerId, start: point, panStart: pan, moved: false };
    setIsDragging(canPan);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!pointersRef.current.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, point);

    if (pinchRef.current) {
      const pair = readPinchPair(pointersRef.current);
      if (!pair) return;
      const distance = computePinchDistance(pair[0], pair[1]);
      const nextZoom = computePinchZoom(
        pinchRef.current.startZoom,
        pinchRef.current.startDistance,
        distance,
      );
      applyZoom(() => nextZoom);
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (Math.hypot(dx, dy) > TAP_MOVE_THRESHOLD_PX) drag.moved = true;
    if (!canPan) return;
    const clamped = clampPanOffset({ x: drag.panStart.x + dx, y: drag.panStart.y + dy }, panBounds);
    setState({ key: resetKey, zoom, pan: clamped });
  }

  function endPointer(event: PointerEvent<HTMLDivElement>, allowTapToggle: boolean) {
    const point = { x: event.clientX, y: event.clientY };
    const hadDrag = dragRef.current?.pointerId === event.pointerId ? dragRef.current : null;
    pointersRef.current.delete(event.pointerId);
    event.currentTarget.releasePointerCapture?.(event.pointerId);

    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (hadDrag) dragRef.current = null;
    if (pointersRef.current.size === 0) setIsDragging(false);

    if (!allowTapToggle || event.pointerType !== "touch" || !hadDrag) {
      lastTapRef.current = null;
      return;
    }
    finishTouch(hadDrag, point);
  }

  function finishTouch(drag: DragState, point: Point) {
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (drag.moved || Math.hypot(dx, dy) > TAP_MOVE_THRESHOLD_PX) {
      lastTapRef.current = null;
      if (!isZoomed && Math.abs(dx) >= SWIPE_THRESHOLD_PX && Math.abs(dx) > 2 * Math.abs(dy)) {
        onSwipe?.(dx < 0 ? 1 : -1);
      }
      return;
    }
    const now = Date.now();
    if (isDoubleTap(lastTapRef.current, now, point)) {
      lastTapRef.current = null;
      lastTouchToggleAtRef.current = now;
      quickZoom();
      return;
    }
    lastTapRef.current = { time: now, point };
  }

  function onDoubleClick(event: MouseEvent<HTMLDivElement>) {
    if (isButtonTarget(event.target)) return;
    if (Date.now() - lastTouchToggleAtRef.current < TOUCH_DBLCLICK_SUPPRESS_MS) return;
    quickZoom();
  }

  return {
    zoom,
    pan,
    canPan,
    isZoomed,
    isDragging,
    effectiveScale,
    zoomIn,
    zoomOut,
    resetZoom,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => endPointer(event, true),
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) => endPointer(event, false),
      onDoubleClick,
    },
  };
}
