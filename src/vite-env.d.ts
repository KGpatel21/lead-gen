/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Backend address baked into a Vercel build, e.g. http://localhost:3000 */
  readonly VITE_API_BASE_URL?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
