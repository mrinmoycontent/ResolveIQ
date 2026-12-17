import { useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  Bot,
  Send,
  ShieldCheck,
  MessageSquare,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Plus,
  PackageSearch,
  User,
  Trash2,
} from "lucide-react";

type Result = {
  intent: string;
  urgency: "Low" | "Medium" | "High";
  humanReviewRequired: boolean;
  confidence: number;
  orderNumber: string | null;
  orderFound: boolean | null;
  response: string;
  reason: string;
  order: null | Record<string, string | null>;
  conversationId: string;
  ticketId: string;
  status: string;
};

type ApiResponse = Partial<Result> & {
  error?: string;
};

type StoredMessage = {
  role: "user" | "assistant";
  content: string;
  intent?: string;
  orderNumber?: string | null;
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  time: string;
  result?: Result;
  failed?: boolean;
};

const STORAGE_KEY = "resolveiq_active_conversation";

function newConversationId(): string {
  return crypto.randomUUID();
}

// Remove Markdown decoration from displayed messages.
// For example, **Delivered** becomes Delivered.
function cleanDisplayText(value: string): string {
  return value
    .replace(/\*\*(.*?)\*\*/gs, "$1")
    .replace(/__(.*?)__/gs, "$1")
    .replace(/~~(.*?)~~/gs, "$1")
    .trim();
}

function formatTime(): string {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

const styles = `
* { box-sizing: border-box; }

.chat-shell {
  max-width: 1050px;
  margin: 0 auto;
  padding: 24px 18px;
  color: #202938;
}

.demo-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.62);
}

.demo-modal {
  width: min(100%, 460px);
  padding: 28px;
  border: 1px solid #f0dfb8;
  border-radius: 18px;
  background: #ffffff;
  color: #263445;
  text-align: center;
  box-shadow: 0 24px 80px rgba(15, 23, 42, 0.28);
}

.demo-modal-icon {
  width: 48px;
  height: 48px;
  display: grid;
  place-items: center;
  margin: 0 auto 14px;
  border-radius: 14px;
  background: #fff4d9;
  color: #946313;
}

.demo-modal h2 {
  margin: 0 0 10px;
  color: #263445;
  font-size: 20px;
  line-height: 1.3;
}

.demo-modal p {
  margin: 0 0 18px;
  color: #64748b;
  font-size: 13px;
  line-height: 1.65;
}

.demo-modal-label {
  display: inline-block;
  margin-bottom: 10px;
  padding: 5px 9px;
  border-radius: 999px;
  background: #fff4d9;
  color: #80530e;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .7px;
}

.demo-modal-button {
  width: 100%;
  min-height: 44px;
  border: 0;
  border-radius: 10px;
  background: #315ed5;
  color: white;
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
}

.demo-modal-button:hover {
  background: #244bb3;
}

@media (max-width: 480px) {
  .demo-modal { padding: 23px 19px; }
  .demo-modal h2 { font-size: 18px; }
}

.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  background: white;
  border: 1px solid #e8edf3;
  border-radius: 14px;
  margin-bottom: 24px;
}

.chat-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.chat-brand-icon {
  width: 43px;
  height: 43px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: #eaf1ff;
  color: #315ed5;
}

.chat-brand strong {
  display: block;
  font-size: 16px;
}

.chat-brand small {
  color: #778397;
  font-size: 12px;
}

.chat-online {
  display: flex;
  align-items: center;
  gap: 7px;
  color: #17834e;
  font-size: 12px;
  font-weight: 600;
}

.chat-online i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #21b46d;
}

.chat-intro {
  margin-bottom: 22px;
}

.chat-intro .eyebrow {
  color: #64748b;
  font-size: 11px;
  letter-spacing: 1.5px;
  font-weight: 700;
}

.chat-intro h1 {
  font-size: clamp(25px, 4vw, 34px);
  margin: 9px 0;
  letter-spacing: -1px;
}

.chat-intro p {
  color: #718096;
  font-size: 14px;
  margin: 0;
  line-height: 1.6;
}

.chat-card {
  background: white;
  border: 1px solid #e5eaf1;
  border-radius: 16px;
  overflow: hidden;
  box-shadow: 0 6px 25px rgba(30, 50, 80, 0.045);
}

.chat-card-head {
  padding: 15px 19px;
  border-bottom: 1px solid #edf0f5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.chat-card-title {
  display: flex;
  gap: 10px;
  align-items: center;
}

.chat-card-title strong {
  font-size: 14px;
}

.chat-card-title small {
  display: block;
  color: #8a96a7;
  font-size: 11px;
  margin-top: 3px;
}

.chat-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.chat-action-button {
  background: white;
  border: 1px solid #dce3ec;
  color: #526176;
  border-radius: 8px;
  padding: 8px 11px;
  display: flex;
  gap: 6px;
  align-items: center;
  cursor: pointer;
  font-size: 12px;
}

.chat-action-button:hover:not(:disabled) {
  background: #f5f7fa;
}

.chat-action-button:disabled {
  opacity: .45;
  cursor: not-allowed;
}

.chat-action-button.clear {
  color: #a34a4a;
  border-color: #eadada;
}

.chat-action-button.clear:hover:not(:disabled) {
  background: #fff5f5;
}

.chat-messages {
  min-height: 330px;
  max-height: 510px;
  overflow-y: auto;
  padding: 22px 18px;
  display: flex;
  flex-direction: column;
  gap: 17px;
  background: #fafbfd;
}

.chat-empty {
  min-height: 280px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 10px;
  color: #718096;
}

.chat-empty-icon {
  width: 54px;
  height: 54px;
  border-radius: 16px;
  background: #eaf1ff;
  color: #3965d8;
  display: grid;
  place-items: center;
}

.chat-empty strong {
  color: #334155;
  font-size: 15px;
}

.chat-empty span {
  max-width: 300px;
  font-size: 12px;
  line-height: 1.6;
}

.chat-line {
  width: 100%;
  display: flex;
  gap: 9px;
  align-items: flex-start;
}

.chat-line.user {
  justify-content: flex-end;
}

.chat-avatar {
  flex: 0 0 31px;
  width: 31px;
  height: 31px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  color: #315ed5;
  background: #eaf1ff;
}

.chat-line.user .chat-avatar {
  order: 2;
  background: #e5f4ec;
  color: #23804c;
}

.chat-content {
  max-width: min(80%, 650px);
}

.chat-bubble {
  padding: 12px 15px;
  border-radius: 13px;
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.chat-line.assistant .chat-bubble {
  background: white;
  border: 1px solid #e7ebf1;
  border-top-left-radius: 4px;
  color: #334155;
}

.chat-line.user .chat-bubble {
  background: #e7f5ed;
  border: 1px solid #d7eee1;
  border-top-right-radius: 4px;
  color: #245b3e;
}

.chat-time {
  color: #99a3b1;
  font-size: 10px;
  margin-top: 5px;
  padding: 0 3px;
}

.chat-line.user .chat-time {
  text-align: right;
}

.chat-meta {
  margin-top: 9px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chat-chip {
  padding: 5px 8px;
  border-radius: 6px;
  background: #edf2f8;
  color: #53647a;
  font-size: 10px;
  font-weight: 600;
}

.chat-chip.warning {
  background: #fff0dc;
  color: #9a5a13;
}

.chat-chip.success {
  background: #e3f4e9;
  color: #197747;
}

.chat-details {
  margin-top: 8px;
  padding: 10px 12px;
  background: #f4f7fb;
  border-radius: 9px;
  font-size: 11px;
  color: #58677d;
  line-height: 1.7;
}

.chat-error {
  margin: 12px 18px 0;
  padding: 11px;
  background: #fff1f0;
  color: #ad3737;
  border-radius: 8px;
  font-size: 12px;
  display: flex;
  gap: 8px;
  align-items: center;
}

.chat-typing {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  color: #8490a0;
  font-size: 12px;
}

.chat-composer {
  padding: 14px 17px;
  border-top: 1px solid #edf0f5;
  display: flex;
  gap: 10px;
  align-items: flex-end;
  background: white;
}

.chat-input {
  flex: 1;
  min-width: 0;
  resize: vertical;
  min-height: 48px;
  max-height: 130px;
  padding: 13px 14px;
  border: 1px solid #dce3ec;
  border-radius: 11px;
  background: #fafbfd;
  color: #263445;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
  outline: none;
}

.chat-input:focus {
  border-color: #7d9be5;
  box-shadow: 0 0 0 3px rgba(49,94,213,.08);
}

.chat-input:disabled {
  opacity: .65;
}

.chat-send {
  width: 48px;
  height: 48px;
  flex: 0 0 48px;
  display: grid;
  place-items: center;
  background: #315ed5;
  color: white;
  border: 0;
  border-radius: 11px;
  cursor: pointer;
}

.chat-send:disabled {
  opacity: .45;
  cursor: not-allowed;
}

.chat-send:hover:not(:disabled) {
  background: #244bb3;
}

.chat-footer {
  padding: 0 18px 14px;
  background: white;
  color: #9aa4b1;
  font-size: 10px;
  display: flex;
  justify-content: space-between;
  gap: 10px;
}

.chat-spinner {
  animation: chat-spin 1s linear infinite;
}

@keyframes chat-spin {
  to { transform: rotate(360deg); }
}

@media(max-width:600px) {
  .chat-shell { padding: 12px 9px; }
  .chat-header { padding: 11px; }
  .chat-messages { padding: 16px 10px; max-height: 58vh; }
  .chat-content { max-width: 86%; }
  .chat-card-head { padding: 12px; }
  .chat-head-actions { gap: 5px; }
  .chat-action-button { padding: 7px; font-size: 11px; }
  .chat-composer { padding: 10px; }
}
`;

export default function App() {
  const [conversationId, setConversationId] = useState<string>(() => {
    try {
      return (
        localStorage.getItem(STORAGE_KEY) ||
        newConversationId()
      );
    } catch {
      return newConversationId();
    }
  });

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [error, setError] = useState("");
  const [showDemoNotice, setShowDemoNotice] = useState<boolean>(() => {
    try {
      return localStorage.getItem("resolveiq_demo_notice_acknowledged") !== "true";
    } catch {
      return true;
    }
  });

  function closeDemoNotice() {
    try {
      localStorage.setItem("resolveiq_demo_notice_acknowledged", "true");
    } catch {
      // The notice can still be dismissed if local storage is unavailable.
    }
    setShowDemoNotice(false);
  }

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, conversationId);
    } catch {
      // The active conversation still works without local storage.
    }
  }, [conversationId]);

  // Restore the current conversation from D1.
  useEffect(() => {
    let active = true;

    async function loadHistory() {
      setLoadingHistory(true);
      setError("");

      try {
        const response = await fetch(
          `/api/history?conversationId=${encodeURIComponent(conversationId)}`
        );

        if (!response.ok) {
          throw new Error("Unable to load previous conversation.");
        }

        const data = (await response.json()) as {
          messages?: StoredMessage[];
        };

        if (!active) return;

        const restored: ChatMessage[] = (data.messages ?? [])
          .filter(
            (item) =>
              (item.role === "user" || item.role === "assistant") &&
              typeof item.content === "string"
          )
          .map((item, index) => ({
            id: `${conversationId}-${index}`,
            role: item.role,
            content: item.content,
            time: "",
          }));

        setMessages(restored);
      } catch (e) {
        if (active) {
          setError(
            e instanceof Error
              ? e.message
              : "Unable to restore conversation."
          );
        }
      } finally {
        if (active) setLoadingHistory(false);
      }
    }

    void loadHistory();

    return () => {
      active = false;
    };
  }, [conversationId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [messages, busy]);

  async function sendMessage() {
    const submitted = draft.trim();

    if (!submitted || busy || loadingHistory) return;

    const userMessage: ChatMessage = {
      id: newConversationId(),
      role: "user",
      content: submitted,
      time: formatTime(),
    };

    // Clear the input only. Keep the same conversation ID and chat.
    setMessages((current) => [...current, userMessage]);
    setDraft("");
    setError("");
    setBusy(true);

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: submitted,
          conversationId,
          customerKey: conversationId,
        }),
      });

      const data = (await response.json()) as ApiResponse;

      if (!response.ok) {
        throw new Error(
          data.error || "Unable to analyze the message."
        );
      }

      if (!data.response) {
        throw new Error("The assistant returned an empty response.");
      }

      const result = data as Result;

      const assistantMessage: ChatMessage = {
        id: newConversationId(),
        role: "assistant",
        content: cleanDisplayText(result.response),
        time: formatTime(),
        result,
      };

      setMessages((current) => [...current, assistantMessage]);
    } catch (e) {
      const errorMessage =
        e instanceof Error
          ? e.message
          : "Unable to send the message right now.";

      setError(errorMessage);

      setMessages((current) => [
        ...current,
        {
          id: newConversationId(),
          role: "assistant",
          content:
            "I could not process that message right now. Please try sending it again.",
          time: formatTime(),
          failed: true,
        },
      ]);
    } finally {
      setBusy(false);
      textareaRef.current?.focus();
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  }

  // Clear is optional. It starts a fresh conversation but does not
  // erase the old D1 conversation record.
  function clearConversation() {
    if (busy) return;

    setDraft("");
    setMessages([]);
    setError("");
    setConversationId(newConversationId());
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void sendMessage();
  }

  return (
    <>
      <style>{styles}</style>

      <main className="chat-shell">
        {showDemoNotice && (
          <div className="demo-modal-backdrop">
            <section
              className="demo-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="resolveiq-demo-title"
            >
              <div className="demo-modal-icon">
                <ShieldCheck size={24} />
              </div>
              <div className="demo-modal-label">DEMO VERSION | PORTFOLIO PROJECT</div>
              <h2 id="resolveiq-demo-title">Welcome to ResolveIQ</h2>
              <p>
                This is a portfolio demonstration, not a live business or production
                customer-support service. It uses sample order records and Meta's
                WhatsApp test environment. No real customer orders are processed.
              </p>
              <button
                className="demo-modal-button"
                type="button"
                onClick={closeDemoNotice}
              >
                Continue to Demo
              </button>
            </section>
          </div>
        )}

        <header className="chat-header">
          <div className="chat-brand">
            <div className="chat-brand-icon">
              <Bot size={23} />
            </div>
            <div>
              <strong>ResolveIQ</strong>
              <small>AI Customer Support Assistant</small>
            </div>
          </div>

          <div className="chat-online">
            <i />
            System ready
          </div>
        </header>

        <section className="chat-intro">
          <div className="eyebrow">CUSTOMER SUPPORT WORKSPACE</div>
          <h1>
            How can we <span style={{ color: "#315ed5" }}>help today?</span>
          </h1>
          <p>
            Continue your conversation naturally. ResolveIQ remembers
            the context of this chat and uses available order records
            to assist you.
          </p>
        </section>

        <section className="chat-card">
          <div className="chat-card-head">
            <div className="chat-card-title">
              <MessageSquare size={19} color="#315ed5" />
              <div>
                <strong>Conversation</strong>
                <small>
                  {messages.length === 0
                    ? "Start a new support conversation"
                    : `${messages.filter((m) => m.role === "user").length} messages sent`}
                </small>
              </div>
            </div>

            <div className="chat-head-actions">
              <button
                className="chat-action-button clear"
                onClick={clearConversation}
                disabled={busy || loadingHistory || messages.length === 0}
                type="button"
                title="Clear current conversation"
              >
                <Trash2 size={14} />
                Clear
              </button>

              <button
                className="chat-action-button"
                onClick={clearConversation}
                disabled={busy || loadingHistory}
                type="button"
                title="Start a new conversation"
              >
                <Plus size={14} />
                New chat
              </button>
            </div>
          </div>

          <div className="chat-messages">
            {loadingHistory ? (
              <div className="chat-empty">
                <Loader2 size={24} className="chat-spinner" />
                <strong>Loading conversation...</strong>
              </div>
            ) : messages.length === 0 ? (
              <div className="chat-empty">
                <div className="chat-empty-icon">
                  <Bot size={26} />
                </div>
                <strong>Welcome to ResolveIQ</strong>
                <span>
                  Send your first customer support message.
                  You can continue chatting without clearing or restarting.
                </span>
              </div>
            ) : (
              messages.map((message) => (
                <div
                  key={message.id}
                  className={`chat-line ${message.role}`}
                >
                  <div className="chat-avatar">
                    {message.role === "assistant" ? (
                      <Bot size={17} />
                    ) : (
                      <User size={17} />
                    )}
                  </div>

                  <div className="chat-content">
                    <div className="chat-bubble">
                      {cleanDisplayText(message.content)}
                    </div>

                    {message.time && (
                      <div className="chat-time">{message.time}</div>
                    )}

                    {message.failed && (
                      <div className="chat-meta">
                        <span className="chat-chip warning">
                          Response failed
                        </span>
                      </div>
                    )}

                    {message.result && (
                      <>
                        <div className="chat-meta">
                          <span className="chat-chip">
                            {message.result.intent}
                          </span>

                          <span
                            className={`chat-chip ${
                              message.result.urgency === "High"
                                ? "warning"
                                : ""
                            }`}
                          >
                            {message.result.urgency} urgency
                          </span>

                          <span
                            className={`chat-chip ${
                              message.result.humanReviewRequired
                                ? "warning"
                                : "success"
                            }`}
                          >
                            {message.result.humanReviewRequired
                              ? "Human review required"
                              : "AI handled"}
                          </span>
                        </div>

                        {message.result.order && (
                          <div className="chat-details">
                            <b>
                              <PackageSearch
                                size={12}
                                style={{
                                  display: "inline",
                                  marginRight: 5,
                                }}
                              />
                              Order details
                            </b>
                            <br />
                            Order: {message.result.order.order_number}
                            <br />
                            Product: {message.result.order.product}
                            <br />
                            Status: {message.result.order.order_status}
                            <br />
                            Payment: {message.result.order.payment_status}
                            <br />
                            Refund: {message.result.order.refund_status}
                            <br />
                            Tracking: {message.result.order.tracking_number}
                          </div>
                        )}

                        {message.result.humanReviewRequired && (
                          <div className="chat-meta">
                            <span className="chat-chip warning">
                              <ShieldCheck
                                size={11}
                                style={{
                                  display: "inline",
                                  marginRight: 3,
                                }}
                              />
                              Ticket: Review Pending
                            </span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))
            )}

            {busy && (
              <div className="chat-typing">
                <Loader2 size={15} className="chat-spinner" />
                ResolveIQ is preparing a response...
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {error && (
            <div className="chat-error">
              <AlertTriangle size={16} />
              {error}
            </div>
          )}

          <form className="chat-composer" onSubmit={handleSubmit}>
            <textarea
              ref={textareaRef}
              className="chat-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                loadingHistory
                  ? "Loading conversation..."
                  : "Type your message here... (Enter to send)"
              }
              disabled={busy || loadingHistory}
              rows={1}
              maxLength={5000}
            />

            <button
              className="chat-send"
              type="submit"
              aria-label="Send message"
              disabled={!draft.trim() || busy || loadingHistory}
            >
              {busy ? (
                <Loader2 size={19} className="chat-spinner" />
              ) : (
                <Send size={19} />
              )}
            </button>
          </form>

          <div className="chat-footer">
            <span>Shift + Enter for a new line</span>
            <span>{draft.length}/5000</span>
          </div>
        </section>

        <footer
          style={{
            textAlign: "center",
            marginTop: 18,
            fontSize: 11,
            color: "#97a1af",
            lineHeight: 1.7,
          }}
        >
          <strong style={{ color: "#80530e" }}>DEMO VERSION — NOT A LIVE BUSINESS</strong>
          <br />
          Portfolio demonstration using sample order records and Meta's WhatsApp
          test environment. No real customer orders are processed.
          <br />
          ResolveIQ · Human approval required for sensitive cases
          <br />
          <ShieldCheck
            size={12}
            style={{ display: "inline", marginRight: 4 }}
          />
          Dashboard messages are not sent to WhatsApp.
          <CheckCircle2
            size={12}
            style={{
              display: "inline",
              marginLeft: 7,
              marginRight: 4,
            }}
          />
          Conversation history is retained in D1.
        </footer>
      </main>
    </>
  );
}
