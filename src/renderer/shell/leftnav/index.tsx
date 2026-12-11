import { useCallback, useMemo, useState } from 'react';
import { isMyNodeKey } from '../../../shared/keys';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarRail,
} from '../../components/ui/sidebar';
import { useUnreadByKey } from '../../hooks/useUnreads';
import { useStore } from '../../lib/store';
import { ChannelsBranch } from './ChannelsBranch';
import { ConnectionFooter } from './ConnectionFooter';
import { ContactsTree } from './ContactsTree';
import { LeftNavSearch } from './LeftNavSearch';
import { OwnerCard } from './OwnerCard';
import { ToolsGroup } from './ToolsGroup';
import { UnreadsNavItem } from './UnreadsNavItem';

/** Primary sidebar — owner card, channel/contact tree, tools, and connection footer. */
export function LeftNav() {
  const owner = useStore((s) => s.owner);
  const pinned = useStore((s) => s.ui.pinned);
  const activeKey = useStore((s) => s.ui.activeKey);
  const transport = useStore((s) => s.transportState);
  const syncProgress = useStore((s) => s.syncProgress);
  const showLeftNavUnreads = useStore((s) => s.appSettings.showLeftNavUnreads);
  const setActiveKey = useStore((s) => s.setActiveKey);
  const connected = transport === 'connected';

  // Per-conversation unread counts, shared with the Unreads panel.
  const unreadByKey = useUnreadByKey();
  const totalUnread = useMemo(() => Object.values(unreadByKey).reduce((a, b) => a + b, 0), [unreadByKey]);

  const pinSet = useMemo(() => new Set(pinned), [pinned]);

  // Per-branch "user clicked Show more" flags. Session-only by design — each
  // launch starts collapsed back to the limit so a bloated branch can't
  // permanently wedge the nav into a multi-hundred-row scroll.
  const collapseListsEnabled = useStore((s) => s.appSettings.leftNavCollapseLists.enabled);
  const collapseListsLimit = useStore((s) => s.appSettings.leftNavCollapseLists.limit);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const revealList = useCallback((key: string) => {
    setRevealed((m) => ({ ...m, [key]: true }));
  }, []);
  const capFor = useCallback(
    (key: string) => (collapseListsEnabled && !revealed[key] ? collapseListsLimit : null),
    [collapseListsEnabled, collapseListsLimit, revealed],
  );

  return (
    <Sidebar collapsible="icon" aria-label="Primary navigation">
      <SidebarHeader>
        <OwnerCard owner={owner} />
      </SidebarHeader>

      <SidebarContent className="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <LeftNavSearch />
        <SidebarGroup>
          <SidebarGroupLabel>Conversations</SidebarGroupLabel>
          <SidebarMenu>
            {showLeftNavUnreads && (
              <UnreadsNavItem
                totalUnread={totalUnread}
                isActive={activeKey === 'tool:unreads'}
                onSelect={() => setActiveKey('tool:unreads')}
              />
            )}
            <ChannelsBranch
              connected={connected}
              activeKey={activeKey}
              pinned={pinned}
              pinSet={pinSet}
              unreadByKey={unreadByKey}
              cap={capFor('channels')}
              onShowMore={() => revealList('channels')}
            />
            <ContactsTree
              activeKey={activeKey}
              pinned={pinned}
              pinSet={pinSet}
              unreadByKey={unreadByKey}
              capFor={capFor}
              onShowMore={revealList}
            />
          </SidebarMenu>
        </SidebarGroup>

        <ToolsGroup activeKey={activeKey} />
      </SidebarContent>

      <SidebarFooter>
        <ConnectionFooter
          state={transport}
          sync={syncProgress}
          onClick={() => setActiveKey('tool:node')}
          active={isMyNodeKey(activeKey)}
        />
      </SidebarFooter>

      <SidebarRail />
    </Sidebar>
  );
}
