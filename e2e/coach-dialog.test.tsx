import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { findAll, parseMarkup, textOf } from './support/rendered-markup';

const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const CoachReact = coachRequire('react') as typeof import('react');
const { renderToStaticMarkup: renderCoachMarkup } = coachRequire('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = CoachReact;

const {
  default: CoachDialog,
  mountModalDialog,
  handleCoachDialogKeyDown,
  handleCoachDialogCancel,
  isCoachDialogBackdropClick,
} = await import('../tools/coach-os/src/components/CoachDialog');
const { default: MediaFixDrawer } = await import('../tools/coach-os/src/components/MediaFixDrawer');
const { default: VocabularyManager } = await import('../tools/coach-os/src/components/VocabularyManager');
const { TemplateDialog } = await import('../tools/coach-os/src/components/build/WorkoutTemplates');
const { ResourceDialog } = await import('../tools/coach-os/src/components/build/ClientResources');

test('CoachDialog renders native modal and drawer <dialog> semantics with aria-label/aria-labelledby', () => {
  const modalHtml = renderCoachMarkup(CoachReact.createElement(CoachDialog, {
    onClose: () => undefined,
    'aria-label': 'Sample modal',
    'aria-describedby': 'sample-modal-description',
    className: 'max-w-lg',
    children: CoachReact.createElement('p', { id: 'sample-modal-description' }, 'Modal body'),
  }));
  const modalRoot = parseMarkup(modalHtml);
  const [modal] = findAll(modalRoot, (el) => el.tag === 'dialog');
  assert.ok(modal, 'renders a native <dialog>');
  assert.equal(modal.attrs['aria-modal'], 'true');
  assert.equal(modal.attrs['aria-label'], 'Sample modal');
  assert.equal(modal.attrs['aria-describedby'], 'sample-modal-description');
  assert.match(modal.attrs.class, /\bcoach-dialog\b/);
  assert.match(modal.attrs.class, /\bcoach-dialog--modal\b/);
  assert.match(modal.attrs.class, /\bmax-w-lg\b/);
  assert.equal(textOf(modal), 'Modal body');

  const drawerHtml = renderCoachMarkup(CoachReact.createElement(CoachDialog, {
    onClose: () => undefined,
    variant: 'drawer',
    'aria-labelledby': 'drawer-heading',
    children: CoachReact.createElement('h2', { id: 'drawer-heading' }, 'Drawer heading'),
  }));
  const [drawer] = findAll(parseMarkup(drawerHtml), (el) => el.tag === 'dialog');
  assert.ok(drawer, 'renders a native drawer <dialog>');
  assert.equal(drawer.attrs['aria-modal'], 'true');
  assert.equal(drawer.attrs['aria-labelledby'], 'drawer-heading');
  assert.match(drawer.attrs.class, /\bcoach-dialog--drawer\b/);

  const closedHtml = renderCoachMarkup(CoachReact.createElement(CoachDialog, {
    open: false,
    onClose: () => undefined,
    'aria-label': 'Closed modal',
    children: CoachReact.createElement('p', null, 'Hidden'),
  }));
  assert.equal(closedHtml, '');
});

test('mountModalDialog calls showModal(), closes on cleanup, and restores focus to the invoking element', () => {
  const events: string[] = [];
  const doc = {
    activeElement: null as Element | null,
    body: {} as Element,
    documentElement: {} as Element,
  };
  const invoker = {
    isConnected: true,
    focus() {
      events.push('invoker.focus');
      doc.activeElement = invoker as unknown as Element;
    },
  };
  const insideButton = {
    isConnected: true,
    focus() {
      events.push('inside.focus');
      doc.activeElement = insideButton as unknown as Element;
    },
  };
  doc.activeElement = invoker as unknown as Element;

  const dialog = {
    open: false,
    showModal() {
      events.push('dialog.showModal');
      this.open = true;
      insideButton.focus();
    },
    close() {
      events.push('dialog.close');
      this.open = false;
      doc.activeElement = doc.body;
    },
    contains(node: Node | null) {
      return (node as unknown) === insideButton || (node as unknown) === dialog;
    },
  };

  const cleanup = mountModalDialog(dialog, invoker, doc);
  assert.equal(dialog.open, true);
  assert.equal(doc.activeElement, insideButton as unknown as Element);

  cleanup();
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, invoker as unknown as Element);
  assert.deepEqual(events, ['dialog.showModal', 'inside.focus', 'dialog.close', 'invoker.focus']);
});

test('mountModalDialog re-captures restored focus when switching directly from one dialog to another', () => {
  const doc = {
    activeElement: null as Element | null,
    body: {} as Element,
    documentElement: {} as Element,
  };
  const trigger = {
    isConnected: true,
    focus() {
      doc.activeElement = trigger as unknown as Element;
    },
  };
  const detachedButton = {
    isConnected: false,
    focus() {
      throw new Error('should not focus detached element');
    },
  };
  // Simulates StepDialog cleanup having already restored focus to trigger before ReviewDialog mounts.
  doc.activeElement = trigger as unknown as Element;

  let restored = false;
  trigger.focus = () => {
    restored = true;
    doc.activeElement = trigger as unknown as Element;
  };

  const dialog = {
    open: false,
    showModal() {
      this.open = true;
      doc.activeElement = dialog as unknown as Element;
    },
    close() {
      this.open = false;
      doc.activeElement = doc.body;
    },
    contains(node: Node | null) {
      return (node as unknown) === dialog;
    },
  };

  const cleanup = mountModalDialog(dialog, detachedButton, doc);
  cleanup();
  assert.equal(restored, true, 'restores focus to the live trigger instead of the detached element');
  assert.equal(doc.activeElement, trigger as unknown as Element);
});

test('mountModalDialog falls back to last clicked control when WebKit leaves activeElement on body', () => {
  const doc = {
    activeElement: null as Element | null,
    body: {} as Element,
    documentElement: {} as Element,
  };
  doc.activeElement = doc.body;
  let focused = 0;
  const clickedTrigger = {
    isConnected: true,
    focus() {
      focused += 1;
      doc.activeElement = clickedTrigger as unknown as Element;
    },
  };
  const dialog = {
    open: false,
    showModal() {
      this.open = true;
      doc.activeElement = dialog as unknown as Element;
    },
    close() {
      this.open = false;
      doc.activeElement = doc.body;
    },
    contains(node: Node | null) {
      return (node as unknown) === dialog;
    },
  };

  const cleanup = mountModalDialog(dialog, null, doc, clickedTrigger);
  cleanup();
  assert.equal(focused, 1, 'restores focus to the clicked trigger when activeElement stayed on body');
  assert.equal(doc.activeElement, clickedTrigger as unknown as Element);
});

test('mountModalDialog skips a disabled target, and restores focus if it re-enables in the same commit', async () => {
  const doc = {
    activeElement: null as Element | null,
    body: {} as Element,
    documentElement: {} as Element,
  };
  let focused = 0;
  const trigger = {
    isConnected: true,
    disabled: true,
    focus() {
      focused += 1;
      doc.activeElement = trigger as unknown as Element;
    },
  };
  doc.activeElement = trigger as unknown as Element;
  const dialog = {
    open: false,
    showModal() {
      this.open = true;
      doc.activeElement = dialog as unknown as Element;
    },
    close() {
      this.open = false;
      doc.activeElement = doc.body;
    },
    contains(node: Node | null) {
      return (node as unknown) === dialog;
    },
  };

  // Permanently disabled target is skipped.
  let cleanup = mountModalDialog(dialog, trigger, doc);
  cleanup();
  await Promise.resolve();
  assert.equal(focused, 0, 'does not focus a button that remains disabled');

  // Target disabled during unmount cleanup that re-enables before microtask flush receives focus.
  cleanup = mountModalDialog(dialog, trigger, doc);
  cleanup();
  trigger.disabled = false;
  await Promise.resolve();
  assert.equal(focused, 1, 'restores focus once the trigger re-enables in the same commit');
  assert.equal(doc.activeElement, trigger as unknown as Element);
});

test('Escape keydown prevents default, stops propagation (preserving useRowSwap), and invokes onClose', () => {
  let closed = 0;
  let prevented = false;
  let stopped = false;

  const event = {
    key: 'Escape',
    get defaultPrevented() { return prevented; },
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    nativeEvent: { isComposing: false },
  };

  handleCoachDialogKeyDown(event, () => { closed += 1; });
  assert.equal(closed, 1);
  assert.equal(prevented, true);
  assert.equal(stopped, true);

  // useRowSwap checks `event.key === 'Escape' && !event.defaultPrevented`; it must not fire.
  let swapCancelled = false;
  if (event.key === 'Escape' && !event.defaultPrevented) swapCancelled = true;
  assert.equal(swapCancelled, false);

  // Non-Escape, composing, or already-prevented events do not close the dialog.
  handleCoachDialogKeyDown({ ...event, key: 'Enter', defaultPrevented: false }, () => { closed += 1; });
  handleCoachDialogKeyDown({ ...event, key: 'Escape', defaultPrevented: false, nativeEvent: { isComposing: true } }, () => { closed += 1; });
  handleCoachDialogKeyDown({ ...event, key: 'Escape', defaultPrevented: true }, () => { closed += 1; });
  assert.equal(closed, 1);
});

test('native cancel event prevents uncontrolled close and invokes onClose', () => {
  const dialog = {} as HTMLDialogElement;
  let prevented = false;
  let closed = 0;

  handleCoachDialogCancel({
    target: dialog,
    currentTarget: dialog,
    preventDefault() { prevented = true; },
  }, () => { closed += 1; });

  assert.equal(prevented, true);
  assert.equal(closed, 1);

  // Cancel events from a nested target are ignored.
  handleCoachDialogCancel({
    target: {} as EventTarget,
    currentTarget: dialog,
    preventDefault() { prevented = false; },
  }, () => { closed += 1; });
  assert.equal(closed, 1);
});

test('backdrop click closes only when pointer started and ended on the <dialog> backdrop', () => {
  const dialog = {} as HTMLDialogElement;
  const inner = {} as EventTarget;

  assert.equal(isCoachDialogBackdropClick({ target: dialog, currentTarget: dialog }, false), true);
  assert.equal(isCoachDialogBackdropClick({ target: dialog, currentTarget: dialog }, true), false, 'dragging from inside out to backdrop does not close');
  assert.equal(isCoachDialogBackdropClick({ target: inner, currentTarget: dialog }, false), false, 'clicking inside content does not close');
});

test('migrated Build and Library dialogs render native <dialog aria-modal="true"> via CoachDialog', () => {
  const mediaFixHtml = renderCoachMarkup(CoachReact.createElement(MediaFixDrawer, {
    exerciseName: 'Goblet Squat',
    workshopHref: '/library',
    onClose: () => undefined,
  }));
  const [mediaFix] = findAll(parseMarkup(mediaFixHtml), (el) => el.tag === 'dialog');
  assert.ok(mediaFix);
  assert.equal(mediaFix.attrs['aria-modal'], 'true');
  assert.equal(mediaFix.attrs['aria-label'], 'Media for Goblet Squat');
  assert.match(mediaFix.attrs.class, /\bcoach-dialog--drawer\b/);

  const vocabHtml = renderCoachMarkup(CoachReact.createElement(VocabularyManager, {
    vocabulary: [],
    exercises: [],
    onClose: () => undefined,
    onDecision: () => undefined,
  }));
  const [vocab] = findAll(parseMarkup(vocabHtml), (el) => el.tag === 'dialog');
  assert.ok(vocab);
  assert.equal(vocab.attrs['aria-modal'], 'true');
  assert.equal(vocab.attrs['aria-label'], 'Manage Vocabulary');
  assert.match(vocab.attrs.class, /\bcoach-dialog--drawer\b/);

  const templateHtml = renderCoachMarkup(CoachReact.createElement(TemplateDialog, {
    state: {
      isOpen: true,
      templates: [],
      isLoading: false,
      open: () => undefined,
      close: () => undefined,
      save: async () => undefined,
      apply: () => undefined,
      remove: async () => undefined,
    },
  }));
  const [templateDialog] = findAll(parseMarkup(templateHtml), (el) => el.tag === 'dialog');
  assert.ok(templateDialog);
  assert.equal(templateDialog.attrs['aria-modal'], 'true');
  assert.equal(templateDialog.attrs['aria-labelledby'], 'workout-templates-dialog-title');

  const resourceHtml = renderCoachMarkup(CoachReact.createElement(ResourceDialog, {
    state: {
      resources: [],
      isDialogOpen: true,
      editing: { title: '', url: '', type: 'link' },
      setEditing: () => undefined,
      openNew: () => undefined,
      openEdit: () => undefined,
      closeDialog: () => undefined,
      save: async () => undefined,
      remove: async () => undefined,
    },
  }));
  const [resourceDialog] = findAll(parseMarkup(resourceHtml), (el) => el.tag === 'dialog');
  assert.ok(resourceDialog);
  assert.equal(resourceDialog.attrs['aria-modal'], 'true');
  assert.equal(resourceDialog.attrs['aria-labelledby'], 'client-resource-dialog-title');
});

test('all 12 issue #557 components use CoachDialog with zero bare fixed inset-0 overlays remaining', () => {
  const migratedFiles = [
    'tools/coach-os/src/components/build/WorkoutTemplates.tsx',
    'tools/coach-os/src/components/build/ClientResources.tsx',
    'tools/coach-os/src/components/MediaFixDrawer.tsx',
    'tools/coach-os/src/components/VocabularyManager.tsx',
    'tools/coach-os/src/components/InstructionVocabularyManager.tsx',
    'tools/coach-os/src/components/MediaCatalogue.tsx',
    'tools/coach-os/src/components/MediaAdoptionReview.tsx',
    'tools/coach-os/src/components/MediaCaptionManager.tsx',
    'tools/coach-os/src/components/MediaCaptionBatchWorkflow.tsx',
    'tools/coach-os/src/components/MediaInformationManager.tsx',
    'tools/coach-os/src/components/MediaLifecycleManager.tsx',
    'tools/coach-os/src/components/MediaWalkthrough.tsx',
  ];

  for (const relPath of migratedFiles) {
    const source = readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
    assert.match(source, /<CoachDialog\b/, `${relPath} should render <CoachDialog>`);
    assert.doesNotMatch(source, /\bfixed\s+inset-0\b/, `${relPath} should not contain bare fixed inset-0 overlays`);
  }
});
