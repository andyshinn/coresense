import { afterEach, beforeEach } from 'vitest';
import { resetRadioSettingsWatch } from '../../src/main/device/radioSettingsWatch';
import { bus } from '../../src/main/events/bus';
import { resetSavedPasswordsCache } from '../../src/main/repeater-admin/savedPasswords';
import { setAppInfo } from '../../src/main/runtime/appInfo';
import { setAppLifecycle } from '../../src/main/runtime/appLifecycle';
import { setSecretStore } from '../../src/main/runtime/secretStore';
import { flushHolderPersistence } from '../../src/main/state/holder';
import { flushSettings } from '../../src/main/storage/settings';
import { transportManager } from '../../src/main/transport/manager';
import { memorySecretStore, spyLifecycle } from '../support/seams';
import { cleanupTempUserData, useTempUserData } from '../support/sqlite-temp';
import { runDeferredTeardowns } from '../support/teardown';

beforeEach(() => {
  useTempUserData();
  setAppInfo({ isPackaged: false, appPath: process.cwd() });
  setAppLifecycle(spyLifecycle());
  setSecretStore(memorySecretStore());
  resetSavedPasswordsCache();
});

afterEach(async () => {
  // Whatever the support helpers started — test sessions, servers, the
  // protocolSession() seam (see tests/support/teardown.ts). First, because
  // their teardown can still write to the bus and to sqlite. A failing teardown
  // still fails the test, but must not skip the resets below and leak this
  // test's state into the next one.
  try {
    await runDeferredTeardowns();
  } finally {
    bus.removeAllListeners();
    // Its capability listener just went with the bus's; drop it with them.
    resetRadioSettingsWatch();
    transportManager.clearTransport();
    transportManager.setState('idle');
    // Drain fire-and-forget writes before removing the temp dir, so a pending
    // write can't race the cleanup (spurious ENOENT, or ENOTEMPTY from rmSync).
    // The holder first: its coalesced contacts/channels persistence queues
    // settings writes of its own, which flushSettings() must then drain.
    await flushHolderPersistence();
    await flushSettings();
    cleanupTempUserData();
    setAppInfo(null);
    setAppLifecycle(null);
    setSecretStore(null);
  }
});
