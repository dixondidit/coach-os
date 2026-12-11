export function canLeaveClientWorkspace(dirty: boolean, confirmLeave: () => boolean) {
  return !dirty || confirmLeave();
}
