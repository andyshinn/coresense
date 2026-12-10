import { lazy, Suspense, useEffect } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { isChannelKey, isContactKey } from '../../shared/conversationKey';
import { NODE_TELEMETRY_KEY } from '../../shared/keys';
import { logError, PanelErrorFallback } from '../components/errors/ErrorFallback';
import { useStore } from '../lib/store';
// Placeholder is small and used as a fallback — keep eager.
import { PlaceholderPanel } from '../panels/PlaceholderPanel';
import { sectionFromActiveKey, tabFromActiveKey } from '../panels/settings/routing';

// Each panel is loaded on demand; only one is visible at a time, so eagerly
// importing them all (~1.5k LOC of forms + tables) just bloats first paint.
const SettingsPanel = lazy(() => import('../panels/settings/SettingsPanel').then((m) => ({ default: m.SettingsPanel })));
const MyNodePage = lazy(() => import('../panels/my-node').then((m) => ({ default: m.MyNodePage })));
const ChannelView = lazy(() => import('../panels/ChannelView').then((m) => ({ default: m.ChannelView })));
const DMView = lazy(() => import('../panels/DMView').then((m) => ({ default: m.DMView })));
const RemovedContactView = lazy(() =>
  import('../panels/RemovedContactView').then((m) => ({ default: m.RemovedContactView })),
);
const MapView = lazy(() => import('../panels/MapView').then((m) => ({ default: m.MapView })));
const RepeaterAdmin = lazy(() => import('../panels/repeater-admin').then((m) => ({ default: m.RepeaterAdmin })));
const SearchResults = lazy(() => import('../panels/search').then((m) => ({ default: m.SearchResults })));
const Unreads = lazy(() => import('../panels/Unreads').then((m) => ({ default: m.Unreads })));
const LogsPanel = lazy(() => import('../panels/logs').then((m) => ({ default: m.LogsPanel })));
const ContactManager = lazy(() => import('../panels/contacts/ContactManager').then((m) => ({ default: m.ContactManager })));
const MacrosPanel = lazy(() => import('../panels/macros/MacrosPanel').then((m) => ({ default: m.MacrosPanel })));
const MyRadioPanel = lazy(() => import('../panels/my-radio').then((m) => ({ default: m.MyRadioPanel })));

interface MainPaneProps {
  onScan: () => void;
  onConnect: (deviceId: string) => Promise<void> | void;
  onDisconnect: () => Promise<void> | void;
  renderPacketLog: () => React.ReactNode;
}

export function MainPane(props: MainPaneProps) {
  // Keyed on the active panel so a crashed panel auto-clears the moment the
  // user navigates elsewhere — no stale fallback lingering on the next view.
  const activeKey = useStore((s) => s.ui.activeKey);
  return (
    <ErrorBoundary FallbackComponent={PanelErrorFallback} resetKeys={[activeKey]} onError={logError}>
      <Suspense fallback={null}>
        <MainPaneInner {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

function MainPaneInner({ onScan, onConnect, onDisconnect, renderPacketLog }: MainPaneProps) {
  const activeKey = useStore((s) => s.ui.activeKey);
  const channels = useStore((s) => s.channels);
  const contacts = useStore((s) => s.contacts);
  const roomAdminKey = useStore((s) => s.roomAdminKey);
  const setRoomAdminKey = useStore((s) => s.setRoomAdminKey);

  // The room admin panel is a detour from that room's posts: leaving the room
  // drops it, so coming back opens the conversation again.
  useEffect(() => {
    if (roomAdminKey !== null && roomAdminKey !== activeKey) setRoomAdminKey(null);
  }, [roomAdminKey, activeKey, setRoomAdminKey]);

  if (activeKey === 'tool:node') {
    return <MyNodePage onScan={onScan} onConnect={onConnect} onDisconnect={onDisconnect} />;
  }
  // My Node's saved telemetry, sharing policy and sensor settings ("View all").
  if (activeKey === NODE_TELEMETRY_KEY) {
    return <MyRadioPanel />;
  }

  if (activeKey === 'tool:packetlog') {
    return <div className="flex h-full w-full flex-col overflow-hidden">{renderPacketLog()}</div>;
  }

  if (activeKey === 'tool:settings' || activeKey.startsWith('tool:settings:')) {
    // Decode the legacy "tool:settings:<id>" deep links so older menu items
    // still land on the right tab inside the new SettingsPanel.
    return <SettingsPanel initialTab={tabFromActiveKey(activeKey)} initialSection={sectionFromActiveKey(activeKey)} />;
  }
  if (activeKey === 'tool:map') {
    return <MapView />;
  }
  if (activeKey === 'tool:logs') {
    return <LogsPanel />;
  }
  if (activeKey === 'tool:search') {
    return <SearchResults />;
  }
  if (activeKey === 'tool:unreads') {
    return <Unreads />;
  }
  if (activeKey === 'tool:contacts') {
    return <ContactManager />;
  }
  if (activeKey === 'tool:macros') {
    return <MacrosPanel />;
  }

  if (isChannelKey(activeKey)) {
    const ch = channels.find((c) => c.key === activeKey);
    if (!ch) {
      return (
        <PlaceholderPanel
          title="Unknown channel"
          description="This channel isn't in your local list. Add it from Channels."
        />
      );
    }
    return <ChannelView channel={ch} />;
  }
  if (isContactKey(activeKey)) {
    const contact = contacts.find((c) => c.key === activeKey);
    // Not a contact any more (or not yet): "Remove from radio" keeps the DMs,
    // so show them read-only, with a way to add the node back.
    if (!contact) return <RemovedContactView conversationKey={activeKey} />;
    if (
      contact.kind === 'repeater' ||
      contact.kind === 'sensor' ||
      (contact.kind === 'room' && roomAdminKey === contact.key)
    ) {
      return <RepeaterAdmin contact={contact} />;
    }
    return <DMView contact={contact} />;
  }

  return <PlaceholderPanel title="CoreSense" description="Pick a channel, contact, or tool from the left to begin." />;
}
