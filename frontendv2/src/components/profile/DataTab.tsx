import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Database, RefreshCw, HardDrive } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '../ui'
import { useAuthStore } from '../../stores/authStore'
import { useLogbookStore } from '../../stores/logbookStore'
import { useRepertoireStore } from '../../stores/repertoireStore'
import { usePlanningStore } from '../../stores/planningStore'
import { DataTransfer } from '../privacy/DataTransfer'

export function DataTab() {
  const { t } = useTranslation('profile')
  const isAuthenticated = useAuthStore(state => state.isAuthenticated)
  const { entries, goals, loadEntries } = useLogbookStore()
  const { repertoire, loadRepertoire } = useRepertoireStore()
  const { plans, loadPlanningData } = usePlanningStore()

  // The page can be the first one that is opened
  useEffect(() => {
    void loadEntries()
    void loadRepertoire()
    void loadPlanningData()
  }, [loadEntries, loadRepertoire, loadPlanningData])

  const dataStats = {
    logbookCount: entries.length,
    goalsCount: goals.length,
    repertoireCount: repertoire.size,
    plansCount: plans.length,
  }

  return (
    <div className="space-y-6">
      {/* Data Overview Card */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 font-lexend text-morandi-stone-700">
            <Database className="h-5 w-5" />
            {t('profile:sections.dataOverview', 'Your Data')}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 bg-morandi-stone-50 rounded-lg text-center">
              <div className="font-lexend text-xl font-medium text-morandi-stone-700">
                {dataStats.logbookCount}
              </div>
              <div className="text-xs text-morandi-stone-500">
                {t('profile:data.entries', 'Entries')}
              </div>
            </div>
            <div className="p-3 bg-morandi-stone-50 rounded-lg text-center">
              <div className="font-lexend text-xl font-medium text-morandi-stone-700">
                {dataStats.repertoireCount}
              </div>
              <div className="text-xs text-morandi-stone-500">
                {t('profile:data.pieces', 'Pieces')}
              </div>
            </div>
            <div className="p-3 bg-morandi-stone-50 rounded-lg text-center">
              <div className="font-lexend text-xl font-medium text-morandi-stone-700">
                {dataStats.goalsCount}
              </div>
              <div className="text-xs text-morandi-stone-500">
                {t('profile:data.goals', 'Goals')}
              </div>
            </div>
            <div className="p-3 bg-morandi-stone-50 rounded-lg text-center">
              <div className="font-lexend text-xl font-medium text-morandi-stone-700">
                {dataStats.plansCount}
              </div>
              <div className="text-xs text-morandi-stone-500">
                {t('profile:data.plans', 'Plans')}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 text-sm text-morandi-stone-600">
            <HardDrive className="h-4 w-4" />
            {isAuthenticated
              ? t(
                  'profile:data.storageCloud',
                  'Data is synced to cloud storage'
                )
              : t(
                  'profile:data.storageLocal',
                  'Data is stored locally in your browser'
                )}
          </div>
        </CardContent>
      </Card>

      {/* Export/Import Card */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 font-lexend text-morandi-stone-700">
            <RefreshCw className="h-5 w-5" />
            {t('profile:sections.dataMigration', 'Data Migration')}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-morandi-stone-600">
            {t(
              'profile:dataMigrationDescription',
              'Export your data to backup or transfer to another device, or import data from a previous export.'
            )}
          </p>

          <DataTransfer />
        </CardContent>
      </Card>
    </div>
  )
}
