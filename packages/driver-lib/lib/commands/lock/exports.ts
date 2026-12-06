import {sleep} from 'asyncbox';

import type {AndroidDriverConstraints} from '../../constraints.js';
import type {AndroidDriver, AndroidDriverCaps} from '../../driver.js';
import type {UnlockType} from '../types.js';
import {
  validateUnlockCapabilities,
  FINGERPRINT_UNLOCK,
  fastUnlock,
  PIN_UNLOCK,
  pinUnlock,
  PIN_UNLOCK_KEY_EVENT,
  pinUnlockWithKeyEvent,
  PASSWORD_UNLOCK,
  passwordUnlock,
  PATTERN_UNLOCK,
  patternUnlock,
  fingerprintUnlock,
  toCredentialType,
  verifyUnlock,
} from './helpers.js';

declare module '../../driver.js' {
  interface AndroidDriver<C extends AndroidDriverConstraints> {
    lock(...args: Parameters<typeof lock>): ReturnType<typeof lock>;
    unlock(...args: Parameters<typeof unlock>): ReturnType<typeof unlock>;
    mobileUnlock(...args: Parameters<typeof mobileUnlock>): ReturnType<typeof mobileUnlock>;
    isLocked(...args: Parameters<typeof isLocked>): ReturnType<typeof isLocked>;
  }
}

/**
 * Locks the device and optionally unlocks it after a specified number of seconds.
 *
 * @param seconds - Optional number of seconds to wait before unlocking. If not provided or invalid, the device remains locked.
 */
export async function lock(this: AndroidDriver, seconds?: number): Promise<void> {
  await this.adb.lock();
  if (Number.isNaN(seconds ?? NaN)) {
    return;
  }

  const floatSeconds = parseFloat(String(seconds));
  if (floatSeconds <= 0) {
    return;
  }
  await sleep(1000 * floatSeconds);
  await this.unlock();
}

/**
 * Checks if the device screen is currently locked.
 *
 * @returns True if the screen is locked, false otherwise
 */
export async function isLocked(this: AndroidDriver): Promise<boolean> {
  return await this.adb.isScreenLocked();
}

/**
 * Unlocks the device using the unlock options from session capabilities.
 */
export async function unlock(this: AndroidDriver): Promise<void> {
  await unlockWithOptions.bind(this)();
}

/**
 * Unlocks the device with the specified options.
 *
 * @param key - The unlock key. The value of this key depends on the actual unlock type and
 *              could be a pin/password/pattern value or a biometric finger id.
 *              If not provided then the corresponding value from session capabilities is used.
 * @param type - The unlock type. If not provided then the corresponding value from session capabilities is used.
 * @param strategy - Setting it to 'uiautomator' will enforce the driver to avoid using special
 *                  ADB shortcuts in order to speed up the unlock procedure. 'uiautomator' by default.
 * @param timeoutMs - The maximum time in milliseconds to wait until the screen gets unlocked. 2000ms by default.
 */
export async function mobileUnlock(
  this: AndroidDriver,
  key?: string,
  type?: UnlockType,
  strategy?: string,
  timeoutMs?: number,
): Promise<void> {
  if (!key && !type) {
    await this.unlock();
  } else {
    await unlockWithOptions.bind(this)({
      unlockKey: key,
      unlockType: type,
      unlockStrategy: strategy,
      unlockSuccessTimeout: timeoutMs,
    } as AndroidDriverCaps);
  }
}

// #region Internal Helpers

const ADB_ONLY_UNLOCK_TYPES = new Set<string>([PIN_UNLOCK_KEY_EVENT, PASSWORD_UNLOCK, FINGERPRINT_UNLOCK]);
const UI_UNLOCK_TYPES = new Set<string>([PIN_UNLOCK, PATTERN_UNLOCK]);

/**
 * Attempts to unlock a locked device using ADB-only mechanisms that do not require a running
 * UI automation server (such as `locksettings` fast unlock, key-event PIN, password, or
 * fingerprint). Returns `false` when no unlock credentials are configured, the screen is
 * already unlocked, or the configured unlock flow requires UI automation.
 *
 * @param caps - Optional capabilities to use for unlocking. If not provided, uses session capabilities.
 * @returns `true` if the device was unlocked via ADB, `false` if skipped or deferred
 */
export async function unlockWithAdbIfSupported(
  this: AndroidDriver,
  caps: AndroidDriverCaps | null = null,
): Promise<boolean> {
  const capabilities = caps ?? this.opts;
  if (!capabilities.unlockType && !capabilities.unlockKey) {
    return false;
  }

  const {unlockType, unlockStrategy} = capabilities;
  const isUiAutomatorStrategy = unlockStrategy != null && String(unlockStrategy).toLowerCase() !== 'locksettings';
  if (isUiAutomatorStrategy && unlockType && UI_UNLOCK_TYPES.has(unlockType)) {
    this.log.debug(
      `Deferring '${unlockType}' unlock with strategy '${unlockStrategy}' until automation server startup`,
    );
    return false;
  }

  if (!(await this.adb.isScreenLocked())) {
    this.log.info('Screen already unlocked, doing nothing');
    return false;
  }

  const validated = validateUnlockCapabilities(capabilities);
  const validatedType = validated.unlockType;
  if (!validatedType) {
    throw new Error('unlockType is required after validation');
  }

  const canFastUnlock = Boolean(
    validated.unlockKey &&
    validatedType !== FINGERPRINT_UNLOCK &&
    !isUiAutomatorStrategy &&
    (await this.adb.isLockManagementSupported()),
  );

  if (!canFastUnlock && !ADB_ONLY_UNLOCK_TYPES.has(validatedType)) {
    this.log.debug(
      `Deferring '${validatedType}' unlock until automation server startup because ADB lock management is not supported`,
    );
    return false;
  }

  if (canFastUnlock) {
    await fastUnlock.bind(this)({
      credential: validated.unlockKey as string,
      credentialType: toCredentialType(validatedType as UnlockType),
    });
  } else {
    const adbUnlockMap: Record<string, (this: AndroidDriver, caps: AndroidDriverCaps) => Promise<void>> = {
      [PIN_UNLOCK_KEY_EVENT]: pinUnlockWithKeyEvent,
      [PASSWORD_UNLOCK]: passwordUnlock,
      [FINGERPRINT_UNLOCK]: fingerprintUnlock,
    };
    await adbUnlockMap[validatedType].bind(this)(validated);
  }
  await verifyUnlock.bind(this)(validated.unlockSuccessTimeout);
  return true;
}

/**
 * Unlocks the device with the specified capabilities.
 *
 * @param caps - Optional capabilities to use for unlocking. If not provided, uses session capabilities.
 */
export async function unlockWithOptions(this: AndroidDriver, caps: AndroidDriverCaps | null = null): Promise<void> {
  if (!(await this.adb.isScreenLocked())) {
    this.log.info('Screen already unlocked, doing nothing');
    return;
  }

  const capabilities = caps ?? this.opts;
  this.log.debug('Screen is locked, trying to unlock');
  if (!capabilities.unlockType && !capabilities.unlockKey) {
    this.log.info(
      `Neither 'unlockType' nor 'unlockKey' capability is provided. ` +
        `Assuming the device is locked with a simple lock screen.`,
    );
    await this.adb.dismissKeyguard();
    try {
      await verifyUnlock.bind(this)(capabilities.unlockSuccessTimeout);
    } catch {
      this.log.warn(
        `The device is still locked after dismissing the keyguard. ` +
          `Provide 'unlockType' and 'unlockKey' if it has a secure lock screen.`,
      );
    }
    return;
  }

  const validated = validateUnlockCapabilities(capabilities);
  const {unlockType, unlockKey, unlockStrategy, unlockSuccessTimeout} = validated;
  if (!unlockType) {
    throw new Error('unlockType is required after validation');
  }
  if (
    unlockKey &&
    unlockType !== FINGERPRINT_UNLOCK &&
    (unlockStrategy == null || String(unlockStrategy)?.toLowerCase() === 'locksettings') &&
    (await this.adb.isLockManagementSupported())
  ) {
    await fastUnlock.bind(this)({
      credential: unlockKey,
      credentialType: toCredentialType(unlockType as UnlockType),
    });
  } else {
    const unlockMethodMap: Record<string, (this: AndroidDriver, caps: AndroidDriverCaps) => Promise<void>> = {
      [PIN_UNLOCK]: pinUnlock,
      [PIN_UNLOCK_KEY_EVENT]: pinUnlockWithKeyEvent,
      [PASSWORD_UNLOCK]: passwordUnlock,
      [PATTERN_UNLOCK]: patternUnlock,
      [FINGERPRINT_UNLOCK]: fingerprintUnlock,
    };
    const unlockMethod = unlockMethodMap[unlockType];
    if (!unlockMethod) {
      throw new Error(`Unknown unlock type: ${unlockType}`);
    }
    await unlockMethod.bind(this)(capabilities);
  }
  await verifyUnlock.bind(this)(unlockSuccessTimeout);
}

// #endregion
