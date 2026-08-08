'use strict';

/**
 * electron-builder `afterPack` hook: give the macOS bundle an ad-hoc signature.
 *
 * Electron's own executable arrives *linker-signed* — an ad-hoc signature that covers the
 * Mach-O and nothing else (`Info.plist=not bound`). electron-builder then renames it and
 * rewrites the resources around it, so a build that never reaches a signing step ships a
 * bundle whose signature contradicts its contents:
 *
 *   code has no resources but signature indicates they must be present
 *
 * Gatekeeper reads that as tampering and tells the user the app is *damaged*, with no way
 * forward. That is strictly worse than no signature at all, which only produces the
 * ordinary "unidentified developer" prompt. v0.2.0 shipped in exactly this state.
 *
 * Re-signing the whole bundle ad hoc restores the agreement between signature and
 * contents. It grants no trust whatsoever — the app is still quarantined on download and
 * still needs the user to allow it — but the block becomes one they can clear.
 *
 * This runs BEFORE electron-builder's own signing step, so a build that does have a
 * Developer ID certificate overwrites this signature with the real one and loses nothing.
 * Hardened runtime and entitlements are deliberately left to that step: they exist to
 * satisfy notarization, and applying them here would only risk an ad-hoc build that
 * cannot allocate JIT memory.
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * Pure decision logic — no I/O.
 *
 * @param {{ electronPlatformName?: string, appOutDir?: string,
 *           packager?: { appInfo?: { productFilename?: string } } }} context
 * @param {string} hostPlatform value of `process.platform` on the build machine
 * @returns {{ sign: boolean, reason: string, appPath?: string }}
 */
function resolveAdhocDecision(context, hostPlatform) {
  if (!context || context.electronPlatformName !== 'darwin') {
    return { sign: false, reason: 'not a macOS build' };
  }

  if (hostPlatform !== 'darwin') {
    return { sign: false, reason: 'codesign is only available on macOS' };
  }

  const productFilename = context.packager?.appInfo?.productFilename;
  if (!context.appOutDir || !productFilename) {
    return { sign: false, reason: 'packager did not report an app bundle path' };
  }

  return {
    sign: true,
    reason: 'macOS bundle needs a signature that covers its resources',
    appPath: path.join(context.appOutDir, `${productFilename}.app`)
  };
}

/**
 * @param {Parameters<typeof resolveAdhocDecision>[0]} context
 * @returns {Promise<void>}
 */
async function adhocSignHook(context) {
  const decision = resolveAdhocDecision(context, process.platform);

  if (!decision.sign) {
    console.log(`[adhoc-sign] skipped — ${decision.reason}`);
    return;
  }

  console.log(`[adhoc-sign] signing ${path.basename(decision.appPath)} ad hoc`);

  // Throwing fails the build on purpose. Shipping a bundle whose signature does not
  // match its contents is the defect this hook exists to prevent, so a codesign failure
  // must never pass silently.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', decision.appPath], {
    stdio: 'inherit'
  });
  execFileSync('codesign', ['--verify', '--deep', '--strict', decision.appPath], {
    stdio: 'inherit'
  });

  console.log('[adhoc-sign] done — bundle verifies');
}

module.exports = adhocSignHook;
module.exports.default = adhocSignHook;
module.exports.resolveAdhocDecision = resolveAdhocDecision;
