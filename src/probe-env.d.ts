/**
 * Minimal Vite `import.meta.env` typing (the project tsconfig does not include
 * vite/client types). Used only by the #407 E2E probe gate.
 */
interface ImportMeta {
  readonly env: {
    readonly DEV: boolean;
    readonly PROD: boolean;
    readonly MODE: string;
    readonly VITE_ENABLE_PROBES?: string;
    readonly [key: string]: string | boolean | undefined;
  };
}
