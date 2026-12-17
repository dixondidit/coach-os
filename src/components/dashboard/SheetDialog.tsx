import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

type SheetDialogProps = {
    open: boolean;
    labelledBy: string;
    onClose: () => void;
    canDismiss?: () => boolean;
    dialogRef: RefObject<HTMLDialogElement | null>;
    /**
     * Where focus moves right after showModal():
     * - 'container': the dialog panel itself, so phones do not raise the keypad unasked
     * - 'auto': native showModal() default (first focusable descendant)
     * - RefObject: a specific control inside the dialog (e.g. a form field)
     */
    initialFocus?: 'container' | 'auto' | RefObject<HTMLElement | null>;
    /** Explicit element to restore focus to on close; falls back to document.activeElement on open. */
    returnFocusTo?: RefObject<HTMLElement | null>;
    className?: string;
    children: ReactNode;
};

/**
 * Shared native modal <dialog> for the client dashboard (#481): anchored as a
 * bottom sheet with a drag handle pill and safe-area padding on phones (< sm),
 * and centered on desktop (sm:+). Opening via showModal() traps Tab focus and
 * makes the background page inert; Escape and a backdrop tap (ignoring drags
 * starting or ending inside the panel) close it and return focus to its opener.
 */
export default function SheetDialog({
    open,
    labelledBy,
    onClose,
    canDismiss,
    dialogRef,
    initialFocus = 'auto',
    returnFocusTo,
    className = '',
    children,
}: SheetDialogProps) {
    const panelRef = useRef<HTMLDivElement>(null);
    const opener = useRef<HTMLElement | null>(null);
    // Require both pointerdown and pointerup on the backdrop so drags starting
    // or ending inside the panel never dismiss the dialog.
    const pressedBackdrop = useRef(false);

    useEffect(() => {
        const element = dialogRef.current;
        if (!element) return;
        if (open && !element.open) {
            opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
                ? document.activeElement
                : null;
            element.showModal();
            if (initialFocus === 'container') {
                panelRef.current?.focus();
            } else if (initialFocus !== 'auto') {
                initialFocus.current?.focus();
            }
        } else if (!open && element.open) {
            element.close();
        }
    }, [open]);

    const handleClosed = () => {
        pressedBackdrop.current = false;
        const returnTo = returnFocusTo?.current ?? opener.current;
        opener.current = null;
        if (returnTo?.isConnected) returnTo.focus();
        onClose();
    };

    return (
        <dialog
            ref={dialogRef}
            aria-labelledby={labelledBy}
            onClose={handleClosed}
            onCancel={event => { if (canDismiss && !canDismiss()) event.preventDefault(); }}
            onPointerDown={(event) => {
                pressedBackdrop.current = event.target === event.currentTarget;
            }}
            onPointerUp={(event) => {
                if (event.target !== event.currentTarget) pressedBackdrop.current = false;
            }}
            onClick={(event) => {
                const hitBackdrop = pressedBackdrop.current && event.target === event.currentTarget;
                pressedBackdrop.current = false;
                if (hitBackdrop && (!canDismiss || canDismiss())) event.currentTarget.close();
            }}
            className={`fixed inset-0 mx-auto mb-0 mt-auto max-h-[90dvh] w-full max-w-md overflow-hidden rounded-t-[18px] rounded-b-none border-0 bg-white p-0 text-left text-dash-ink shadow-[0_-6px_24px_rgba(21,33,59,0.18)] outline-none backdrop:bg-black/45 sm:my-auto sm:w-[calc(100%-2rem)] sm:rounded-[18px] sm:shadow-[0_18px_44px_rgba(21,33,59,0.22)] ${className}`.trim()}
        >
            <div
                ref={panelRef}
                tabIndex={-1}
                className="max-h-[90dvh] overflow-y-auto overscroll-contain px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-2 outline-none sm:p-5"
            >
                <div aria-hidden="true" className="mx-auto mb-2.5 h-1 w-9 rounded-full bg-dash-control sm:hidden" />
                {children}
            </div>
        </dialog>
    );
}
