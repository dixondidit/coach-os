import CommunicationPanel from '../../../../src/components/dashboard/CommunicationPanel';

type Props = {
  clientName: string;
  email: string;
  onOpenBuild: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenWorkout?: (date: string, context: string, label?: string) => void;
  focusMessage?: { conversationId: string; messageId?: string; revision: number } | null;
};

/**
 * The client's Messages mode (`?view=messages`): the shared Communication
 * panel. ClientSpace mounts it only once Messages is opened, because the panel
 * fetches the thread and marks client messages read.
 */
export default function ClientMessages({ clientName, email, onOpenBuild, onDirtyChange, onOpenWorkout, focusMessage }: Props) {
  return <div className="mx-auto max-w-6xl px-4 py-6">
    <header className="mb-3 flex items-center justify-between gap-4">
      <div><h1 className="text-2xl font-bold tracking-tight text-gray-900">{clientName}</h1><p className="text-sm text-gray-600">Messages</p></div>
      <button onClick={onOpenBuild} className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-800">Open plan →</button>
    </header>
    <CommunicationPanel endpoint={`/api/client-communication?email=${encodeURIComponent(email)}`} coach clientName={clientName} onDirtyChange={onDirtyChange} onOpenWorkout={onOpenWorkout} focusMessage={focusMessage} />
  </div>;
}
