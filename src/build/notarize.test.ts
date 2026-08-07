import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The hook itself must stay plain CommonJS because electron-builder `require()`s
// it at package time, outside any bundler. Loading it here keeps a single source
// of truth rather than duplicating the decision logic in a testable TS copy.
const requireFromHere = createRequire(import.meta.url);

type Decision = {
  notarize: boolean;
  reason: string;
  missing?: string[];
  appPath?: string;
};

type NotarizeHook = {
  REQUIRED_ENV: string[];
  resolveNotarizeDecision: (
    context: unknown,
    env: Record<string, string | undefined>
  ) => Decision;
};

const { resolveNotarizeDecision, REQUIRED_ENV } = requireFromHere(
  '../../build/notarize.cjs'
) as NotarizeHook;

const darwinContext = {
  electronPlatformName: 'darwin',
  appOutDir: '/tmp/out/mac-arm64',
  packager: { appInfo: { productFilename: 'Agent Control Panel' } }
};

const fullCredentials = {
  APPLE_ID: 'someone@example.test',
  APPLE_APP_SPECIFIC_PASSWORD: 'aaaa-bbbb-cccc-dddd',
  APPLE_TEAM_ID: 'ABCDE12345'
};

describe('notarize afterSign hook decision logic', () => {
  it('requires exactly the three documented environment variables', () => {
    expect(REQUIRED_ENV).toEqual([
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID'
    ]);
  });

  it('would notarize when all three credentials are present', () => {
    const decision = resolveNotarizeDecision(darwinContext, { ...fullCredentials });

    expect(decision.notarize).toBe(true);
    expect(decision.missing).toEqual([]);
    expect(decision.appPath).toBe('/tmp/out/mac-arm64/Agent Control Panel.app');
  });

  it('skips when the environment is empty and names every missing variable', () => {
    const decision = resolveNotarizeDecision(darwinContext, {});

    expect(decision.notarize).toBe(false);
    expect(decision.missing).toEqual(REQUIRED_ENV);
    expect(decision.reason).toContain('missing environment variables');
  });

  it.each(REQUIRED_ENV)('skips when only %s is missing', (name) => {
    const env: Record<string, string | undefined> = { ...fullCredentials };
    delete env[name];

    const decision = resolveNotarizeDecision(darwinContext, env);

    expect(decision.notarize).toBe(false);
    expect(decision.missing).toEqual([name]);
  });

  it('treats a blank or whitespace-only credential as missing', () => {
    const decision = resolveNotarizeDecision(darwinContext, {
      ...fullCredentials,
      APPLE_TEAM_ID: '   '
    });

    expect(decision.notarize).toBe(false);
    expect(decision.missing).toEqual(['APPLE_TEAM_ID']);
  });

  it('never echoes a credential value in the decision it returns', () => {
    const decision = resolveNotarizeDecision(darwinContext, { ...fullCredentials });
    const serialized = JSON.stringify(decision);

    for (const value of Object.values(fullCredentials)) {
      expect(serialized).not.toContain(value);
    }
  });

  it('skips on non-macOS platforms even with full credentials', () => {
    const decision = resolveNotarizeDecision(
      { ...darwinContext, electronPlatformName: 'win32' },
      { ...fullCredentials }
    );

    expect(decision.notarize).toBe(false);
    expect(decision.reason).toContain('not a macOS build');
  });

  it('honours SKIP_NOTARIZE and an explicitly unsigned build', () => {
    expect(
      resolveNotarizeDecision(darwinContext, { ...fullCredentials, SKIP_NOTARIZE: 'true' })
        .notarize
    ).toBe(false);

    expect(
      resolveNotarizeDecision(darwinContext, {
        ...fullCredentials,
        CSC_IDENTITY_AUTO_DISCOVERY: 'false'
      }).notarize
    ).toBe(false);
  });

  it('skips when the packager reports no app bundle path', () => {
    const decision = resolveNotarizeDecision(
      { electronPlatformName: 'darwin' },
      { ...fullCredentials }
    );

    expect(decision.notarize).toBe(false);
    expect(decision.reason).toContain('app bundle path');
  });
});
