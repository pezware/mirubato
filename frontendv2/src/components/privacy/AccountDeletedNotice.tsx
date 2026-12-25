import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { ACCOUNT_DELETED_KEY } from '../../stores/authStore'
import { showToast } from '../../utils/toastManager'

/** Confirms a deletion on the page that loads after it. */
export function AccountDeletedNotice() {
  const { t } = useTranslation('privacy')

  useEffect(() => {
    if (!sessionStorage.getItem(ACCOUNT_DELETED_KEY)) return
    sessionStorage.removeItem(ACCOUNT_DELETED_KEY)
    showToast(t('deleteAccount.done'), 'success')
  }, [t])

  return null
}
