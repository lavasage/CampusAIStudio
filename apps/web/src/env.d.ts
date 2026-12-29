/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CAS_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
