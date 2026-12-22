// Type declarations for isolate-test-home.mjs so packages whose tsconfig
// covers their test directory (apps/web) can import it under
// moduleResolution: bundler without TS7016.

export function isolateTestHome(prefix: string): string;
