import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

type Props = ComponentProps<"button"> & {
  "aria-label": string;
  hint?: string;
};

function placeTooltip(button: HTMLElement, tooltip: HTMLElement) {
  const box = button.getBoundingClientRect();
  const { width, height } = tooltip.getBoundingClientRect();
  const gap = 6;
  const above = box.top - height - gap;
  const left = box.left + (box.width - width) / 2;
  tooltip.style.left = Math.max(gap, Math.min(left, window.innerWidth - width - gap)) + "px";
  tooltip.style.top =
    Math.max(
      gap,
      Math.min(above >= gap ? above : box.bottom + gap, window.innerHeight - height - gap),
    ) + "px";
}

// No wrapper: the toolbar, the picker anchors and the inline edit bar all rely
// on the button itself remaining a direct child.
export default function ComposerButton({ hint, onClick, ...button }: Props) {
  const id = useId();
  const [trigger, setTrigger] = useState<{
    element: HTMLButtonElement;
    disabled: boolean;
    visible: boolean;
  } | null>(null);
  const { element: anchor, visible } = trigger ?? {};
  if (trigger && trigger.disabled !== Boolean(button.disabled)) setTrigger(null);
  const tip = useRef<HTMLSpanElement>(null);
  const label = button["aria-label"];
  const detail = hint ?? (button.disabled ? "Indisponível" : undefined);

  function close() {
    setTrigger(null);
  }

  useLayoutEffect(() => {
    if (!trigger || trigger.visible) return;
    const timer = window.setTimeout(() => setTrigger({ ...trigger, visible: true }), 350);
    return () => window.clearTimeout(timer);
  }, [trigger]);

  useLayoutEffect(() => {
    if (!anchor) return;
    const dismiss = () => setTrigger(null);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (visible) event.stopPropagation();
      dismiss();
    };
    const outside = (event: Event) => {
      if (!anchor.contains(event.target as Node)) dismiss();
    };
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerover", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerover", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor, visible]);

  useLayoutEffect(() => {
    if (anchor && tip.current) placeTooltip(anchor, tip.current);
  }, [anchor, visible, label, detail]);

  return (
    <>
      <button
        {...button}
        aria-describedby={visible ? id : undefined}
        aria-description={button.disabled ? detail : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch" || button["aria-expanded"]) return;
          const target = event.currentTarget;
          if (!visible) setTrigger({ element: target, disabled: target.disabled, visible: false });
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible"))
            setTrigger({
              element: event.currentTarget,
              disabled: event.currentTarget.disabled,
              visible: true,
            });
        }}
        onPointerLeave={close}
        onBlur={close}
        onPointerDown={close}
        onClick={(event) => {
          close();
          onClick?.(event);
        }}
      />
      {visible &&
        createPortal(
          <span id={id} className="composer-tooltip" role="tooltip" ref={tip}>
            <span aria-hidden="true">{label}</span>
            {detail && <> · {detail}</>}
          </span>,
          document.body,
        )}
    </>
  );
}
