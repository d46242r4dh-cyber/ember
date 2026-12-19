interface ImportMetaEnv {
  /** Build date and commit, set in vite.config.ts. */
  readonly VITE_APP_VERSION?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
