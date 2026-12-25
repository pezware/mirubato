import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Download, Upload } from 'lucide-react'
import { Button, Modal, ModalBody, ModalFooter } from '../ui'
import {
  collectData,
  importData,
  ImportFileError,
  parseExport,
  type DataExport,
  type ExportFile,
  type ImportProblem,
} from '../../utils/dataTransfer'
import { showToast } from '../../utils/toastManager'

const download = (data: DataExport) => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  )
  const link = document.createElement('a')
  link.href = url
  link.download = `mirubato-data-export-${data.exportDate.split('T')[0]}.json`
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/** The buttons to save all data in a file, and to add it from one. */
export function DataTransfer() {
  const { t } = useTranslation(['privacy', 'common'])
  const [open, setOpen] = useState<'export' | 'import' | null>(null)
  const [isBusy, setIsBusy] = useState(false)
  const [fileName, setFileName] = useState<string | null>(null)
  const [data, setData] = useState<ExportFile | null>(null)
  const [problem, setProblem] = useState<ImportProblem | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const close = () => {
    setOpen(null)
    setFileName(null)
    setData(null)
    setProblem(null)
  }

  // Closing does not stop what is running
  const dismiss = () => {
    if (!isBusy) close()
  }

  const run = async (action: () => Promise<void>, failure: string) => {
    setIsBusy(true)
    try {
      await action()
      close()
    } catch (error) {
      console.error(failure, error)
      showToast(failure, 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const handleExport = () =>
    run(async () => {
      const exported = await collectData()
      download(exported)
      if (exported.dataSource === 'synced') {
        showToast(t('privacy:export.done'), 'success')
      } else {
        showToast(t('privacy:export.doneLocal'), 'info')
      }
    }, t('privacy:export.failed'))

  const handleImport = () =>
    run(async () => {
      if (!data) return
      const isSent = await importData(data)
      if (isSent === false) {
        showToast(t('privacy:import.notSent'), 'warning')
      } else {
        showToast(t('privacy:import.done'), 'success')
      }
    }, t('privacy:import.failed'))

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // So that the same file can be chosen again
    event.target.value = ''
    if (!file) return
    setFileName(file.name)
    setData(null)
    setProblem(null)
    try {
      setData(parseExport(await file.text()))
    } catch (error) {
      setProblem(
        error instanceof ImportFileError ? error.problem : 'unreadable'
      )
    }
  }

  const contents = data && [
    [
      t('privacy:import.exportDate'),
      new Date(data.exportDate).toLocaleDateString(),
    ],
    [t('privacy:import.entries'), data.logbook.length],
    [t('privacy:import.pieces'), data.repertoire.length],
    [
      t('privacy:import.goals'),
      data.goals.length + data.repertoireGoals.length,
    ],
    [t('privacy:import.plans'), data.practicePlans.length],
    ...(data.profile.email
      ? [[t('privacy:import.fromAccount'), data.profile.email]]
      : []),
  ]

  return (
    <>
      <div className="flex flex-col sm:flex-row gap-3">
        <Button
          variant="secondary"
          onClick={() => setOpen('export')}
          className="flex-1"
        >
          <Download className="h-4 w-4 mr-2" />
          {t('privacy:export.open')}
        </Button>
        <Button
          variant="secondary"
          onClick={() => setOpen('import')}
          className="flex-1"
        >
          <Upload className="h-4 w-4 mr-2" />
          {t('privacy:import.open')}
        </Button>
      </div>

      <Modal
        isOpen={open === 'export'}
        onClose={dismiss}
        title={t('privacy:export.title')}
        size="md"
      >
        <ModalBody>
          <p className="text-sm text-morandi-stone-600">
            {t('privacy:export.description')}
          </p>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="secondary"
            size="sm"
            onClick={close}
            disabled={isBusy}
          >
            {t('common:cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleExport}
            disabled={isBusy}
          >
            {isBusy ? t('common:loading') : t('privacy:export.action')}
          </Button>
        </ModalFooter>
      </Modal>

      <Modal
        isOpen={open === 'import'}
        onClose={dismiss}
        title={t('privacy:import.title')}
        size="md"
      >
        <ModalBody>
          <div className="space-y-4">
            <p className="text-sm text-morandi-stone-600">
              {t('privacy:import.description')}
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleFile}
              aria-label={t('privacy:import.selectFile')}
              className="hidden"
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={isBusy}
              className="w-full"
            >
              <Upload className="h-4 w-4 mr-2" />
              {fileName ?? t('privacy:import.selectFile')}
            </Button>

            {problem && (
              <p
                role="alert"
                className="p-3 bg-red-50 rounded-lg border border-red-200 text-sm text-red-700"
              >
                <AlertTriangle className="h-4 w-4 inline mr-1" />
                {t(`privacy:import.problems.${problem}`)}
              </p>
            )}

            {contents && (
              <dl className="p-4 grid grid-cols-2 gap-2 bg-morandi-stone-50 rounded-lg border border-morandi-stone-200 text-sm text-morandi-stone-600">
                {contents.map(([label, value]) => (
                  <div key={label}>
                    <dt className="font-medium">{label}</dt>
                    <dd className="break-words">{value}</dd>
                  </div>
                ))}
              </dl>
            )}

            {data !== null && data.skipped > 0 && (
              <p role="alert" className="text-sm text-red-700">
                <AlertTriangle className="h-4 w-4 inline mr-1" />
                {t('privacy:import.skipped', { number: data.skipped })}
              </p>
            )}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="secondary"
            size="sm"
            onClick={close}
            disabled={isBusy}
          >
            {t('common:cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleImport}
            disabled={isBusy || !data}
          >
            {isBusy ? t('common:loading') : t('privacy:import.action')}
          </Button>
        </ModalFooter>
      </Modal>
    </>
  )
}
