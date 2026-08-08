import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// Same reason as notarize.test.ts: the hook stays CommonJS because electron-builder
// `require()`s it outside any bundler, so it is loaded rather than reimplemented.
const requireFromHere = createRequire(import.meta.url);

type Decision = {
  sign: boolean;
  reason: string;
  appPath?: string;
};

type AdhocSignHook = {
  resolveAdhocDecision: (context: unknown, hostPlatform: string) => Decision;
};

const { resolveAdhocDecision } = requireFromHere('../../build/adhoc-sign.cjs') as AdhocSignHook;

const darwinContext = {
  electronPlatformName: 'darwin',
  appOutDir: '/tmp/out/mac-arm64',
  packager: { appInfo: { productFilename: 'Agent Control Panel' } }
};

/**
 * Regression cover for the v0.2.0 defect: the DMG installed an app whose only signature
 * was Electron's linker-signed one, so `codesign --verify` reported "code has no
 * resources but signature indicates they must be present" and macOS called it damaged.
 */
describe('ad-hoc signing afterPack hook decision logic', () => {
  it('signs a macOS build produced on macOS', () => {
    const decision = resolveAdhocDecision(darwinContext, 'darwin');

    expect(decision.sign).toBe(true);
    expect(decision.appPath).toBe('/tmp/out/mac-arm64/Agent Control Panel.app');
  });

  it('signs regardless of the signing environment, because a Developer ID build re-signs over it', () => {
    // The hook takes no credentials at all. Gating it on CSC_IDENTITY_AUTO_DISCOVERY
    // would leave the local case — a maintainer with no certificate and no env vars —
    // producing the same damaged bundle.
    expect(resolveAdhocDecision(darwinContext, 'darwin').sign).toBe(true);
  });

  it.each(['win32', 'linux'])(
    'skips a macOS build attempted on %s, where codesign does not exist',
    (host) => {
      const decision = resolveAdhocDecision(darwinContext, host);

      expect(decision.sign).toBe(false);
      expect(decision.reason).toContain('codesign');
    }
  );

  it.each(['win32', 'linux'])('skips a %s build', (platform) => {
    const decision = resolveAdhocDecision(
      { ...darwinContext, electronPlatformName: platform },
      'darwin'
    );

    expect(decision.sign).toBe(false);
    expect(decision.reason).toBe('not a macOS build');
  });

  it('skips rather than guessing when the packager reports no bundle path', () => {
    expect(resolveAdhocDecision({ ...darwinContext, appOutDir: undefined }, 'darwin').sign).toBe(
      false
    );
    expect(resolveAdhocDecision({ ...darwinContext, packager: {} }, 'darwin').sign).toBe(false);
  });

  it('skips a missing context instead of throwing mid-build', () => {
    expect(resolveAdhocDecision(undefined, 'darwin').sign).toBe(false);
  });
});
