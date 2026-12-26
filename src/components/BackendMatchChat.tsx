import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Lock, MessageSquare, Send } from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import {
  fetchMatchMessages,
  isMatchChatLocked,
  sendMatchMessage,
  subscribeMatchMessages,
  type AppMatch,
  type MatchMessage,
} from '../lib/backend';

/** Merge two message lists by id, oldest first (dedupes RPC result + realtime echo). */
function mergeMessages(prev: MatchMessage[], incoming: MatchMessage[]): MatchMessage[] {
  const map = new Map<string, MatchMessage>();
  for (const message of prev) {
    if (message.id) map.set(message.id, message);
  }
  for (const message of incoming) {
    if (message.id) map.set(message.id, message);
  }
  return Array.from(map.values()).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

function clockTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function roleLabel(role: string): string {
  if (role === 'opponent') return 'Opponent';
  if (role === 'admin') return 'Admin';
  if (role === 'system') return 'System';
  return 'Player';
}

/**
 * Per-match chat backed by the `match_messages` table (RLS: participants only,
 * inserts only through the `send_match_message` RPC, auto-locked on the server
 * once the match is completed/cancelled/voided/expired). New messages arrive
 * over Supabase Realtime.
 */
export function BackendMatchChat({ match }: { match: AppMatch }) {
  const { signedIn, user, openAuth } = useBackend();
  const userId = user?.id ?? '';
  const isParticipant =
    Boolean(userId) &&
    (match.player1_id === userId ||
      match.player2_id === userId ||
      match.teammate1_id === userId ||
      match.teammate2_id === userId);
  const canRead = signedIn && isParticipant;
  const locked = isMatchChatLocked(match.status);

  const [messages, setMessages] = useState<MatchMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const matchId = match.id;

  useEffect(() => {
    if (!canRead) {
      setMessages([]);
      setLoading(false);
      setLoadError(null);
      return undefined;
    }
    let active = true;
    setMessages([]);
    setLoadError(null);
    setSendError(null);
    setLoading(true);
    fetchMatchMessages(matchId)
      .then((list) => {
        if (active) setMessages((prev) => mergeMessages(prev, list));
      })
      .catch((error: unknown) => {
        if (active) setLoadError(errorText(error, 'Could not load match chat.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    const unsubscribe = subscribeMatchMessages(matchId, (message) => {
      if (message.match_id && message.match_id !== matchId) return;
      setMessages((prev) => mergeMessages(prev, [message]));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [matchId, canRead]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const handleSend = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = body.trim();
    if (!text || sending || locked) return;
    setSending(true);
    setSendError(null);
    try {
      const message = await sendMatchMessage(matchId, text);
      setMessages((prev) => mergeMessages(prev, [message]));
      setBody('');
    } catch (error) {
      setSendError(errorText(error, 'Message was not sent. Try again.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="be-chat" aria-label="Match chat">
      <div className="be-chat-head">
        <h3>
          <MessageSquare size={15} /> Match Chat
        </h3>
        <span className="be-chat-hint">Live · Supabase</span>
      </div>

      {!signedIn && (
        <div className="be-chat-note">
          <p>Sign in to chat with your opponent.</p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => openAuth('signin')}>
            Sign in
          </button>
        </div>
      )}

      {signedIn && !isParticipant && (
        <div className="be-chat-note">
          <Lock size={14} />
          <p>Match chat is visible to the two players only.</p>
        </div>
      )}

      {canRead && (
        <>
          <div className="be-chat-list" ref={listRef} role="log" aria-live="polite" aria-label="Match messages">
            {loading && messages.length === 0 && <p className="be-chat-empty">Loading messages…</p>}
            {!loading && !loadError && messages.length === 0 && (
              <p className="be-chat-empty">No messages yet. Say gl hf.</p>
            )}
            {loadError && messages.length === 0 && (
              <p className="field-hint danger" role="alert">
                {loadError}
              </p>
            )}
            {messages.map((message) => {
              const isSystem = message.kind === 'system';
              const isSelf = !isSystem && Boolean(userId) && message.sender_id === userId;
              return (
                <div
                  key={message.id}
                  className={`be-chat-msg${isSelf ? ' is-self' : ''}${isSystem ? ' is-system' : ''}`}
                >
                  {isSystem ? (
                    <div className="be-chat-body">{message.body}</div>
                  ) : (
                    <>
                      <div className="be-chat-meta">
                        <span className="be-chat-sender">{isSelf ? 'You' : message.sender_name}</span>
                        <span className="be-chat-role">{roleLabel(message.sender_role)}</span>
                        <time dateTime={message.created_at}>{clockTime(message.created_at)}</time>
                      </div>
                      <div className="be-chat-body">{message.body}</div>
                    </>
                  )}
                </div>
              );
            })}
          </div>

          {locked ? (
            <div className="be-chat-locked" role="status">
              <Lock size={14} />
              <span>Chat is locked — this match is finished.</span>
            </div>
          ) : (
            <form className="be-chat-form" onSubmit={handleSend}>
              {sendError && (
                <p className="field-hint danger" role="alert">
                  {sendError}
                </p>
              )}
              <div className="be-chat-input-row">
                <input
                  className="field-input be-chat-input"
                  type="text"
                  maxLength={600}
                  placeholder="Send a message to your opponent…"
                  value={body}
                  onChange={(event) => {
                    setBody(event.target.value);
                    if (sendError) setSendError(null);
                  }}
                  aria-label="Match chat message"
                  disabled={sending}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm be-chat-send"
                  disabled={sending || body.trim().length === 0}
                >
                  <Send size={14} /> {sending ? 'Sending…' : 'Send'}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
