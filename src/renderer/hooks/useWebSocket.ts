import { useEffect, useRef } from 'react';
import type { WsClientMessage, WsMessage } from '../../shared/types';
import { log } from '../lib/logger';

/** Sends one message to main on the socket that just opened. A no-op once
 *  that socket is no longer open, so a stale sender can't write to a
 *  reconnected one. */
export type WsSend = (msg: WsClientMessage) => void;

interface UseWebSocketArgs {
  url: string | null;
  onMessage: (msg: WsMessage) => void;
  /** Each open, with a sender bound to that socket. */
  onOpen?: (send: WsSend) => void;
  onClose?: () => void;
}

export function useWebSocket({ url, onMessage, onOpen, onClose }: UseWebSocketArgs) {
  const onMessageRef = useRef(onMessage);
  const onOpenRef = useRef(onOpen);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onMessageRef.current = onMessage;
    onOpenRef.current = onOpen;
    onCloseRef.current = onClose;
  }, [onMessage, onOpen, onClose]);

  useEffect(() => {
    if (!url) return;
    let backoffMs = 500;
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.addEventListener('open', () => {
        backoffMs = 500;
        onOpenRef.current?.((msg) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
        });
      });
      ws.addEventListener('message', (ev) => {
        let parsed: WsMessage;
        try {
          parsed = JSON.parse(ev.data as string) as WsMessage;
        } catch (err) {
          log.warn('ws: dropped malformed message', err);
          return;
        }
        // Dispatch outside the parse try: a handler that throws (a store
        // action, the menu handler, notify) is a bug, not malformed input, and
        // used to be swallowed by the same bare catch without a trace.
        try {
          onMessageRef.current(parsed);
        } catch (err) {
          // `parsed` is only asserted to be a WsMessage: a `null` frame would
          // make `parsed.type` throw here and escape the listener.
          log.error('ws: handler failed', (parsed as { type?: unknown } | null)?.type, err);
        }
      });
      ws.addEventListener('close', () => {
        onCloseRef.current?.();
        if (stopped) return;
        reconnectTimer = window.setTimeout(connect, backoffMs);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      });
      ws.addEventListener('error', () => {
        ws.close();
      });
    };

    connect();

    return () => {
      stopped = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [url]);
}
