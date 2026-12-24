import { createProtectedButton } from '@mirubato/ui'

/**
 * Pre-configured protected button for "Log Practice" actions
 */
export const LogPracticeButton = createProtectedButton({
  variant: 'primary',
  debounceMs: 300,
  loadingText: 'Opening form...',
  showLoadingState: true,
})
