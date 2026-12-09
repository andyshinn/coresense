import { Copy, Radio } from 'lucide-react';
import { formatVoltage, lipoPercent } from '../../../shared/battery';
import type { Owner } from '../../../shared/types';
import { CopyButton } from '../../components/CopyButton';
import { PathHashBadge } from '../../components/PathHashBadge';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { SidebarMenu, SidebarMenuItem, useOptionalSidebar } from '../../components/ui/sidebar';
import { Identicon } from '../../features/quick-actions/Identicon';
import { QuickActions } from '../../features/quick-actions/QuickActions';
import { useStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import { OwnerCardPopover } from './OwnerCardPopover';

/** Header identity card — identicon, name, battery, instrument rail, and the
 *  user's configured quick actions. Hovering the header reveals full radio detail. */
export function OwnerCard({ owner }: { owner: Owner | null }) {
  const deviceInfo = useStore((s) => s.deviceInfo);
  const pathHashMode = useStore((s) => s.radioSettings.pathHashMode);
  const transport = useStore((s) => s.transportState);
  const setActiveKey = useStore((s) => s.setActiveKey);
  const connected = transport === 'connected';
  // The detail block (and its quick actions) is CSS-hidden in an icon-collapsed
  // sidebar, so it is mounted but not on screen.
  const sidebar = useOptionalSidebar();
  const detailShown = !sidebar || (sidebar.isMobile ? sidebar.openMobile : sidebar.open);

  const battMv = deviceInfo.batteryMv;
  const battPct = lipoPercent(battMv);
  const battText = battMv > 0 ? `${formatVoltage(battMv)}${battPct !== null ? ` · ${battPct}%` : ''}` : '—';

  return (
    <SidebarMenu>
      <SidebarMenuItem className="p-1 group-data-[collapsible=icon]:p-0">
        <HoverCard openDelay={200} closeDelay={120}>
          <div className="flex flex-col gap-2">
            {/* Hovering this top row reveals the full radio details. */}
            <HoverCardTrigger asChild>
              <div className="flex items-center gap-2">
                {owner ? (
                  <Identicon hex={owner.publicKeyHex} size={32} />
                ) : (
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-cs-border bg-cs-bg-3 text-cs-text-dim">
                    <Radio className="size-4" aria-hidden />
                  </div>
                )}
                <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
                  {/* The name opens My Node; the key prefix below stays its own copy target. */}
                  <button
                    type="button"
                    onClick={() => setActiveKey('tool:node')}
                    title="Open My node"
                    className="min-w-0 rounded-sm text-left transition-colors hover:text-cs-accent focus-visible:outline-1 focus-visible:outline-cs-accent"
                  >
                    <span data-testid="owner-name" className="block truncate text-sm font-medium text-cs-text">
                      {owner?.name ?? (connected ? 'No identity' : 'Not connected')}
                    </span>
                  </button>
                  {owner ? (
                    <div className="flex w-fit items-center gap-1.5">
                      <CopyButton
                        value={owner.publicKeyHex}
                        title="Copy full public key"
                        className="flex items-center gap-1 rounded font-mono text-[10px] tracking-wide text-cs-text-dim hover:text-cs-text"
                      >
                        <span className="truncate">{owner.publicKeyHex.slice(0, 6)}</span>
                        <Copy aria-hidden="true" className="size-2.5 shrink-0" />
                      </CopyButton>
                      <PathHashBadge bytes={pathHashMode} />
                    </div>
                  ) : (
                    <span className="truncate font-mono text-[10px] tracking-wide text-cs-text-dim">
                      {connected ? 'configure to send adverts' : 'Connect a radio'}
                    </span>
                  )}
                </div>
              </div>
            </HoverCardTrigger>

            {/* Detail block — hidden when the sidebar is icon-collapsed */}
            <div className="flex flex-col gap-2 group-data-[collapsible=icon]:hidden">
              {/* Battery — grays out and prompts to connect when offline. Opens
                  My Node, where the radio's own telemetry lives. */}
              <button
                type="button"
                onClick={() => setActiveKey('tool:node')}
                title="Open My node"
                aria-label={`${connected ? `Battery ${battText}` : 'Battery unavailable'}, open My node`}
                className={cn(
                  'group/battery -mx-1 block rounded px-1 py-0.5 text-left transition-[opacity,background-color] hover:bg-cs-bg-3 focus-visible:outline-1 focus-visible:outline-cs-accent',
                  !connected && 'opacity-50',
                )}
              >
                {connected ? (
                  <span className="flex items-center justify-between text-[10px]">
                    <span className="text-cs-text-dim">Battery</span>
                    <span className="font-mono tabular-nums text-cs-text-muted">{battText}</span>
                  </span>
                ) : (
                  <span className="block text-[10px] text-cs-text-dim">Connect to show battery</span>
                )}
                {/* The track steps up a shade on hover: the button's hover fill is the track's own bg-3. */}
                <span className="mt-1 block h-1 overflow-hidden rounded-full bg-cs-bg-3 group-hover/battery:bg-cs-border">
                  <span
                    className="block h-full bg-cs-accent transition-[width] duration-300"
                    style={{ width: `${connected ? (battPct ?? 0) : 0}%` }}
                  />
                </span>
              </button>

              {/* Configurable quick actions */}
              <QuickActions owner={owner} shown={detailShown} />
            </div>
          </div>
          <HoverCardContent align="start" side="right" sideOffset={8} className="w-72 p-3">
            <OwnerCardPopover onOpenMyNode={() => setActiveKey('tool:node')} />
          </HoverCardContent>
        </HoverCard>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
