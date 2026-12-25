import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2, Edit, Eye, Mail, RefreshCw } from 'lucide-react'
import { Button, Card, Modal } from '../ui'
import { useAuthStore } from '../../stores/authStore'
import { useLogbookStore } from '../../stores/logbookStore'
import { useRepertoireStore } from '../../stores/repertoireStore'
import { usePlanningStore } from '../../stores/planningStore'
import { DataTransfer } from './DataTransfer'
import { DeleteAccountModal } from './DeleteAccountModal'
import { isPracticeEntry } from '@/utils/practiceEntries'

export function DataSubjectRights() {
  const { t } = useTranslation(['privacy', 'profile'])
  const { user } = useAuthStore()
  const { entries, goals: logbookGoals } = useLogbookStore()
  const { repertoire, goals: repertoireGoals } = useRepertoireStore()
  const { plans, occurrences, templates } = usePlanningStore()

  const [showAccessModal, setShowAccessModal] = useState(false)
  const [showDeleteModal, setShowDeleteModal] = useState(false)

  const handleDataAccess = () => {
    setShowAccessModal(true)
  }

  const handleContactPrivacyOfficer = () => {
    const subject = encodeURIComponent('GDPR Data Subject Request')
    const body = encodeURIComponent(`Hello,

I am writing to exercise my GDPR rights regarding my personal data.

User ID: ${user?.id || 'Not logged in'}
Email: ${user?.email || 'Not provided'}
Request Type: [Please specify: Access, Rectification, Erasure, Restriction, Portability, Objection, or Withdraw Consent]

Details of my request:
[Please describe your specific request]

Thank you,
${user?.displayName || '[Your Name]'}`)

    window.open(`mailto:privacy@mirubato.com?subject=${subject}&body=${body}`)
  }

  // Calculate data counts for display
  const dataStats = {
    logbookCount: entries.length,
    goalsCount: logbookGoals.length,
    repertoireCount: repertoire.size,
    repertoireGoalsCount: repertoireGoals.size,
    plansCount: plans.length,
    occurrencesCount: occurrences.length,
    templatesCount: templates.length,
    totalPracticeMinutes: entries
      .filter(isPracticeEntry)
      .reduce((sum, entry) => sum + (entry.duration || 0), 0),
  }

  // Non-logged-in users can still access export/import for local data

  return (
    <div className="space-y-6">
      <Card className="p-6">
        <h3 className="font-lexend text-lg font-medium text-morandi-stone-700 mb-4 flex items-center gap-2">
          <Eye className="h-5 w-5" />
          {t('privacy:rights.title', 'Your Data Rights')}
        </h3>

        <p className="text-sm text-morandi-stone-600 mb-6">
          {t(
            'privacy:rights.description',
            'Under GDPR, you have rights regarding your personal data:'
          )}
        </p>

        {/* Data Migration Section - Always visible */}
        <div className="mb-6 p-4 bg-morandi-stone-50 rounded-lg border border-morandi-stone-200">
          <h4 className="font-medium text-morandi-stone-700 mb-2 flex items-center gap-2">
            <RefreshCw className="h-4 w-4" />
            {t('profile:sections.dataMigration')}
          </h4>
          <p className="text-xs text-morandi-stone-600 mb-4">
            {t('profile:dataMigrationDescription')}
          </p>
          <DataTransfer />
        </div>

        {/* GDPR Rights Grid - Only for logged-in users */}
        {user && (
          <div className="grid gap-4 md:grid-cols-2">
            {/* Access Rights */}
            <div className="space-y-3">
              <h4 className="font-medium text-morandi-stone-700 text-sm">
                {t('privacy:rights.access', 'Request a copy of your data')}
              </h4>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleDataAccess}
                className="w-full"
              >
                <Eye className="h-4 w-4 mr-2" />
                View My Data
              </Button>
            </div>

            {/* Rectification */}
            <div className="space-y-3">
              <h4 className="font-medium text-morandi-stone-700 text-sm">
                {t('privacy:rights.rectify', 'Correct inaccurate data')}
              </h4>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleContactPrivacyOfficer}
                className="w-full"
              >
                <Edit className="h-4 w-4 mr-2" />
                Request Correction
              </Button>
            </div>

            {/* Erasure (Right to be Forgotten) */}
            <div className="space-y-3">
              <h4 className="font-medium text-morandi-stone-700 text-sm">
                {t('privacy:rights.erase', 'Delete your data')}
              </h4>
              <Button
                variant="danger"
                size="sm"
                onClick={() => setShowDeleteModal(true)}
                className="w-full"
              >
                <Trash2 className="h-4 w-4 mr-2" />
                Delete Account
              </Button>
            </div>
          </div>
        )}

        {user && (
          <div className="mt-6 p-4 bg-morandi-sage-50 rounded-lg border border-morandi-sage-200">
            <h4 className="font-medium text-morandi-stone-700 mb-2">
              {t('privacy:contact.title', 'Privacy Questions?')}
            </h4>
            <p className="text-xs text-morandi-stone-600 mb-3">
              For other GDPR rights (restriction, objection, withdrawal of
              consent), contact our Privacy Officer:
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleContactPrivacyOfficer}
              className="text-xs"
            >
              <Mail className="h-4 w-4 mr-2" />
              Contact Privacy Officer
            </Button>
          </div>
        )}
      </Card>

      {/* Data Access Modal */}
      <Modal
        isOpen={showAccessModal}
        onClose={() => setShowAccessModal(false)}
        title="Your Data Overview"
        size="lg"
      >
        <div className="space-y-4">
          <div className="grid gap-4 text-sm">
            {user && (
              <div>
                <h4 className="font-medium text-morandi-stone-700">
                  Profile Information
                </h4>
                <ul className="mt-2 space-y-1 text-morandi-stone-600">
                  <li>Email: {user.email}</li>
                  <li>Display Name: {user.displayName || 'Not provided'}</li>
                  <li>
                    Account created:{' '}
                    {user.createdAt
                      ? new Date(user.createdAt).toLocaleDateString()
                      : 'Unknown'}
                  </li>
                </ul>
              </div>
            )}

            <div>
              <h4 className="font-medium text-morandi-stone-700">
                Practice Data
              </h4>
              <ul className="mt-2 space-y-1 text-morandi-stone-600">
                <li>Logbook entries: {dataStats.logbookCount}</li>
                <li>Goals: {dataStats.goalsCount}</li>
                <li>Repertoire pieces: {dataStats.repertoireCount}</li>
                <li>Repertoire goals: {dataStats.repertoireGoalsCount}</li>
                <li>
                  Total practice time:{' '}
                  {Math.round((dataStats.totalPracticeMinutes / 60) * 10) / 10}{' '}
                  hours ({dataStats.totalPracticeMinutes} minutes)
                </li>
              </ul>
            </div>

            <div>
              <h4 className="font-medium text-morandi-stone-700">
                Planning Data
              </h4>
              <ul className="mt-2 space-y-1 text-morandi-stone-600">
                <li>Practice plans: {dataStats.plansCount}</li>
                <li>Plan occurrences: {dataStats.occurrencesCount}</li>
                <li>Plan templates: {dataStats.templatesCount}</li>
              </ul>
            </div>

            <div>
              <h4 className="font-medium text-morandi-stone-700">
                Preferences
              </h4>
              <ul className="mt-2 space-y-1 text-morandi-stone-600">
                <li>
                  Language: {localStorage.getItem('i18nextLng') || 'English'}
                </li>
                <li>
                  Privacy consent:{' '}
                  {localStorage.getItem('mirubato:privacy-consent')
                    ? 'Given'
                    : 'Not given'}
                </li>
              </ul>
            </div>
          </div>

          <div className="pt-4 border-t">
            <p className="text-xs text-morandi-stone-500">
              For a complete machine-readable export of your data, use the
              "Export data" button in the Data Migration section.
            </p>
          </div>
        </div>
      </Modal>

      <DeleteAccountModal
        isOpen={showDeleteModal}
        onClose={() => setShowDeleteModal(false)}
      />
    </div>
  )
}
