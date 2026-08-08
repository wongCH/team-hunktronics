import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';

/**
 * Backlog coverage: US-1003 Windows installer, US-1004 Linux packages.
 *
 * A packaging config is only exercised on the day someone cuts a release, on a machine
 * nobody is watching. These read the committed configuration directly, so the decisions
 * that are easy to get wrong — and expensive to discover late — are pinned here instead:
 * that no credential ever ends up in the repository, that the Windows installer does not
 * demand administrator rights it has no use for, and that uninstalling actually removes
 * the encrypted vault rather than leaving it on the disk.
 */

const root = join(__dirname, '..', '..');

interface BuilderConfig {
  appId: string;
  productName: string;
  icon?: string;
  win?: {
    target: Array<{ target: string; arch: string[] }>;
    publisherName?: string;
    artifactName?: string;
    certificateFile?: unknown;
    certificateSubjectName?: unknown;
    certificatePassword?: unknown;
  };
  nsis?: Record<string, unknown>;
  linux?: {
    target: Array<{ target: string; arch: string[] }>;
    icon?: string;
    maintainer?: string;
    category?: string;
    synopsis?: string;
    desktop?: { entry?: Record<string, string> };
  };
  deb?: { depends?: string[]; recommends?: string[] };
}

interface WorkflowFile {
  jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
}

const config = load(readFileSync(join(root, 'electron-builder.yml'), 'utf-8')) as BuilderConfig;
const workflow = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf-8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
};

describe('Windows installer (US-1003)', () => {
  const win = config.win;

  it('builds an NSIS installer for both Windows architectures', () => {
    const nsis = win?.target.find((entry) => entry.target === 'nsis');

    expect(nsis).toBeDefined();
    // arm64 Windows is now common enough that shipping x64 only would leave those
    // machines on emulation.
    expect(nsis?.arch).toEqual(['x64', 'arm64']);
  });

  it('installs per user, so no elevation prompt is ever shown', () => {
    // An MSI or a per-machine NSIS would demand administrator rights this app has no use
    // for: it writes only to the installing user's own profile.
    expect(config.nsis?.perMachine).toBe(false);
  });

  it('lets the user choose where it goes rather than installing silently', () => {
    expect(config.nsis?.oneClick).toBe(false);
    expect(config.nsis?.allowToChangeInstallationDirectory).toBe(true);
  });

  it('removes the encrypted vault when the app is uninstalled', () => {
    // Leaving credentials behind after a user has removed the app is the surprise this
    // guards against.
    expect(config.nsis?.deleteAppDataOnUninstall).toBe(true);
  });

  it('names a real publisher, because SmartScreen shows this string', () => {
    expect(win?.publisherName).toBeTruthy();
    expect(win?.publisherName).not.toMatch(/todo|example|changeme/i);
  });

  it('carries the version and architecture in the installer file name', () => {
    expect(win?.artifactName).toContain('${version}');
    expect(win?.artifactName).toContain('${arch}');
  });

  it('holds no signing certificate, password or thumbprint', () => {
    // electron-builder reads CSC_LINK / CSC_KEY_PASSWORD from the environment. Anything
    // pinned here would either leak account detail or fail every build without it.
    expect(win?.certificateFile).toBeUndefined();
    expect(win?.certificateSubjectName).toBeUndefined();
    expect(win?.certificatePassword).toBeUndefined();
  });
});

describe('Linux packages (US-1004)', () => {
  const linux = config.linux;

  it('ships both an AppImage and a .deb', () => {
    const targets = (linux?.target ?? []).map((entry) => entry.target);

    // AppImage runs anywhere with no install step; .deb gets menu entries and dependency
    // handling right on the Debian and Ubuntu family.
    expect(targets).toContain('AppImage');
    expect(targets).toContain('deb');
  });

  it('builds each Linux target for both architectures', () => {
    for (const entry of linux?.target ?? []) {
      expect(entry.arch).toEqual(['x64', 'arm64']);
    }
  });

  it('describes itself for the software centre rather than shipping a bare binary', () => {
    expect(linux?.category).toBe('Development');
    expect(linux?.synopsis).toBeTruthy();
  });

  it('sets StartupWMClass, without which the dock shows a generic Electron icon', () => {
    expect(linux?.desktop?.entry?.StartupWMClass).toBe(config.productName);
  });

  it('recommends the Secret Service packages without depending on them', () => {
    // safeStorage needs a keyring to encrypt. Making it a hard dependency would refuse to
    // install on a minimal system where the app still starts and still fails closed.
    expect(config.deb?.recommends).toContain('libsecret-1-0');
    expect(config.deb?.depends ?? []).not.toContain('libsecret-1-0');
  });

  it('names a maintainer, without which the .deb build fails outright', () => {
    // Found by building locally: fpm refuses to produce a package without an RFC822
    // maintainer, and the failure would otherwise only appear on release day.
    expect(config.linux?.maintainer).toMatch(/^.+ <[^@\s]+@[^@\s]+>$/);
  });

  it('points the Linux icon at a directory of sized files, not one PNG', () => {
    // Also found by building locally: a single PNG here is installed to
    // `hicolor/0x0/apps/`, which no desktop environment reads, so the app silently ends up
    // with the generic Electron icon.
    expect(config.linux?.icon).toBe('build/icons');
    const sizes = readdirSync(join(root, 'build', 'icons')).sort();

    expect(sizes).toContain('16x16.png');
    expect(sizes).toContain('48x48.png');
    expect(sizes).toContain('512x512.png');
    for (const name of sizes) {
      const [width] = name.replace('.png', '').split('x').map(Number);
      const png = readFileSync(join(root, 'build', 'icons', name));

      // The file name is what electron-builder trusts for the install path, so a file
      // whose real dimensions disagree would be installed under the wrong size.
      expect(png.readUInt32BE(16)).toBe(width);
      expect(png.readUInt32BE(20)).toBe(width);
    }
  });
});

describe('shared packaging (US-1003, US-1004)', () => {
  it('derives every platform icon from one committed source', () => {
    expect(config.icon).toBe('build/icon.png');
    const png = readFileSync(join(root, config.icon as string));

    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    // electron-builder needs at least 256x256 to derive a .ico; the header carries it.
    expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(512);
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(512);
  });

  it('offers a package script per platform, none of which publishes', () => {
    for (const script of ['package', 'package:win', 'package:linux']) {
      expect(pkg.scripts[script]).toContain('--publish never');
    }
    expect(pkg.scripts['package:win']).toContain('--win');
    expect(pkg.scripts['package:linux']).toContain('--linux');
  });
});

describe('release pipeline (US-1003, US-1004, US-1102)', () => {
  it('builds Windows and Linux on their own runners', () => {
    // Cross-building NSIS needs Wine and .deb needs a Linux toolchain; an installer that
    // has never been produced on the target platform is not evidence of anything.
    expect(workflow).toContain('runs-on: windows-latest');
    expect(workflow).toContain('runs-on: ubuntu-latest');
    expect(workflow).toContain('npm run package:win');
    expect(workflow).toContain('npm run package:linux');
  });

  it('gates every packaging job behind a tag', () => {
    const gates = workflow.match(/if: startsWith\(github\.ref, 'refs\/tags\/v'\)/g) ?? [];

    // One per packaging job: macOS, Windows, Linux. A fork's pull request cannot reach any
    // of them, so none can be used to run modified build scripts on a maintainer runner.
    expect(gates).toHaveLength(3);
  });

  it('references no repository secret from any job a pull request can reach', () => {
    // This is the property that actually protects a fork: `verify` is the only job a
    // `pull_request` event runs, so a hostile pull request that rewrites a build script
    // must find nothing to exfiltrate. Signing credentials live in the tag-gated
    // packaging job, which a fork cannot trigger.
    const jobs = (load(workflow) as { jobs: Record<string, unknown> }).jobs;
    const reachableFromPullRequest = Object.entries(jobs).filter(
      ([, job]) => !JSON.stringify((job as { if?: string }).if ?? '').includes('refs/tags/v')
    );

    expect(reachableFromPullRequest.map(([name]) => name)).toEqual(['verify']);
    for (const [name, job] of reachableFromPullRequest) {
      expect(JSON.stringify(job), `${name} must not read a secret`).not.toMatch(/secrets\./);
    }
  });

  it('keeps signing optional, so a build without Apple credentials still succeeds', () => {
    // Comments are stripped: the workflow documents this behaviour, and a naive scan
    // would match its own explanation rather than the expressions that implement it.
    const code = workflow
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');

    // Both switches derive from whether a secret exists rather than being hardcoded, so
    // the same job produces a signed build with credentials and an unsigned one without.
    expect(code).toContain(
      "CSC_IDENTITY_AUTO_DISCOVERY: ${{ secrets.MACOS_CERTIFICATE_P12 != '' }}"
    );
    expect(code).toContain("SKIP_NOTARIZE: ${{ secrets.APPLE_ID == '' }}");
    // And the release notes are decided by what was verified on the bundle, never assumed.
    expect(code).toContain('codesign --verify --deep --strict');
    expect(code).toContain('stapler validate');
  });

  it('drops credential variables an absent secret left defined but empty', () => {
    // A missing secret does not leave its variable unset — it leaves it set to "".
    // electron-builder reads a defined CSC_LINK as a certificate path and aborts on the
    // empty one, which is what broke the first v0.3.0 tag: the ad-hoc signed bundle was
    // already built and verified, then packaging failed before any artifact was uploaded.
    const packageStep = ((load(workflow) as WorkflowFile).jobs.package.steps ?? []).find(
      (step) => step.name === 'Package'
    );

    expect(packageStep?.run).toContain('unset');
    for (const name of [
      'CSC_LINK',
      'CSC_KEY_PASSWORD',
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID'
    ]) {
      expect(packageStep?.run, `${name} must be dropped when empty`).toContain(name);
    }
  });
});
