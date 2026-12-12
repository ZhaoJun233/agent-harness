interface ImportMetaEnv {
  readonly VITE_LOCKBAY_API_URL?: string;
  readonly VITE_HARNESS_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
