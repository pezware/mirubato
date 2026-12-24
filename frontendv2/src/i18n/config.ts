import i18n, { type BackendModule, type ResourceKey } from 'i18next'
import { initReactI18next } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'

export const defaultNS = 'common'

// English ships with the app because it is the fallback for every language.
const englishFiles = import.meta.glob<ResourceKey>('../locales/en/*.json', {
  eager: true,
  import: 'default',
})
const en = Object.fromEntries(
  Object.entries(englishFiles).map(([path, content]) => [
    path.split('/').pop()!.replace('.json', ''),
    content,
  ])
)

// Every other language is downloaded on demand, as one file per language (see
// manualChunks in vite.config.ts).
const otherLanguages = import.meta.glob<ResourceKey>(
  ['../locales/*/*.json', '!../locales/en/*.json'],
  { import: 'default' }
)

const lazyLanguages: BackendModule = {
  type: 'backend',
  init: () => {},
  read: (language, namespace, callback) => {
    const load = otherLanguages[`../locales/${language}/${namespace}.json`]
    if (!load) {
      // Regional codes such as fr-CA have no files of their own. i18next also
      // asks for the base language, then falls back to English.
      callback(null, {})
      return
    }
    load().then(
      content => callback(null, content),
      error => callback(error, null)
    )
  },
}

// Resolves once the user's language is loaded, or has failed to load and
// English stands in. Render after this to avoid a flash of the wrong language.
export const i18nReady = i18n
  .use(lazyLanguages)
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: { en },
    partialBundledLanguages: true,
    ns: Object.keys(en),
    defaultNS,
    fallbackLng: 'en',
    debug: import.meta.env.DEV,

    interpolation: {
      escapeValue: false, // React already escapes values
    },

    detection: {
      order: ['localStorage', 'navigator', 'htmlTag'],
      caches: ['localStorage'],
    },
  })

export default i18n
