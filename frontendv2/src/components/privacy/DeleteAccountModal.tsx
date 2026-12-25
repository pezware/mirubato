import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Trash2 } from 'lucide-react'
import { Button, Input, Modal, ModalBody, ModalFooter } from '../ui'
import { useAuthStore } from '../../stores/authStore'

const CONFIRMATION = 'DELETE'

interface DeleteAccountModalProps {
  isOpen: boolean
  onClose: () => void
}

export function DeleteAccountModal({
  isOpen,
  onClose,
}: DeleteAccountModalProps) {
  const { t } = useTranslation(['privacy', 'common'])
  const deleteAccount = useAuthStore(state => state.deleteAccount)
  const [confirmation, setConfirmation] = useState('')
  const [isDeleting, setIsDeleting] = useState(false)
  const [hasFailed, setHasFailed] = useState(false)

  const close = () => {
    if (isDeleting) return
    setConfirmation('')
    setHasFailed(false)
    onClose()
  }

  const handleDelete = async () => {
    setIsDeleting(true)
    setHasFailed(false)
    try {
      await deleteAccount()
      // Start over with nothing of the account left in memory
      window.location.replace('/')
    } catch (error) {
      console.error('Account deletion failed:', error)
      setHasFailed(true)
      setIsDeleting(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={t('privacy:deleteAccount.title')}
      size="md"
    >
      <ModalBody>
        <div className="space-y-4">
          <div className="flex items-start gap-3 p-4 bg-red-50 rounded-lg border border-red-200">
            <AlertTriangle className="h-5 w-5 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h4 className="font-medium text-red-800 text-sm">
                {t('privacy:deleteAccount.warning')}
              </h4>
              <p className="text-xs text-red-700">
                {t('privacy:deleteAccount.description')}
              </p>
              <p className="text-xs text-red-700">
                {t('privacy:deleteAccount.scorebook')}
              </p>
            </div>
          </div>

          <Input
            label={t('privacy:deleteAccount.confirmLabel', {
              word: CONFIRMATION,
            })}
            value={confirmation}
            onChange={e => setConfirmation(e.target.value)}
            disabled={isDeleting}
            className="w-full"
          />

          {hasFailed && (
            <p role="alert" className="text-sm text-red-700">
              {t('privacy:deleteAccount.failed')}
            </p>
          )}
        </div>
      </ModalBody>
      <ModalFooter>
        <Button
          variant="secondary"
          size="sm"
          onClick={close}
          disabled={isDeleting}
        >
          {t('common:cancel')}
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={handleDelete}
          loading={isDeleting}
          disabled={isDeleting || confirmation !== CONFIRMATION}
        >
          <Trash2 className="h-4 w-4 mr-2" />
          {t('privacy:deleteAccount.action')}
        </Button>
      </ModalFooter>
    </Modal>
  )
}
