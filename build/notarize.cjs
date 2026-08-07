'use strict';

/**
 * electron-builder `afterSign` hook: notarize the signed macOS app.
 *
 * Credentials are read from the environment ONLY. Nothing is hardcoded, and no
 * credential value is ever logged — only the NAMES of missing variables.
 *
 * When any credential is absent the hook skips cleanly with a single log line so
 * that local and CI builds without Apple credentials still succeed.
 */

const path = require('node:path');

/** Environment variables that must all be present to notarize. */
const REQUIRED_ENV = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];

/**
 * Pure decision logic — no I/O, no network, no credential values in the result.
 *
 * @param {{ electronPlatformName?: string, appOutDir?: string,
 *           packager?: { appInfo?: { productFilename?: string } } }} context
 * @param {Record<string, string | undefined>} env
 * @returns {{ notarize: boolean, reason: string, missing?: string[], appPath?: string }}
 */
function resolveNotarizeDecision(context, env) {
  if (!context || context.electronPlatformName !== 'darwin') {
    return { notarize: false, reason: 'not a macOS build' };
  }

  if (String(env.SKIP_NOTARIZE ?? '').toLowerCase() === 'true') {
    return { notarize: false, reason: 'SKIP_NOTARIZE=true' };
  }

  // Unsigned builds cannot be notarized; electron-builder uses this same flag to
  // turn signing off, so honour it instead of failing later inside notarytool.
  if (String(env.CSC_IDENTITY_AUTO_DISCOVERY ?? '').toLowerCase() === 'false') {
    return { notarize: false, reason: 'CSC_IDENTITY_AUTO_DISCOVERY=false (build is unsigned)' };
  }

  const missing = REQUIRED_ENV.filter((name) => {
    const value = env[name];
    return typeof value !== 'string' || value.trim() === '';
  });

  if (missing.length > 0) {
    return {
      notarize: false,
      reason: `missing environment variables: ${missing.join(', ')}`,
      missing
    };
  }

  const productFilename = context.packager?.appInfo?.productFilename;
  if (!context.appOutDir || !productFilename) {
    return { notarize: false, reason: 'packager did not report an app bundle path' };
  }

  return {
    notarize: true,
    reason: 'all credentials present',
    missing: [],
    appPath: path.join(context.appOutDir, `${productFilename}.app`)
  };
}

/**
 * @param {Parameters<typeof resolveNotarizeDecision>[0]} context
 * @returns {Promise<void>}
 */
async function notarizeHook(context) {
  const decision = resolveNotarizeDecision(context, process.env);

  if (!decision.notarize) {
    console.log(`[notarize] skipped — ${decision.reason}`);
    return;
  }

  // Required inside the branch only, so a credential-free build never pays for
  // resolving the module.
  const { notarize } = require('@electron/notarize');

  console.log(`[notarize] submitting ${path.basename(decision.appPath)} to Apple…`);

  // Values are read straight from process.env into the call; they are never
  // stored on the decision object, printed, or included in any log line.
  await notarize({
    tool: 'notarytool',
    appPath: decision.appPath,
    appleId: process.env.APPLE_ID,
    appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
    teamId: process.env.APPLE_TEAM_ID
  });

  // @electron/notarize staples the ticket to the bundle as part of the
  // notarytool flow, so the DMG/ZIP built afterwards contains a stapled app.
  console.log('[notarize] done — ticket stapled');
}

module.exports = notarizeHook;
module.exports.default = notarizeHook;
module.exports.resolveNotarizeDecision = resolveNotarizeDecision;
module.exports.REQUIRED_ENV = REQUIRED_ENV;
