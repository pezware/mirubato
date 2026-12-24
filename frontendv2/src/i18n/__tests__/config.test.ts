import { describe, it, expect, beforeEach, vi } from 'vitest'
import enCommon from '../../locales/en/common.json'
import esCommon from '../../locales/es/common.json'
import frCommon from '../../locales/fr/common.json'
import frProfile from '../../locales/fr/profile.json'

const LANGUAGES = ['en', 'es', 'fr', 'de', 'zh-TW', 'zh-CN']

// Each test starts the app's i18n from scratch, as a page load would.
async function startWith(language: string) {
  localStorage.setItem('i18nextLng', language)
  vi.resetModules()
  const { default: i18n, i18nReady } = await import('../config')
  await i18nReady
  return i18n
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
    vi.doMock('../../locales/es/common.json', () => ({
      get default() {
        throw new Error('offline')
      },
    }))
    const i18n = await startWith('es')

    expect(i18n.t('common:save')).toBe(enCommon.save)
    expect(i18n.t('common:save')).not.toBe(esCommon.save)
  })
})
