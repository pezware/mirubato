import { describe, it, expect, beforeEach, vi } from 'vitest'
import enCommon from '../../locales/en/common.json'
import esCommon from '../../locales/es/common.json'
import frCommon from '../../locales/fr/common.json'
import frProfile from '../../locales/fr/profile.json'

const LANGUAGES = ['en', 'es', 'fr', 'de', 'zh-TW', 'zh-CN']

// Runs the app's i18n setup again, which starts with an empty set of languages.
async function startWith(language: string) {
  return (await loadConfig(language)).default
}

async function loadConfig(language: string) {
  localStorage.setItem('i18nextLng', language)
  vi.resetModules()
  const config = await import('../config')
  await config.i18nReady
  return config
}

// Counts downloads of the Spanish file, and fails the first `failures` of them.
function mockSpanish(failures: number) {
  let attempts = 0
  vi.doMock('../../locales/es/common.json', () => ({
    get default() {
      attempts += 1
      if (attempts <= failures) throw new Error('offline')
      return esCommon
    },
  }))
}

const loadedLanguages = (i18n: Awaited<ReturnType<typeof startWith>>) =>
  LANGUAGES.filter(language => i18n.hasResourceBundle(language, 'common'))

describe('i18n config', () => {
  beforeEach(() => {
    vi.doUnmock('../../locales/es/common.json')
  })

  it('loads only English for an English user', async () => {
    const i18n = await startWith('en')

    expect(loadedLanguages(i18n)).toEqual(['en'])
    expect(i18n.t('common:save')).toBe(enCommon.save)
  })

  it('is ready in the saved language, plus English as the fallback', async () => {
    const i18n = await startWith('fr')

    expect(loadedLanguages(i18n)).toEqual(['en', 'fr'])
    expect(i18n.t('common:save')).toBe(frCommon.save)
  })

  it.each(LANGUAGES)('has every English namespace in %s', async language => {
    const i18n = await startWith(language)

    const namespaces = Object.keys(i18n.store.data.en)
    expect(namespaces).toHaveLength(14)
    for (const namespace of namespaces) {
      expect(
        Object.keys(i18n.getResourceBundle(language, namespace) ?? {}),
        namespace
      ).not.toHaveLength(0)
    }
  })

  it('translates the profile page', async () => {
    const i18n = await startWith('fr')

    expect(i18n.t('profile:sections.profile')).toBe(frProfile.sections.profile)
  })

  it('loads a language before switching to it', async () => {
    const i18n = await startWith('en')
    const seen: string[] = []
    i18n.on('languageChanged', () => seen.push(i18n.t('common:save')))

    const switching = i18n.changeLanguage('fr')
    expect(i18n.t('common:save')).toBe(enCommon.save)
    await switching

    expect(seen).toEqual([frCommon.save])
    expect(localStorage.getItem('i18nextLng')).toBe('fr')
  })

  it('uses the base language of a regional code', async () => {
    const i18n = await startWith('fr-CA')

    expect(i18n.language).toBe('fr-CA')
    expect(i18n.t('common:save')).toBe(frCommon.save)
  })

  it('keeps the regional code for date formats', async () => {
    const i18n = await startWith('en-GB')

    expect(i18n.language).toBe('en-GB')
    expect(i18n.t('common:save')).toBe(enCommon.save)
  })

  it('shows English for a language it does not have', async () => {
    const i18n = await startWith('ja')

    expect(i18n.t('common:save')).toBe(enCommon.save)
  })

  it('falls back to English for a missing key', async () => {
    const i18n = await startWith('fr')
    i18n.addResource('en', 'common', 'onlyInEnglish', 'English text')

    expect(i18n.t('common:onlyInEnglish')).toBe('English text')
  })

  it('starts in English when the language cannot be downloaded', async () => {
    mockSpanish(Infinity)
    const i18n = await startWith('es')

    expect(i18n.t('common:save')).toBe(enCommon.save)
    expect(i18n.t('common:save')).not.toBe(esCommon.save)
  })

  it('keeps the current language when a switch fails, then retries', async () => {
    mockSpanish(1)
    const { default: i18n, switchLanguage } = await loadConfig('en')

    expect(await switchLanguage('es')).toBe(false)
    expect(i18n.language).toBe('en')
    expect(localStorage.getItem('i18nextLng')).toBe('en')

    expect(await switchLanguage('es')).toBe(true)
    expect(i18n.t('common:save')).toBe(esCommon.save)
  })

  it('ends on the language picked last', async () => {
    const { default: i18n, switchLanguage } = await loadConfig('en')

    await Promise.all([switchLanguage('fr'), switchLanguage('en')])

    expect(i18n.language).toBe('en')
  })
})
