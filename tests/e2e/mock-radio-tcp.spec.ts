import { expect, type MockRadioServer, test } from '@andyshinn/meshcore-mock-radio/playwright';
import type { Page } from '@playwright/test';
import { type LaunchedApp, launchApp } from './support/launch';
import { E2E_SCENARIO, RADIO_NAME } from './support/mock-radio-scenario';

// The real app against a mock radio over TCP, the way it talks to a WiFi
// companion radio. The library's worker fixture runs `serve` on an ephemeral
// port with the real clock; every test launches a fresh, isolated app
// (launchApp) and connects it to that one server. The same flows run without
// Electron in tests/integration/mock-radio/e2e-scenario.test.ts.

test.use({ mockRadioScenario: E2E_SCENARIO, mockRadioServe: { tcp: 0, log: { frames: false } } });

// Mesh latency and the reconnect backoff are real seconds here.
test.setTimeout(90_000);

function address(mockRadio: MockRadioServer): string {
  if (mockRadio.tcpPort === undefined) throw new Error('the mock radio has no TCP listener');
  return `${mockRadio.host}:${mockRadio.tcpPort}`;
}

const footer = (page: Page) => page.getByTestId('connection-status-footer');

/** Launch connected to the mock radio and wait out the handshake and sync. */
async function launchOnMock(mockRadio: MockRadioServer): Promise<LaunchedApp> {
  const launched = await launchApp({ radio: { tcp: address(mockRadio) } });
  try {
    await expect(launched.page.getByTestId('owner-name')).toHaveText(RADIO_NAME);
    await expect(footer(launched.page)).toHaveText('Connected', { timeout: 30_000 });
  } catch (err) {
    await launched.close();
    throw err;
  }
  return launched;
}

async function openContact(page: Page, name: string): Promise<void> {
  await page.getByTestId('contact-nav-item').filter({ hasText: name }).click();
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId('message-composer-input').fill(text);
  await page.getByTestId('message-send-button').click();
}

const row = (page: Page, text: string) => page.getByTestId('message-row').filter({ hasText: text });

test('a WiFi radio typed into My Node connects, and is remembered', async ({ mockRadio }) => {
  const { page, close } = await launchApp({ radio: 'none' });
  try {
    await expect(footer(page)).toHaveText('Not connected');
    await footer(page).click();
    await page.getByRole('tab', { name: 'WiFi·TCP' }).click();
    await page.getByLabel('Radio address').fill(address(mockRadio));
    await page.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(page.getByTestId('owner-name')).toHaveText(RADIO_NAME);
    await expect(footer(page)).toHaveText('Connected', { timeout: 30_000 });
    const remembered = await page.evaluate(() => localStorage.getItem('coresense.lastDevice'));
    expect(JSON.parse(remembered ?? '{}')).toMatchObject({ id: `tcp:${address(mockRadio)}`, name: RADIO_NAME });
  } finally {
    await close();
  }
});

test('a DM from a mesh node shows up in its conversation', async ({ mockRadio }) => {
  const { page, close } = await launchOnMock(mockRadio);
  try {
    await openContact(page, 'Alice');

    expect(await mockRadio.exec('dm alice "hello from the mesh"')).not.toMatch(/^error/);

    await expect(row(page, 'hello from the mesh')).toBeVisible({ timeout: 30_000 });
  } finally {
    await close();
  }
});

test('a DM sent from the app goes sending → sent → delivered', async ({ mockRadio }) => {
  const { page, close } = await launchOnMock(mockRadio);
  try {
    await openContact(page, 'Bob');
    // Hold the radio's SENT for a moment so 'sending' is on screen long
    // enough to see; Bob's slow link does the same for 'sent'.
    mockRadio.listeners.tcp?.faults.replyTo('SEND_TXT_MSG', { delay: '1500ms' });

    await send(page, 'are you there, Bob?');

    const state = row(page, 'are you there, Bob?').getByTestId('message-state');
    await expect(state).toHaveAttribute('data-state', 'sending');
    await expect(state).toHaveAttribute('data-state', 'sent');
    await expect(state).toHaveAttribute('data-state', 'ack', { timeout: 30_000 });
  } finally {
    await close();
  }
});

test('a channel post shows a ✓ heard chip when a repeater relays it', async ({ mockRadio }) => {
  const { page, close } = await launchOnMock(mockRadio);
  try {
    await page.getByTestId('channel-nav-item').filter({ hasText: 'Public' }).click();
    await expect(page.getByTestId('channel-view')).toHaveAttribute('data-channel-key', 'ch:Public');

    await send(page, 'anyone on wifi?');

    const state = row(page, 'anyone on wifi?').getByTestId('message-state');
    await expect(state).toHaveAttribute('data-heard', '1', { timeout: 30_000 });
    await expect(state).toHaveAttribute('data-state', 'heard');
    await expect(state.getByTitle('Heard by 1 repeater')).toBeVisible();
  } finally {
    await close();
  }
});

test('a new node’s advert makes it a contact', async ({ mockRadio }) => {
  const { page, close } = await launchOnMock(mockRadio);
  try {
    await expect(page.getByTestId('contact-nav-item').filter({ hasText: 'Alice' })).toBeVisible();

    expect(await mockRadio.exec('advert dave')).not.toMatch(/^error/);

    await expect(page.getByTestId('contact-nav-item').filter({ hasText: 'Dave' })).toBeVisible({ timeout: 30_000 });
  } finally {
    await close();
  }
});

test('the link dropping and coming back shows in the connection footer', async ({ mockRadio }) => {
  const { page, close } = await launchOnMock(mockRadio);
  try {
    mockRadio.listeners.tcp?.faults.disconnect();

    await expect(footer(page)).toHaveText('Not connected');
    // The transport redials after its backoff (3–4 s) and the app syncs again.
    await expect(footer(page)).toHaveText('Connected', { timeout: 30_000 });
    await expect(page.getByTestId('owner-name')).toHaveText(RADIO_NAME);
  } finally {
    await close();
  }
});
