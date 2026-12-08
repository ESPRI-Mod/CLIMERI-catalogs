/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_THREDDS_CATALOG_URL?: string;
  readonly VITE_THREDDS_PROXY_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

