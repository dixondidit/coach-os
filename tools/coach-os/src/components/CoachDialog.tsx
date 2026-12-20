import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

export type CoachDialogVariant = 'modal' | 'drawer';

export interface CoachDialogProps {
  /** Whether the dialog is open. Defaults to true for conditionally-mounted dialogs. */
  open?: boolean;
  /** Called when the user dismisses the dialog via Escape or backdrop click. */
  onClose: () => void;
  /** Centered modal (default) or right-side drawer. */
  variant?: CoachDialogVariant;
  /** Explicit element to focus when the dialog closes (overrides automatic trigger capture). */
  returnFocusTo?: FocusableElementLike | null;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  className?: string;
  children: ReactNode;
}

export interface DialogElementLike {
  open: boolean;
  showModal?: () => void;
  close?: () => void;
  contains: (node: Node | null) => boolean;
}

export interface FocusableElementLike {
  isConnected: boolean;
  disabled?: boolean;
  focus: () => void;
}

export interface DocumentFocusLike {
  activeElement: Element | null;
  body: Element | null;
  documentElement: Element | null;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const FOCUSABLE_TRIGGER_SELECTOR = 'button, a[href], summary, input, select, textarea, [tabindex]:not([tabindex="-1"])';

let lastClickedControl: FocusableElementLike | null = null;
let clickTrackerInstalled = false;

function asFocusable(element: Element | null): FocusableElementLike | null {
  return element && typeof (element as HTMLElement).focus === 'function' ? (element as HTMLElement) : null;
}

function isDocumentFallback(element: Element | null, doc: DocumentFocusLike): boolean {
  return !element || element === doc.body || element === doc.documentElement;
}

function isUsableFocusTarget(element: FocusableElementLike | null, dialog: DialogElementLike): element is FocusableElementLike {
  return Boolean(element && element.isConnected && !element.disabled && !dialog.contains(element as unknown as Node));
}

/**
 * WebKit does not move `document.activeElement` onto a `<button>` when clicked
 * with a pointer, leaving `activeElement` on `document.body`. Tracking the last
 * clicked control in capture phase lets `<CoachDialog>` still restore focus to
 * the invoking trigger when `document.activeElement` is the document body.
 */
function ensureClickTracker() {
  if (clickTrackerInstalled || typeof document === 'undefined') return;
  clickTrackerInstalled = true;
  document.addEventListener('click', (event) => {
    const target = event.target;
    const control = target instanceof Element ? target.closest(FOCUSABLE_TRIGGER_SELECTOR) : null;
    lastClickedControl = asFocusable(control);
  }, true);
  document.addEventListener('focusin', () => {
    lastClickedControl = null;
  }, true);
}

ensureClickTracker();

function captureInvokingFocus(
  doc: DocumentFocusLike = document,
  fallbackClicked: FocusableElementLike | null = lastClickedControl,
): FocusableElementLike | null {
  if (!isDocumentFallback(doc.activeElement, doc)) {
    return asFocusable(doc.activeElement);
  }
  return fallbackClicked && fallbackClicked.isConnected ? fallbackClicked : null;
}

/**
 * Opens a native `<dialog>` modally via `.showModal()` and returns a cleanup
 * function that closes it and restores focus to the invoking element when
 * focus remained inside the dialog (or fell back to document/body).
 */
export function mountModalDialog(
  dialog: DialogElementLike,
  previousFocus: FocusableElementLike | null,
  doc: DocumentFocusLike = document,
  fallbackClicked: FocusableElementLike | null = lastClickedControl,
): () => void {
  // If a preceding dialog unmounted and restored focus during this same commit,
  // re-capture that restored element rather than holding a detached node.
  let target = previousFocus;
  if (!target || !target.isConnected || dialog.contains(target as unknown as Node)) {
    const candidate = captureInvokingFocus(doc, fallbackClicked);
    target = candidate && !dialog.contains(candidate as unknown as Node) ? candidate : null;
  }

  if (!dialog.open && typeof dialog.showModal === 'function') {
    dialog.showModal();
  }

  return () => {
    const activeBeforeClose = doc.activeElement;
    const focusWasInside = isDocumentFallback(activeBeforeClose, doc) || dialog.contains(activeBeforeClose);
    if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
    if (focusWasInside && target && target.isConnected && !dialog.contains(target as unknown as Node)) {
      if (!target.disabled) {
        if ((doc.activeElement as unknown) !== target) target.focus();
      } else if (typeof queueMicrotask === 'function') {
        // React commits sibling attribute updates (such as re-enabling a busy
        // trigger button) in the same synchronous commit after deletion cleanups.
        queueMicrotask(() => {
          if (isUsableFocusTarget(target, dialog) && isDocumentFallback(doc.activeElement, doc)) {
            target.focus();
          }
        });
      }
    }
  };
}

/**
 * Handles Escape keydown inside `<CoachDialog>`. Prevents default and stops
 * propagation so background window Escape listeners such as `useRowSwap` do
 * not cancel alongside closing the dialog.
 */
export function handleCoachDialogKeyDown(
  event: Pick<KeyboardEvent<HTMLDialogElement>, 'key' | 'defaultPrevented' | 'preventDefault' | 'stopPropagation'> & {
    nativeEvent?: Pick<globalThis.KeyboardEvent, 'isComposing'>;
  },
  onClose: () => void,
) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent?.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  onClose();
}

/** Handles the native `<dialog>` `cancel` event by preventing uncontrolled close and invoking `onClose`. */
export function handleCoachDialogCancel(
  event: Pick<SyntheticEvent<HTMLDialogElement>, 'target' | 'currentTarget' | 'preventDefault'>,
  onClose: () => void,
) {
  if (event.target !== event.currentTarget) return;
  event.preventDefault();
  onClose();
}

/** Returns true only when a click originated and landed on the `<dialog>` backdrop itself. */
export function isCoachDialogBackdropClick(
  event: Pick<MouseEvent<HTMLDialogElement>, 'target' | 'currentTarget'>,
  mouseDownInside: boolean,
): boolean {
  return event.target === event.currentTarget && !mouseDownInside;
}

/**
 * Shared native `<dialog>` primitive for Coach OS modals and drawers (#557).
 * Uses `.showModal()` for top-layer stacking, inert background, focus trapping,
 * `aria-modal` semantics, Escape dismissal, backdrop-click dismissal, and
 * automatic focus restoration on close.
 */
export default function CoachDialog({
  open = true,
  onClose,
  variant = 'modal',
  returnFocusTo,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  className,
  children,
}: CoachDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<FocusableElementLike | null>(null);
  const wasOpenRef = useRef(false);
  const mouseDownInsideRef = useRef(false);

  // Capture the invoking element before React commits child autoFocus.
  if (open && !wasOpenRef.current && typeof document !== 'undefined') {
    previousFocusRef.current = returnFocusTo ?? captureInvokingFocus();
  }

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    wasOpenRef.current = true;
    const cleanup = mountModalDialog(dialog, returnFocusTo ?? previousFocusRef.current);
    return () => {
      wasOpenRef.current = false;
      previousFocusRef.current = null;
      cleanup();
    };
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      aria-modal="true"
      className={`coach-dialog coach-dialog--${variant}${className ? ` ${className}` : ''}`}
      onCancel={(event) => handleCoachDialogCancel(event, onClose)}
      onKeyDown={(event) => handleCoachDialogKeyDown(event, onClose)}
      onMouseDown={(event) => {
        mouseDownInsideRef.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        const startedInside = mouseDownInsideRef.current;
        mouseDownInsideRef.current = false;
        if (isCoachDialogBackdropClick(event, startedInside)) onClose();
      }}
    >
      <div className="coach-dialog__body">
        {children}
      </div>
    </dialog>
  );
}
