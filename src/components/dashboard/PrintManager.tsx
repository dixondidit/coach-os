import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { Printer, X, Image as ImageIcon, ImageOff } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { signClientMedia, stillRequest } from '../../lib/clientMediaSigning';
import { prescriptionStill, prescriptionStillKey } from '../../lib/prescriptionMedia';
import { isGroup, type Prescription, type ProgramDay, type ProgramNode } from '../../lib/programGroups';
import type PrintSheetComponent from './PrintSheet';
import type { SignedStills } from './PrintSheet';
import SheetDialog from './SheetDialog';

type Props = {
    session: ProgramDay;
    clientName: string;
};

/** Every prescription on the sheet, in no particular order — this is a fetch list. */
function prescriptionsIn(nodes: ProgramNode[]): Prescription[] {
    return nodes.flatMap((node) => (isGroup(node) ? prescriptionsIn(node.children) : [node]));
}

/**
 * Resolves every still the sheet needs, on demand rather than on mount: a client
 * taps through a week to read sessions, and making each tap sign a batch of URLs
 * to serve the rare print is the wrong trade.
 */
function useSignedStills(session: ProgramDay, wanted: boolean, apiUrl: (input: string | URL) => string) {
    const [stills, setStills] = useState<SignedStills>({});
    const [pending, setPending] = useState(0);
    // Requests already in flight. A key names the asset and nothing about the
    // session, so a link stays good across a date change — and switching dates
    // mid-flight must not fire a second copy of a request whose decrement would
    // then never arrive.
    const requested = useRef(new Set<string>());

    useEffect(() => {
        if (!wanted) return;
        const outstanding = prescriptionsIn(session.nodes)
            .map((prescription) => prescriptionStill(prescription))
            .flatMap((still) => (still?.source === 'signed' ? [[prescriptionStillKey(still), still] as const] : []))
            .filter(([key]) => !requested.current.has(key));
        if (outstanding.length === 0) return;

        const unique = new Map(outstanding);
        setPending((count) => count + unique.size);
        for (const [key, still] of unique) {
            requested.current.add(key);
            // The same request the row's resting still made, so a sheet for the
            // open session is mostly answered already.
            void signClientMedia(stillRequest(still), { apiUrl }).then(
                (delivery) => delivery.url || null,
                () => null,
            ).then((url) => {
                setStills((current) => ({ ...current, [key]: url }));
                setPending((count) => count - 1);
            });
        }
    }, [session, wanted]);

    return { stills, isResolving: pending > 0 };
}

/**
 * The Print button and its settings dialog. The sheet itself (and `marked`,
 * which renders its notes) is a separate chunk fetched on the first open, so a
 * client who never prints never downloads it. Once loaded it stays mounted.
 * The dialog uses the shared SheetDialog pattern (#354, #481): bottom sheet on
 * phones, centered on desktop, closing on Escape or backdrop tap and returning
 * focus to Print.
 */
export default function PrintManager({ session, clientName }: Props) {
    const { apiUrl } = useDashboardRuntime();
    const [isOpen, setIsOpen] = useState(false);
    const [includeImages, setIncludeImages] = useState(true);
    const [PrintSheet, setPrintSheet] = useState<typeof PrintSheetComponent>();
    const { stills, isResolving } = useSignedStills(session, isOpen && includeImages, apiUrl);
    const dialog = useRef<HTMLDialogElement>(null);
    const opener = useRef<HTMLButtonElement>(null);
    const titleId = useId();

    const open = () => {
        setIsOpen(true);
        // A failed chunk download closes the modal; the next Print click retries.
        if (!PrintSheet) void import('./PrintSheet').then((sheet) => setPrintSheet(() => sheet.default), () => setIsOpen(false));
    };

    const handleClosed = () => {
        setIsOpen(false);
    };

    const handlePrint = () => {
        // Leave the top layer first so the dialog is not on the printed page.
        dialog.current?.close();
        window.print();
    };

    const preparing = isResolving || !PrintSheet;

    return (
        <>
            <button
                ref={opener}
                type="button"
                onClick={open}
                aria-label="Print"
                title="Print this session"
                className="flex h-11 w-11 items-center justify-center rounded-full border border-dash-line bg-white text-dash-muted transition-colors hover:border-dash-ink hover:text-dash-ink sm:w-auto sm:gap-1.5 sm:px-3.5 sm:text-xs sm:font-semibold"
            >
                <Printer size={15} aria-hidden="true" />
                <span className="hidden sm:inline">Print</span>
            </button>

            <SheetDialog
                open={isOpen}
                labelledBy={titleId}
                onClose={handleClosed}
                dialogRef={dialog}
                returnFocusTo={opener}
                className="no-print"
            >
                {isOpen && (
                    <div>
                        <div className="flex items-center justify-between gap-3 border-b border-dash-line pb-3">
                            <h2 id={titleId} className="flex items-center gap-2 text-base font-bold text-dash-ink">
                                <Printer size={18} className="text-dash-accent" aria-hidden="true" />
                                Print Workout
                            </h2>
                            <button
                                type="button"
                                onClick={() => dialog.current?.close()}
                                aria-label="Close"
                                className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-dash-muted transition-colors hover:bg-dash-ground hover:text-dash-ink"
                            >
                                <X size={20} aria-hidden="true" />
                            </button>
                        </div>

                        <div className="mt-4 space-y-4">
                            <button
                                type="button"
                                aria-pressed={includeImages}
                                onClick={() => setIncludeImages(!includeImages)}
                                className={`flex min-h-11 w-full items-center justify-between rounded-[10px] border-[1.5px] px-4 py-3 text-left transition-colors ${
                                    includeImages
                                        ? 'border-dash-accent bg-dash-accent-tint text-dash-ink'
                                        : 'border-dash-control-edge bg-white text-dash-muted hover:border-dash-ink hover:text-dash-ink'
                                }`}
                            >
                                <span className="flex items-center gap-3">
                                    {includeImages
                                        ? <ImageIcon size={18} className="text-dash-accent" aria-hidden="true" />
                                        : <ImageOff size={18} aria-hidden="true" />}
                                    <span className="text-sm font-bold">Include Images</span>
                                </span>
                                <span
                                    aria-hidden="true"
                                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
                                        includeImages ? 'border-dash-accent bg-dash-accent' : 'border-dash-control-edge bg-white'
                                    }`}
                                >
                                    {includeImages && <span className="h-2 w-2 rounded-full bg-white" />}
                                </span>
                            </button>

                            {/* Private media is signed on demand and the sheet is
                                fetched on first open, so it is not printable the
                                instant the modal opens. */}
                            <button
                                type="button"
                                onClick={handlePrint}
                                disabled={preparing}
                                className="flex min-h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-dash-ink px-4 text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                <Printer size={16} aria-hidden="true" />
                                {preparing ? 'Preparing sheet…' : 'Print Now'}
                            </button>
                        </div>
                    </div>
                )}
            </SheetDialog>

            {PrintSheet && <PrintSheet session={session} clientName={clientName} images={includeImages} stills={stills} />}
        </>
    );
}
