/** Width presets: min(preset, 95vw). */
export type AppDialogSize = 'sm' | 'md' | 'lg' | 'xl'

/** Width classes for the dialog presets. */
export const SIZE_CLASS: Record<AppDialogSize, string> = {
  sm: 'max-w-[min(95vw,26.25rem)]',
  md: 'max-w-[min(95vw,40rem)]',
  lg: 'max-w-[min(95vw,56.25rem)]',
  xl: 'max-w-[min(95vw,68.75rem)]',
}

/** Width class for a preset. Exported for tests. */
export function appDialogSizeClass(size: AppDialogSize): string {
  return SIZE_CLASS[size]
}

/**
 * Whether a close request must be intercepted with a "Discard changes?" prompt.
 * Opening (`next === true`) and clean forms (`isDirty` falsy) close straight away;
 * only a dirty form being dismissed is guarded. Exported for tests.
 */
export function shouldConfirmDiscard(next: boolean, isDirty?: boolean): boolean {
  return !next && Boolean(isDirty)
}
