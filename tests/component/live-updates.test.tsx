import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setTelemetrySubscription = vi.fn(async () => ({}));
const clearTelemetrySubscription = vi.fn(async () => ({ subscription: null }));

vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));
vi.mock('../../src/renderer/lib/api', async (orig) => {
  const actual = (await orig()) as typeof import('../../src/renderer/lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      setTelemetrySubscription: (...a: unknown[]) => setTelemetrySubscription(...(a as [])),
      clearTelemetrySubscription: (...a: unknown[]) => clearTelemetrySubscription(...(a as [])),
    },
  };
});

import { LiveUpdates } from '../../src/renderer/features/telemetry/LiveUpdates';
import { useStore } from '../../src/renderer/lib/store';
import type { TelemetrySubscriptionStatus } from '../../src/shared/telemetry/subscriptions';
import type { Contact } from '../../src/shared/types';
import { TEST_CLIENT as client } from '../support/apiClient';

const PK = 'ab'.repeat(32);
const node: Contact = { key: `c:${PK}`, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' };

function radio(firmwareVerCode: number) {
  useStore.setState({
    transportState: 'connected',
    deviceInfo: { ...useStore.getState().deviceInfo, firmwareVerCode },
  });
}

const sub = (over: Partial<TelemetrySubscriptionStatus> = {}): TelemetrySubscriptionStatus => ({
  nodeKey: PK,
  wanted: true,
  minDeltas: [{ channel: 1, type: 116, delta: 0.05 }],
  phase: 'active',
  lease: {
    grantedSecs: 3600,
    scopeName: 'austin',
    subscribedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
    minDeltas: [{ channel: 1, type: 116, delta: 0.05 }],
  },
  lastPushAt: null,
  nextAttemptAt: null,
  lastEnd: null,
  lastError: null,
  ...over,
});

const liveSwitch = () => screen.getByRole('switch');

beforeEach(() => {
  radio(14);
  useStore.setState({ telemetrySubscriptions: {}, telemetryByNode: {} });
});
afterEach(() => {
  setTelemetrySubscription.mockClear();
  clearTelemetrySubscription.mockClear();
});

describe('LiveUpdates', () => {
  it('opens the thresholds with battery ticked by default and starts with them', async () => {
    render(<LiveUpdates contact={node} client={client} session={null} />);

    fireEvent.click(liveSwitch());
    expect(screen.getByText('4/14 bytes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start live updates' }));

    await waitFor(() => expect(setTelemetrySubscription).toHaveBeenCalledTimes(1));
    expect(setTelemetrySubscription).toHaveBeenCalledWith(client, node.key, [{ channel: 1, type: 116, delta: 0.05 }]);
  });

  it('shows the truncated threshold the firmware will apply', () => {
    render(<LiveUpdates contact={node} client={client} session={null} />);
    fireEvent.click(liveSwitch());

    fireEvent.change(screen.getByLabelText(/^Threshold for/), { target: { value: '0.057' } });

    expect(screen.getByText('sent as 0.05')).toBeTruthy();
  });

  it('turning it off stops the wanted subscription', async () => {
    useStore.setState({ telemetrySubscriptions: { [PK]: sub() } });
    render(<LiveUpdates contact={node} client={client} session={null} />);
    expect(screen.getByTestId('live-updates-status').textContent).toMatch(/^Live until .+ · region austin/);

    fireEvent.click(liveSwitch());

    await waitFor(() => expect(clearTelemetrySubscription).toHaveBeenCalledWith(client, node.key));
  });

  it('is disabled with the reason on a companion older than v1.18', () => {
    radio(13);
    render(<LiveUpdates contact={node} client={client} session={null} />);

    expect((liveSwitch() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('live-updates-status').textContent).toMatch(/Needs companion firmware v1\.18/);
  });

  it('still lets a saved subscription be turned off on an older companion', async () => {
    radio(13);
    useStore.setState({ telemetrySubscriptions: { [PK]: sub({ phase: 'stopped', lease: null }) } });
    render(<LiveUpdates contact={node} client={client} session={null} />);

    expect((liveSwitch() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(liveSwitch());

    await waitFor(() => expect(clearTelemetrySubscription).toHaveBeenCalledWith(client, node.key));
  });

  it('offers a login while the node waits for one', () => {
    const onLogIn = vi.fn();
    useStore.setState({ telemetrySubscriptions: { [PK]: sub({ phase: 'waitingLogin', lease: null }) } });
    render(<LiveUpdates contact={node} client={client} session={null} onLogIn={onLogIn} />);

    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));

    expect(onLogIn).toHaveBeenCalledTimes(1);
  });
});
