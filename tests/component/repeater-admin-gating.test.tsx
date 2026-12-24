// The admin panel follows what each node kind answers and what the login's
// role may use (shared/repeater-admin/access.ts), and decodes the 1.19 status
// counters.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/renderer/components/map/MapCanvas', () => ({ MapCanvas: () => null }));
vi.mock('../../src/renderer/components/map/NeighbourMapLayer', () => ({ NeighbourMapLayer: () => null }));
vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));

let sessionRole: RepeaterAclRole | null = null;
vi.mock('../../src/renderer/lib/api', () => ({
  api: {
    repeaterSavedPassword: vi.fn(async () => ({ saved: false, available: false })),
    repeaterSession: vi.fn(async (_c: unknown, key: string) => ({
      session: sessionRole
        ? {
            contactKey: key,
            publicKeyHex: key.slice(2),
            role: sessionRole,
            mode: 'flood',
            permissionsBits: 0,
            aclPermissionsBits: null,
            aclRole: null,
            firmwareVerLevel: null,
            loggedInAt: 1,
          }
        : null,
    })),
    listTelemetry: vi.fn(async () => []),
    repeaterOwner: vi.fn(async () => ({ ok: true, info: null })),
  },
}));

import { useStore } from '../../src/renderer/lib/store';
import { RepeaterAdmin } from '../../src/renderer/panels/repeater-admin';
import { StatusTab } from '../../src/renderer/panels/repeater-admin/StatusTab';
import type { Contact, RepeaterAclRole } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';

const node = (kind: Contact['kind'], b: string): Contact => ({
  key: `c:${b.repeat(32)}`,
  publicKeyHex: b.repeat(32),
  name: `${kind} node`,
  kind,
});
const repeater = node('repeater', 'aa');
const room = node('room', 'cc');
const sensor = node('sensor', 'dd');

const tabTitles = () => screen.getAllByRole('button').map((b) => b.getAttribute('title') ?? '');
const hasTab = (label: string) => tabTitles().some((t) => t === label || t.startsWith(`${label} — `));

afterEach(() => {
  sessionRole = null;
  useStore.getState().setRepeaterAdminTab(null);
  useStore.getState().setRepeaterAdminActiveTab(null);
  useStore.getState().setRoomAdminKey(null);
  useStore.setState({ repeaterStatusByKey: {} });
});

describe('tabs per node kind', () => {
  it('shows every tab on a repeater', () => {
    renderWithClient(<RepeaterAdmin contact={repeater} />);
    for (const t of ['Login', 'Path', 'Status', 'Telemetry', 'ACL', 'Neighbours', 'Owner', 'CLI']) {
      expect(hasTab(t), t).toBe(true);
    }
  });

  it('hides Neighbours and Owner on a room server, which never answers them', () => {
    renderWithClient(<RepeaterAdmin contact={room} />);
    expect(hasTab('Status')).toBe(true);
    expect(hasTab('Neighbours')).toBe(false);
    expect(hasTab('Owner')).toBe(false);
  });

  it('hides Status, Neighbours and Owner on a sensor', () => {
    renderWithClient(<RepeaterAdmin contact={sensor} />);
    expect(hasTab('Status')).toBe(false);
    expect(hasTab('Neighbours')).toBe(false);
    expect(hasTab('Owner')).toBe(false);
    expect(hasTab('Telemetry')).toBe(true);
    expect(hasTab('CLI')).toBe(true);
  });

  it('falls back to Login when the deep-linked tab doesn’t exist on this kind', async () => {
    act(() => useStore.getState().setRepeaterAdminTab('neighbours'));
    renderWithClient(<RepeaterAdmin contact={sensor} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Login$/ }).className).toContain('border-cs-accent'));
  });
});

describe('telemetry live updates', () => {
  it('offers live updates on repeaters and sensors but not rooms, which have no subscribe handler', () => {
    act(() => useStore.getState().setRepeaterAdminTab('telemetry'));
    const { unmount } = renderWithClient(<RepeaterAdmin contact={repeater} />);
    expect(screen.queryByRole('region', { name: 'Live updates' })).not.toBeNull();
    unmount();

    act(() => useStore.getState().setRepeaterAdminTab('telemetry'));
    renderWithClient(<RepeaterAdmin contact={room} />);
    expect(screen.queryByRole('region', { name: 'Live updates' })).toBeNull();
  });
});

describe('role gating', () => {
  it('disables ACL for a read-only login and says why', async () => {
    sessionRole = 'readOnly';
    renderWithClient(<RepeaterAdmin contact={repeater} />);
    const acl = await screen.findByTitle('ACL — Needs an admin login — this one is Read-only.');
    expect((acl as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Read-only \(flood\)/)).toBeTruthy();
  });

  it('enables ACL for an admin login', async () => {
    sessionRole = 'admin';
    renderWithClient(<RepeaterAdmin contact={repeater} />);
    await screen.findByText(/Admin \(flood\)/);
    expect((screen.getByTitle('ACL') as HTMLButtonElement).disabled).toBe(false);
  });

  it('names the role in the CLI gate', async () => {
    sessionRole = 'readWrite';
    act(() => useStore.getState().setRepeaterAdminTab('cli'));
    renderWithClient(<RepeaterAdmin contact={room} />);
    expect(
      await screen.findByText(/This room server only answers CLI from an admin session — you’re logged in as Read-write/),
    ).toBeTruthy();
  });
});

describe('room server admin', () => {
  it('offers a way back to the posts', () => {
    act(() => useStore.getState().setRoomAdminKey(room.key));
    renderWithClient(<RepeaterAdmin contact={room} />);
    fireEvent.click(screen.getByTitle("Back to the room's posts"));
    expect(useStore.getState().roomAdminKey).toBeNull();
  });

  it('has no posts button on a repeater', () => {
    renderWithClient(<RepeaterAdmin contact={repeater} />);
    expect(screen.queryByTitle("Back to the room's posts")).toBeNull();
  });
});

describe('StatusTab counters', () => {
  it('lists the latched error flags, keeps unknown bits, and shows a saturated dup counter as 65535+', () => {
    useStore.setState({
      repeaterStatusByKey: {
        [repeater.key]: {
          contactKey: repeater.key,
          receivedAt: Date.now(),
          payloadHex: '00',
          fields: [
            { name: 'Error events', value: 0x0102 | 0x40 },
            { name: 'Direct dups', value: 65535 },
            { name: 'Flood dups', value: 12 },
          ],
        },
      },
    });
    renderWithClient(<StatusTab contact={repeater} />);
    expect(screen.getByText('Sent into a busy channel')).toBeTruthy();
    expect(screen.getByText('Dropped a malformed message')).toBeTruthy();
    expect(screen.getByText('other: 0x0040')).toBeTruthy();
    expect(screen.getByText('65535+').getAttribute('title')).toContain('1.19');
    expect(screen.getByText('12').getAttribute('title')).toContain('wraps');
  });

  it('leaves out the field a room server’s status is misdecoded into', () => {
    useStore.setState({
      repeaterStatusByKey: {
        [room.key]: {
          contactKey: room.key,
          receivedAt: Date.now(),
          payloadHex: '00',
          fields: [
            { name: 'Flood dups', value: 3 },
            { name: 'RX airtime', value: 131075, unit: 's' },
          ],
        },
      },
    });
    renderWithClient(<StatusTab contact={room} />);
    expect(screen.queryByText('RX airtime')).toBeNull();
    expect(screen.queryByText(/131075/)).toBeNull();
    expect(screen.getByText(/post and push counts/)).toBeTruthy();
  });

  it('reads a zero bit set as none', () => {
    useStore.setState({
      repeaterStatusByKey: {
        [repeater.key]: {
          contactKey: repeater.key,
          receivedAt: Date.now(),
          payloadHex: '00',
          fields: [{ name: 'Error events', value: 0 }],
        },
      },
    });
    renderWithClient(<StatusTab contact={repeater} />);
    expect(screen.getByText('none')).toBeTruthy();
  });
});
