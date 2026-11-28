declare const __VERSION__: string | undefined

/** Injected by tsup at build time; `dev` (tsx) has no define, so fall back. */
export const VERSION: string = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev'
