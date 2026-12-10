import type { ScenarioFile } from '@andyshinn/meshcore-mock-radio';

// The mesh behind the mock radio the e2e specs drive over TCP. Also loaded by
// tests/integration/mock-radio/e2e-scenario.test.ts, which runs the same flows
// against coresense's main-process stack, so a scenario or `exec` grammar
// change fails there (fast, no Electron) before it fails in the e2e job.
//
// One server serves a whole Playwright worker and every spec launches a fresh
// app against it, so each flow uses its own node: nothing one spec does (a
// stored contact, a queued message) changes what another sees.

/** The radio's advert name, as the app shows it once connected. */
export const RADIO_NAME = 'Mock Base';

export const E2E_SCENARIO: ScenarioFile = {
  name: 'coresense e2e over TCP',
  seed: 7,
  radio: { name: RADIO_NAME, channels: ['Public'], knows: ['alice', 'bob'] },
  nodes: [
    // Sends the inbound DM.
    { id: 'alice', type: 'companion', name: 'Alice' },
    // Receives the outbound DM. The slow link keeps it in 'sent' long enough
    // for the UI to show the step before its ACK lands.
    { id: 'bob', type: 'companion', name: 'Bob' },
    // Relays the app's channel post back to the radio: one ✓ heard.
    { id: 'hill', type: 'repeater', name: 'Hilltop' },
    // Not a contact until its advert is heard.
    { id: 'dave', type: 'companion', name: 'Dave' },
  ],
  links: [
    ['radio', 'alice', { snr: 8, rssi: -80 }],
    ['radio', 'bob', { snr: 8, rssi: -80, latency: '1500ms' }],
    ['radio', 'hill', { snr: 9, rssi: -72 }],
    ['radio', 'dave', { snr: 6, rssi: -90 }],
  ],
};
