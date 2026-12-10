import { LoaderCircle, Send } from 'lucide-react';
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { messageTextBudget, refusedTextReason, utf8ByteLength } from '../../shared/messageBudget';
import type { RadioSettings } from '../../shared/types';
import { flushDrafts } from '../app/useDraftsPersistence';
import { ComposerMacroPopover, type ComposerMacroPopoverHandle } from '../features/macros/ComposerMacroPopover';
import { loraAirtimeMs } from '../lib/airtime';
import { useApiClient } from '../lib/apiClientContext';
import { capEditToBytes } from '../lib/byteCap';
import { shouldSendOnKey } from '../lib/composerKeys';
import { mentionedNames } from '../lib/messageContent';
import { useStore } from '../lib/store';
import { cn } from '../lib/utils';

// Counter turns yellow once this few bytes remain before the cap.
const WARN_REMAINING = 20;

export interface ComposerHandle {
  insertMention: (name: string) => void;
  insertReaction: (name: string, content: string) => void;
}

interface Props {
  onSend: (body: string) => Promise<void> | void;
  disabled?: boolean;
  // When true, Return sends and Shift+Return inserts a newline. When false,
  // Return inserts a newline and Cmd/Ctrl+Return sends. Toggleable via App
  // Settings.composer.returnToSend (Phase 8).
  returnToSend: boolean;
  radioSettings: RadioSettings;
  placeholder?: string;
  // Conversation key the textarea belongs to. When provided, the in-progress
  // text is kept in the store's `drafts` slice so it survives restarts and view
  // switches. Deliberately not part of `ui` — see the slice's comment.
  draftKey?: string;
  // When true, focus the textarea on mount and whenever the conversation
  // (draftKey) changes, so the user can start typing immediately on navigate.
  autoFocus?: boolean;
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(
  { onSend, disabled, returnToSend, radioSettings, placeholder = 'Send a message…', draftKey, autoFocus },
  ref,
) {
  // API client, used with the conversation target (draftKey) by the `/` macro
  // popover to render a macro to plain text before it replaces the input.
  const client = useApiClient();
  const draft = useStore((s) => (draftKey ? (s.drafts[draftKey] ?? '') : ''));
  const setDraft = useStore((s) => s.setDraft);
  const [localValue, setLocalValue] = useState('');
  const value = draftKey ? draft : localValue;
  const setValue = (v: string | ((prev: string) => string)) => {
    if (draftKey) {
      const next = typeof v === 'function' ? v(draft) : v;
      setDraft(draftKey, next);
    } else {
      setLocalValue((prev) => (typeof v === 'function' ? v(prev) : v));
    }
  };
  const contacts = useStore((s) => s.contacts);
  // The cap is the per-packet byte budget for this conversation (issue #71). A
  // channel post spends "<our node name>: " of it, so it follows the self name.
  const ownerName = useStore((s) => s.owner?.name ?? null);
  const budget = messageTextBudget(draftKey ?? '', ownerName);
  const mentions = mentionedNames(value);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Byte cap plumbing. While an IME (or the emoji picker) is composing, the
  // field holds uncommitted text that mustn't be cut mid-candidate, so edits
  // pass through and the cap is applied to the whole composition when it
  // commits, measured against the value from before it started.
  const composeBase = useRef<string | null>(null);
  // Caret to restore after a clamped edit: React rewriting the controlled
  // value would otherwise throw it to the end.
  const pendingCaret = useRef<number | null>(null);
  const applyEdit = (prev: string, next: string) => {
    const capped = capEditToBytes(prev, next, budget);
    pendingCaret.current = capped.caret;
    setValue(capped.value);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: value is the trigger; the caret is restored once the clamped value is in the DOM
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null) return;
    pendingCaret.current = null;
    textareaRef.current?.setSelectionRange(caret, caret);
  }, [value]);
  // `/` macro picker. Open while the draft starts with a slash, until dismissed
  // with Escape or a macro is chosen.
  const macroRef = useRef<ComposerMacroPopoverHandle>(null);
  const [macroDismissed, setMacroDismissed] = useState(false);
  const showMacros = !!client && value.startsWith('/') && !macroDismissed;
  // Re-arm the picker once the draft no longer starts with a slash.
  useEffect(() => {
    if (!value.startsWith('/')) setMacroDismissed(false);
  }, [value]);

  useImperativeHandle(ref, () => {
    const insertAtCaret = (token: string) => {
      const ta = textareaRef.current;
      setValue((prev) => {
        const start = ta?.selectionStart ?? prev.length;
        const end = ta?.selectionEnd ?? prev.length;
        const needsLeadingSpace = start > 0 && !/\s$/.test(prev.slice(0, start));
        const insertion = (needsLeadingSpace ? ' ' : '') + token;
        const next = prev.slice(0, start) + insertion + prev.slice(end);
        // Move caret to just after inserted token on the next frame, once
        // React has flushed the controlled-value update into the textarea.
        requestAnimationFrame(() => {
          const node = textareaRef.current;
          if (!node) return;
          const caret = start + insertion.length;
          node.focus();
          node.setSelectionRange(caret, caret);
        });
        return next;
      });
    };
    return {
      insertMention: (name: string) => insertAtCaret(`@[${name}] `),
      insertReaction: (name: string, content: string) => insertAtCaret(`@[${name}] ${content} `),
    };
  });
  // Focus the field on navigate. Keyed on draftKey so switching between
  // conversations (which re-renders rather than remounts this component)
  // still re-focuses. Skipped while disabled — nothing to type into.
  // biome-ignore lint/correctness/useExhaustiveDependencies: draftKey is the conversation-change trigger, not read inside the effect
  useEffect(() => {
    if (autoFocus && !disabled) textareaRef.current?.focus();
  }, [autoFocus, disabled, draftKey]);

  const trimmed = value.trim();
  // UTF-8 bytes of what would be sent: the firmware's limit is bytes, not
  // characters, so accents, CJK and emoji count for 2-4 each.
  const count = utf8ByteLength(trimmed);
  const airtime = loraAirtimeMs(count + 32 /* rough wrapper overhead */, radioSettings);
  const atLimit = count >= budget;
  const nearLimit = !atLimit && count >= budget - WARN_REMAINING;
  // Typing and pasting are capped, but a macro expansion, an inserted mention
  // or a draft saved under a longer budget can still put the text over. Such
  // text can't go out in one packet, so it can't be sent until it's shortened.
  const overBudget = count > budget;
  // A DM with a control character (a pasted ANSI escape, say) is dropped
  // unanswered by a firmware ≥ v1.19 recipient, and refused before sending.
  const refusedReason = refusedTextReason(draftKey ?? '', trimmed);
  const blocked = overBudget || refusedReason !== null;

  const submit = async () => {
    if (!trimmed || blocked || sending || disabled) return;
    setSending(true);
    try {
      await onSend(trimmed);
      setValue('');
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // The `/` macro picker grabs navigation keys while it's open.
    if (showMacros && (macroRef.current?.count ?? 0) > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        macroRef.current?.move(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        macroRef.current?.move(-1);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        macroRef.current?.choose();
        return;
      }
    }
    if (showMacros && e.key === 'Escape') {
      e.preventDefault();
      setMacroDismissed(true);
      return;
    }
    // The macOS emoji/character picker (⌃⌘Space) and IMEs confirm a candidate
    // with Return while the field is mid-composition. The browser flags that
    // keydown via isComposing (keyCode 229 where isComposing is unreliable);
    // pass it through so a composing Return inserts the emoji instead of
    // leaking out as our send shortcut and firing the draft. See NOTES.md.
    const sendCombo = shouldSendOnKey(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        isComposing: e.nativeEvent.isComposing || e.keyCode === 229,
      },
      returnToSend,
    );
    if (sendCombo) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="flex shrink-0 flex-col gap-1 border-t border-cs-border bg-cs-bg-2 px-3 py-2">
      {mentions.length > 0 && (
        <div data-testid="composer-mentions" className="mb-1 flex flex-wrap items-center gap-1">
          {mentions.map((name) => (
            <span
              key={name}
              className={cn(
                'rounded px-1.5 py-0.5 text-[11px]',
                contacts.some((c) => c.name === name)
                  ? 'bg-cs-accent-soft/20 font-medium text-cs-text'
                  : 'bg-cs-bg-3 text-cs-text-dim',
              )}
            >
              @{name}
            </span>
          ))}
        </div>
      )}
      <div className="relative flex items-end gap-2">
        {showMacros && (
          <ComposerMacroPopover
            ref={macroRef}
            query={value.slice(1)}
            targetKey={draftKey}
            onExpand={(text) => {
              setValue(text);
              setMacroDismissed(true);
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            onClose={() => setMacroDismissed(true)}
          />
        )}
        <textarea
          data-testid="message-composer-input"
          ref={textareaRef}
          value={value}
          onChange={(e) => {
            if (composeBase.current !== null) {
              setValue(e.target.value);
              return;
            }
            applyEdit(value, e.target.value);
          }}
          onCompositionStart={() => {
            composeBase.current = value;
          }}
          onCompositionEnd={(e) => {
            const base = composeBase.current ?? value;
            composeBase.current = null;
            applyEdit(base, e.currentTarget.value);
          }}
          // Clicking away is a boundary: persist the draft rather than leaving
          // it in memory until the next navigation or window blur.
          onBlur={() => void flushDrafts()}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          rows={1}
          disabled={disabled}
          className={cn(
            'min-h-[36px] max-h-32 flex-1 resize-none rounded border border-cs-border bg-cs-bg px-2 py-1.5 text-sm text-cs-text outline-none transition-colors',
            'placeholder:text-cs-text-dim focus:border-cs-accent',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
        />
        <button
          data-testid="message-send-button"
          type="button"
          onClick={submit}
          disabled={!trimmed || blocked || sending || disabled}
          aria-label="Send"
          title={returnToSend ? 'Send (Return)' : 'Send (⌘Return)'}
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded border border-cs-border bg-cs-bg text-cs-text-muted transition-colors',
            'hover:border-cs-accent hover:text-cs-accent',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
        >
          {sending ? <LoaderCircle size={14} className="animate-spin" /> : <Send size={14} />}
        </button>
      </div>
      <div className="flex items-center justify-between font-mono text-[10px] text-cs-text-dim">
        <span>
          <span className={cn(atLimit && 'text-cs-danger', nearLimit && 'text-cs-warn')}>
            {count}/{budget}
          </span>{' '}
          bytes
          {overBudget && <span className="text-cs-danger"> · too long for one packet</span>}
          {refusedReason && <span className="text-cs-danger"> · {refusedReason}</span>}
          {airtime > 0 && count > 0 && ` · ~${airtime.toFixed(0)} ms airtime`}
        </span>
        <span>{returnToSend ? '↩ send · ⇧↩ newline' : '⌘↩ send · ↩ newline'}</span>
      </div>
    </div>
  );
});
