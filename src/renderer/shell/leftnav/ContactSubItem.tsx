import type { Contact } from '../../../shared/types';
import { SidebarMenuSubButton, SidebarMenuSubItem } from '../../components/ui/sidebar';
import { CONTACT_ICON } from '../../lib/conversationIcons';
import { ACTIVE_BUTTON_CLASS, NavRowTrailing } from './atoms';
import { ContactContextMenu } from './ContactContextMenu';

/** Single contact row in a sub-list with unread/mute/pin/radio-favourite badges and its right-click menu. */
export function ContactSubItem({
  contact,
  active,
  pinned,
  unread,
  showUnread,
  onSelect,
}: {
  contact: Contact;
  active: boolean;
  pinned: boolean;
  unread: number;
  /** From shouldShowUnread, computed by the list so the window-focus
   *  subscription is one per list rather than one per row. */
  showUnread: boolean;
  onSelect: () => void;
}) {
  const Icon = CONTACT_ICON[contact.kind];
  return (
    <SidebarMenuSubItem>
      <ContactContextMenu contact={contact}>
        <SidebarMenuSubButton isActive={active} onClick={onSelect} className={ACTIVE_BUTTON_CLASS} asChild>
          <button type="button" data-testid="contact-nav-item" data-contact-key={contact.key}>
            <Icon />
            <span className="flex-1 truncate">{contact.name}</span>
            <NavRowTrailing
              unread={unread}
              showUnread={showUnread}
              muted={contact.muted}
              pinned={pinned}
              pinTestId="contact-pin-indicator"
              favourite={contact.favourite === true}
            />
          </button>
        </SidebarMenuSubButton>
      </ContactContextMenu>
    </SidebarMenuSubItem>
  );
}
