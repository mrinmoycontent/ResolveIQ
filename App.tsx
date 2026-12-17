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

.demo-banner {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  padding: 14px 16px;
  margin: 0 0 20px;
  background: #fff8e8;
  border: 1px solid #f0dfb8;
  border-radius: 12px;
  color: #765318;
  font-size: 12px;
  line-height: 1.6;
