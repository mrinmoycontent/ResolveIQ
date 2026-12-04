import type { Env, Order, Analysis } from "./types";

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  intent?: string;
  orderNumber?: string | null;
  providerMessageId?: string;
  webhookReplySent?: boolean;
};

type WhatsAppBindings = {
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
};

type WhatsAppIncomingMessage = {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
};

type WhatsAppWebhookPayload = {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      value?: {
        metadata?: {
          phone_number_id?: string;
        };
        messages?: WhatsAppIncomingMessage[];
        statuses?: unknown[];
      };
    }>;
  }>;
};

const WHATSAPP_GRAPH_VERSION = "v27.0";

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

/* =====================================================
   ORDER NUMBER AND INTENT DETECTION
===================================================== */

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");
}

function extractOrderNumber(
  message: string,
  previous?: string | null
): string | null {
  const normalized = normalizeText(message);

  const match = normalized
    .toUpperCase()
    .match(/(?:^|[^A-Z0-9])ORD\s*-\s*(\d{3,})(?!\d)/);

  if (match?.[1]) {
    return `ORD-${match[1]}`;
  }

  if (previous) {
    const previousMatch = normalizeText(previous)
      .toUpperCase()
      .match(/ORD\s*-\s*(\d{3,})/);

    if (previousMatch?.[1]) {
      return `ORD-${previousMatch[1]}`;
    }
  }

  return null;
}

function detectDirectIntent(message: string): string {
  const m = message.toLowerCase();

  if (
    /charged twice|duplicate charge|double charge|charged two times|paid twice|payment dispute/.test(
      m
    )
  ) {
    return "Payment Issue";
  }

  if (
    /return|replacement|wrong product|wrong item|damaged|broken|defective|not working/.test(
      m
    )
  ) {
    return "Return/Replacement";
  }

  if (/refund|money back|reimbursement/.test(m)) {
    return "Refund";
  }

  if (
    /where is my order|track|tracking|order status|delivery|delivered|shipment|arrived|arrival|parcel/.test(
      m
    )
  ) {
    return "Order Tracking";
  }

  if (/human|agent|representative|real person|speak to someone/.test(m)) {
    return "Human Support";
  }

  if (/price|feature|product information|product details/.test(m)) {
    return "Product Information";
  }

  return "General FAQ";
}

function getPreviousIntent(history: ChatMessage[]): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];

    if (item.role !== "user") continue;

    if (item.intent && item.intent !== "General FAQ") {
      return item.intent;
    }

    const inferred = detectDirectIntent(item.content);

    if (inferred !== "General FAQ") {
      return inferred;
    }
  }

  return null;
}

function isContextualFollowUp(
  message: string,
  hasNewOrderNumber: boolean
): boolean {
  const m = message.trim().toLowerCase();

  if (hasNewOrderNumber) return true;

  if (m.length > 250) return false;

  return (
    /^(and|also|then|so|but|why|when|where|how|what about|how about|when was|when will|why is|why was|how long|can i|can you|does it|is it|will it|what if|tell me more)\b/.test(
      m
    ) ||
    /\b(it|that order|this order|the order|the refund|the item|the payment|same order|same item)\b/.test(
      m
    )
  );
}

function detectIntent(
  message: string,
  history: ChatMessage[],
  hasNewOrderNumber: boolean
): string {
  const directIntent = detectDirectIntent(message);

  if (directIntent !== "General FAQ") {
    return directIntent;
  }

  if (!isContextualFollowUp(message, hasNewOrderNumber)) {
    return "General FAQ";
  }

  return getPreviousIntent(history) ?? "General FAQ";
}

function urgencyFor(
  message: string,
  intent: string
): "Low" | "Medium" | "High" {
  const m = message.toLowerCase();

  if (
    intent === "Payment Issue" ||
    intent === "Human Support" ||
    /dispute|very late|two weeks|not arrived|serious complaint/.test(m)
  ) {
    return "High";
  }

  if (intent === "Refund" || intent === "Return/Replacement") {
    return "Medium";
  }

  return "Low";
}

function isPastDate(dateValue: string | null | undefined): boolean {
  if (!dateValue || !/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
    return false;
  }

  const today = new Date().toISOString().slice(0, 10);

  return dateValue < today;
}

/* =====================================================
   DATABASE ORDER LOOKUP
===================================================== */

async function getOrder(
  db: D1Database,
  orderNumber: string | null
): Promise<Order | null> {
  if (!orderNumber) return null;

  return db
    .prepare(
      "SELECT * FROM orders WHERE UPPER(TRIM(order_number)) = ? LIMIT 1"
    )
    .bind(orderNumber.trim().toUpperCase())
    .first<Order>();
}

/* =====================================================
   VERIFIED RESPONSE FALLBACKS
===================================================== */

function safeFallback(input: {
  intent: string;
  orderNumber: string | null;
  order: Order | null;
  orderFound: boolean | null;
  deliveryOverdue: boolean;
}): string {
  const order = input.order;
  const orderLabel = input.orderNumber ?? "your order";

  const orderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const paymentStatus = String(order?.payment_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturn =
    Boolean(order) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  if (input.deliveryOverdue && order) {
    return `Your order ${orderLabel} was shipped, but its expected delivery date of ${order.expected_delivery} has passed. We understand your concern. This shipment requires support review so its current status can be verified.`;
  }

  if (
    pendingReturn &&
    ["Return/Replacement", "Refund"].includes(input.intent)
  ) {
    return `Your return request for order ${orderLabel} has been recorded, and the current refund status is Pending. The return procedure has not been verified in the available order record, so please confirm the instructions with support before sending the item back.`;
  }

  if (input.intent === "Payment Issue" && order) {
    const refund = order.refund_status
      ? ` The recorded refund status is ${order.refund_status}.`
      : "";

    return `Our records show a duplicate charge for order ${orderLabel}.${refund} This payment issue requires human review. The available order record does not confirm that an investigation has started or that a refund has been approved.`;
  }

  if (input.intent === "Refund" && order && refundStatus !== "not applicable") {
    return `The recorded refund status for order ${orderLabel} is ${order.refund_status}. The available order record does not confirm refund approval or a processing date.`;
  }

  if (input.intent === "Order Tracking" && order) {
    if (orderStatus === "delivered") {
      const tracking = order.tracking_number
        ? ` The tracking number is ${order.tracking_number}.`
        : "";

      return `Your order ${orderLabel} is marked as Delivered.${tracking} The exact delivery date is not available in the order record.`;
    }

    const tracking = order.tracking_number
      ? ` The tracking number is ${order.tracking_number}.`
      : "";

    const delivery = order.expected_delivery
      ? ` Its recorded expected delivery date is ${order.expected_delivery}.`
      : "";

    return `Your order ${orderLabel} is currently marked as ${order.order_status}.${tracking}${delivery}`;
  }

  if (!input.orderNumber && input.orderFound === null) {
    return "Please share your order number so I can check the available order details.";
  }

  if (input.orderFound === false) {
    return `I could not find order ${orderLabel} in the available records. Please check the order number and try again.`;
  }

  if (order) {
    return `I found order ${orderLabel}. Its recorded status is ${order.order_status}. The available order record does not provide enough verified information to confirm the next step, so this request needs support review.`;
  }

  return "I can help with this request. Please share a little more information so I can assist you.";
}

/* =====================================================
   GROQ RESPONSE GENERATION
===================================================== */

async function groqDraft(
  env: Env,
  input: {
    message: string;
    intent: string;
    urgency: string;
    orderNumber: string | null;
    order: Order | null;
    orderFound: boolean | null;
    deliveryOverdue: boolean;
    history: ChatMessage[];
  }
): Promise<string> {
  const fallback = () => safeFallback(input);

  const orderStatus = String(input.order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const refundStatus = String(input.order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturn =
    Boolean(input.order) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  // Sensitive verified cases use deterministic responses.
  if (
    pendingReturn &&
    ["Return/Replacement", "Refund"].includes(input.intent)
  ) {
    return fallback();
  }

  if (input.intent === "Payment Issue" && input.order) {
    return fallback();
  }

  if (!env.GROQ_API_KEY) {
    return fallback();
  }

  const conversationHistory = input.history.slice(-8).map((item) => ({
    role: item.role,
    content: item.content,
  }));

  const system = `
You are ResolveIQ, an AI-powered e-commerce customer support assistant.

You are participating in an ongoing WhatsApp customer conversation.

CONVERSATION RULES:

1. Treat the supplied previous messages as the customer's conversation history.
2. Understand follow-up questions using the earlier messages.
3. Do not ask for an order number again if a verified order number already exists in the supplied context.
4. If the customer says "it", "that order", "the item" or "the refund", use the conversation context to understand what they mean.
5. Do not repeat the same greeting for every message.
6. Do not restart the conversation when the customer sends another message.
7. If the customer changes topic, respond to the new topic while retaining relevant earlier context.
8. Keep the response natural, friendly and concise.

STRICT INFORMATION RULES:

9. Use only verified information supplied in the order record.
10. Never invent order numbers, payment details, refund statuses, tracking numbers or delivery dates.
11. If orderFound is false, explain that the order could not be found.
12. If orderFound is true, use the verified order information.
13. Never claim a refund has been processed unless the record confirms it.
14. Never claim an agent has been contacted or an investigation has started.
15. Never invent company policies, delivery guarantees or refund timelines.
16. Do not promise future updates.
17. Do not promise refund approval or processing.
18. Never invent return procedures, return addresses or shipping labels.
19. If return instructions are unavailable, ask the customer to confirm them with support before sending the item.
20. If deliveryOverdue is true, explain that the recorded delivery date has passed.
21. Never present an old delivery date as a future date.
22. Use 1-4 short sentences.
23. Do not use email greetings or sign-offs.

The answer is a customer support draft.

Current verified context:
Customer message: ${input.message}
Intent: ${input.intent}
Urgency: ${input.urgency}
Order number: ${input.orderNumber ?? "Not provided"}
Order found: ${input.orderFound === null ? "Not applicable" : input.orderFound}
Delivery overdue: ${input.deliveryOverdue}
Order record: ${JSON.stringify(input.order)}
`;

  const payload = {
    model: "openai/gpt-oss-120b",
    temperature: 0.2,
    max_tokens: 250,
    messages: [
      {
        role: "system" as const,
        content: system,
      },
      ...conversationHistory,
      {
        role: "user" as const,
        content: input.message,
      },
    ],
  };

  try {
    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GROQ_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );

    if (!response.ok) {
      console.error("Groq API error:", response.status, await response.text());
      return fallback();
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string };
      }>;
    };

    const draft = data.choices?.[0]?.message?.content?.trim();

    if (!draft) {
      console.error("Groq returned an empty response.");
      return fallback();
    }

    const incompleteEnding =
      /\b(and|or|but|as|with|to|for|of|the|a|an|we|our|have|has|will|when|once)\s*[,;:]?\s*$/i.test(
        draft
      );

    const unsupportedPromise =
      /\b(we(?:'ll| will) update you|we will keep you updated|as soon as we have|refund will be issued|will have our team review|our team will investigate|investigation has started|process the refund as soon as possible)\b/i.test(
        draft
      );

    if (incompleteEnding || unsupportedPromise) {
      return fallback();
    }

    return draft;
  } catch (error) {
    console.error("Groq request failed:", error);
    return fallback();
  }
}

/* =====================================================
   ANALYZE CUSTOMER MESSAGE
===================================================== */

async function handleAnalyze(
  request: Request,
  env: Env
): Promise<Response> {
  let body: {
    message?: string;
    conversationId?: string;
    customerKey?: string;
    providerMessageId?: string;
  };

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON request." }, 400);
  }

  const message = String(body.message ?? "").trim();

  if (!message) {
    return json({ error: "Enter a customer message." }, 400);
  }

  if (message.length > 5000) {
    return json(
      { error: "Message is too long. Maximum 5,000 characters." },
      400
    );
  }

  const conversationId =
    String(body.conversationId ?? "").trim() || crypto.randomUUID();

  const customerKey =
    String(body.customerKey ?? conversationId).trim() || conversationId;

  const existing = await env.DB.prepare(
    `SELECT messages_json, last_order_number
     FROM conversations
     WHERE id = ?`
  )
    .bind(conversationId)
    .first<{
      messages_json: string;
      last_order_number: string | null;
    }>();

  let history: ChatMessage[] = [];

  try {
    history = existing?.messages_json
      ? (JSON.parse(existing.messages_json) as ChatMessage[])
      : [];
  } catch {
    history = [];
  }

  const newOrderNumber = extractOrderNumber(message);
  const orderNumber =
    newOrderNumber ??
    extractOrderNumber("", existing?.last_order_number);

  const intent = detectIntent(
    message,
    history,
    Boolean(newOrderNumber)
  );

  const orderRequired = [
    "Order Tracking",
    "Payment Issue",
    "Refund",
    "Return/Replacement",
  ].includes(intent);

  const order = orderRequired
    ? await getOrder(env.DB, orderNumber)
    : null;

  const orderFound =
    !orderRequired
      ? null
      : orderNumber
        ? Boolean(order)
        : null;

  const orderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const deliveryOverdue = Boolean(
    order &&
      orderStatus !== "delivered" &&
      orderStatus !== "cancelled" &&
      isPastDate(order.expected_delivery)
  );

  const urgency: "Low" | "Medium" | "High" = deliveryOverdue
    ? "High"
    : urgencyFor(message, intent);

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnNeedsReview =
    ["Return/Replacement", "Refund"].includes(intent) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  const humanReviewRequired =
    ["Payment Issue", "Human Support"].includes(intent) ||
    deliveryOverdue ||
    pendingReturnNeedsReview ||
    (intent === "Refund" &&
      /not arrived|overdue|late|two weeks|dispute/i.test(message));

  const responseText = await groqDraft(env, {
    message,
    intent,
    urgency,
    orderNumber: orderRequired ? orderNumber : null,
    order,
    orderFound,
    deliveryOverdue,
    history,
  });

  // Store the current message with its detected intent and order context.
  const userMessage: ChatMessage = {
    role: "user",
    content: message,
    intent,
    orderNumber: orderRequired ? orderNumber : null,
    ...(body.providerMessageId
      ? {
          providerMessageId: body.providerMessageId,
          webhookReplySent: false,
        }
      : {}),
  };

  const assistantMessage: ChatMessage = {
    role: "assistant",
    content: responseText,
    intent,
    orderNumber: orderRequired ? orderNumber : null,
  };

  // Keep a rolling conversation history.
  const updatedHistory: ChatMessage[] = [
    ...history,
    userMessage,
    assistantMessage,
  ].slice(-24);

  await env.DB.prepare(
    `INSERT INTO conversations
      (id, customer_key, messages_json, last_order_number, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET
       messages_json = excluded.messages_json,
       last_order_number = excluded.last_order_number,
       updated_at = CURRENT_TIMESTAMP`
  )
    .bind(
      conversationId,
      customerKey,
      JSON.stringify(updatedHistory),
      orderRequired
        ? orderNumber
        : existing?.last_order_number ?? null
    )
    .run();

  // Create one ticket for each customer inquiry.
  const ticketId = crypto.randomUUID();

  await env.DB.prepare(
    `INSERT INTO tickets
      (
        id,
        customer_message,
        intent,
        urgency,
        human_review_required,
        order_number,
        order_found,
        response,
        status
      )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      ticketId,
      message,
      intent,
      urgency,
      humanReviewRequired ? 1 : 0,
      orderRequired ? orderNumber : null,
      orderRequired && orderNumber ? (order ? 1 : 0) : null,
      responseText,
      humanReviewRequired ? "Review Pending" : "AI Handled"
    )
    .run();

  const result: Analysis = {
    intent,
    urgency,
    humanReviewRequired,
    confidence: 0.9,
    orderNumber: orderRequired ? orderNumber : null,
    orderFound,
    response: responseText,
    reason: deliveryOverdue
      ? "The recorded delivery date has passed. This order requires human review."
      : pendingReturnNeedsReview
        ? "The return is requested and the refund is pending. Human review is required."
        : humanReviewRequired
          ? "This request requires human review."
          : "Response drafted using the available conversation and support context.",
    order,
  };

  return json({
    ...result,
    deliveryOverdue,
    conversationId,
    ticketId,
    status: humanReviewRequired ? "Review Pending" : "AI Handled",
  });
}

/* =====================================================
   WHATSAPP CLOUD API
===================================================== */

function getWhatsAppBindings(env: Env): WhatsAppBindings {
  return env as Env & WhatsAppBindings;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

/* ---------------- WEBHOOK SIGNATURE ---------------- */

async function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const suppliedSignature = signatureHeader.slice(7).toLowerCase();

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody)
  );

  const expectedSignature = Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return constantTimeEqual(expectedSignature, suppliedSignature);
}

/* ---------------- MESSAGE EXTRACTION ---------------- */

function getIncomingWhatsAppText(
  message: WhatsAppIncomingMessage
): string | null {
  if (message.type === "text") {
    return message.text?.body?.trim() || null;
  }

  if (message.type === "button") {
    return message.button?.text?.trim() || null;
  }

  if (message.type === "interactive") {
    return (
      message.interactive?.button_reply?.title?.trim() ||
      message.interactive?.list_reply?.title?.trim() ||
      null
    );
  }

  return null;
}

/* ---------------- SEND WHATSAPP MESSAGE ---------------- */

async function sendWhatsAppMessage(
  env: Env,
  recipient: string,
  message: string
): Promise<void> {
  const wa = getWhatsAppBindings(env);

  const accessToken = wa.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = wa.WHATSAPP_PHONE_NUMBER_ID;

  if (!accessToken || !phoneNumberId) {
    throw new Error(
      "WhatsApp credentials are missing. Check WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID."
    );
  }

  const response = await fetch(
    `https://graph.facebook.com/${WHATSAPP_GRAPH_VERSION}/${encodeURIComponent(
      phoneNumberId
    )}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        type: "text",
        text: {
          preview_url: false,
          body: message.slice(0, 4000),
        },
      }),
    }
  );

  if (!response.ok) {
    const details = await response.text();

    console.error("WhatsApp send API error:", response.status, details);

    throw new Error(
      `WhatsApp message send failed (${response.status}).`
    );
  }
}

/* ---------------- MARK REPLY AS SENT ---------------- */

async function markWhatsAppReplySent(
  db: D1Database,
  conversationId: string,
  providerMessageId: string
): Promise<void> {
  const row = await db
    .prepare(
      "SELECT messages_json FROM conversations WHERE id = ?"
    )
    .bind(conversationId)
    .first<{ messages_json: string }>();

  if (!row?.messages_json) return;

  let history: ChatMessage[];

  try {
    history = JSON.parse(row.messages_json) as ChatMessage[];
  } catch {
    return;
  }

  const incomingMessage = history.find(
    (item) => item.providerMessageId === providerMessageId
  );

  if (!incomingMessage) return;

  incomingMessage.webhookReplySent = true;

  await db
    .prepare(
      `UPDATE conversations
       SET messages_json = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(JSON.stringify(history), conversationId)
    .run();
}

/* ---------------- WEBHOOK GET VERIFICATION ---------------- */

async function handleWhatsAppWebhookGet(
  request: Request,
  env: Env
): Promise<Response> {
  const wa = getWhatsAppBindings(env);
  const url = new URL(request.url);

  const mode = url.searchParams.get("hub.mode");
  const suppliedToken = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  const expectedToken = wa.WHATSAPP_VERIFY_TOKEN;

  if (!expectedToken) {
    console.error("WHATSAPP_VERIFY_TOKEN is missing.");

    return new Response(
      "Webhook verify token is not configured.",
      { status: 500 }
    );
  }

  if (
    mode === "subscribe" &&
    suppliedToken &&
    constantTimeEqual(suppliedToken, expectedToken) &&
    challenge !== null
  ) {
    return new Response(challenge, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  return new Response(
    "Webhook verification failed.",
    { status: 403 }
  );
}

/* ---------------- WEBHOOK POST PROCESSING ---------------- */

async function handleWhatsAppWebhookPost(
  request: Request,
  env: Env
): Promise<Response> {
  const wa = getWhatsAppBindings(env);
  const appSecret = wa.WHATSAPP_APP_SECRET;

  if (!appSecret) {
    console.error("WHATSAPP_APP_SECRET is missing.");

    return json(
      { error: "WhatsApp App Secret is not configured." },
      500
    );
  }

  const rawBody = await request.text();

  const validSignature = await verifyWhatsAppSignature(
    rawBody,
    request.headers.get("x-hub-signature-256"),
    appSecret
  );

  if (!validSignature) {
    console.error("WhatsApp webhook signature validation failed.");

    return json(
      { error: "Invalid webhook signature." },
      401
    );
  }

  let payload: WhatsAppWebhookPayload;

  try {
    payload = JSON.parse(rawBody) as WhatsAppWebhookPayload;
  } catch {
    return json(
      { error: "Invalid WhatsApp webhook JSON." },
      400
    );
  }

  if (payload.object !== "whatsapp_business_account") {
    return json({ received: true });
  }

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;

      if (!value) continue;

      const eventPhoneNumberId = value.metadata?.phone_number_id;
      const configuredPhoneNumberId =
        wa.WHATSAPP_PHONE_NUMBER_ID;

      if (
        eventPhoneNumberId &&
        configuredPhoneNumberId &&
        eventPhoneNumberId !== configuredPhoneNumberId
      ) {
        console.error(
          "WhatsApp event received for an unexpected phone number ID."
        );

        continue;
      }

      // Status notifications are acknowledged but do not create customer replies.
      for (const message of value.messages ?? []) {
        const sender = String(message.from ?? "").trim();
        const providerMessageId = String(message.id ?? "").trim();
        const incomingText = getIncomingWhatsAppText(message);

        if (!sender || !providerMessageId) {
          continue;
        }

        // This version processes text and interactive replies.
        // Media messages are not passed to the language model.
        if (!incomingText) {
          console.log(
            "Unsupported WhatsApp message type:",
            message.type
          );

          continue;
        }

        // One continuing conversation per WhatsApp customer.
        const conversationId = `whatsapp:${sender}`;
        const customerKey = conversationId;

        const existing = await env.DB.prepare(
          "SELECT messages_json FROM conversations WHERE id = ?"
        )
          .bind(conversationId)
          .first<{ messages_json: string }>();

        let oldHistory: ChatMessage[] = [];

        try {
          oldHistory = existing?.messages_json
            ? (JSON.parse(existing.messages_json) as ChatMessage[])
            : [];
        } catch {
          oldHistory = [];
        }

        // Check for a previously received Meta message.
        const existingMessageIndex = oldHistory.findIndex(
          (item) => item.providerMessageId === providerMessageId
        );

        let responseText: string | null = null;

        if (existingMessageIndex >= 0) {
          const existingMessage =
            oldHistory[existingMessageIndex];

          // Do not respond again after a successful send.
          if (existingMessage.webhookReplySent) {
            continue;
          }

          // Recover the already-drafted response if Meta retries
          // after the message was saved but before sending completed.
          for (
            let i = existingMessageIndex + 1;
            i < oldHistory.length;
            i++
          ) {
            if (oldHistory[i].role === "user") {
              break;
            }

            if (oldHistory[i].role === "assistant") {
              responseText = oldHistory[i].content;
              break;
            }
          }
        }

        // Only create a new analysis and ticket for a genuinely new message.
        if (!responseText) {
          const analysisRequest = new Request(
            "https://resolveiq.internal/api/analyze",
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
              },
              body: JSON.stringify({
                message: incomingText,
                conversationId,
                customerKey,
                providerMessageId,
              }),
            }
          );

          const analysisResponse = await handleAnalyze(
            analysisRequest,
            env
          );

          const analysisData = (await analysisResponse.json()) as {
            response?: string;
            error?: string;
          };

          if (
            !analysisResponse.ok ||
            !analysisData.response
          ) {
            console.error(
              "WhatsApp message analysis failed:",
              analysisData.error
            );

            throw new Error(
              "Unable to analyze incoming WhatsApp message."
            );
          }

          responseText = analysisData.response;
        }

        // Send the response to the same customer.
        await sendWhatsAppMessage(
          env,
          sender,
          responseText
        );

        // Save successful delivery processing state.
        await markWhatsAppReplySent(
          env.DB,
          conversationId,
          providerMessageId
        );
      }
    }
  }

  return json({ received: true });
}

/* =====================================================
   CONVERSATION HISTORY API
===================================================== */

async function handleHistory(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);
  const conversationId =
    url.searchParams.get("conversationId");

  if (!conversationId) {
    return json(
      { error: "conversationId is required." },
      400
    );
  }

  const row = await env.DB.prepare(
    `SELECT messages_json
     FROM conversations
     WHERE id = ?`
  )
    .bind(conversationId)
    .first<{ messages_json: string }>();

  let messages: ChatMessage[] = [];

  try {
    messages = row?.messages_json
      ? (JSON.parse(row.messages_json) as ChatMessage[])
      : [];
  } catch {
    messages = [];
  }

  return json({ messages });
}

/* =====================================================
   HEALTH CHECK
===================================================== */

async function handleHealth(): Promise<Response> {
  return json({
    ok: true,
    service: "ResolveIQ",
    version: "1.1.0",
    status: "running",
    whatsappWebhook: true,
    continuousConversation: true,
  });
}

/* =====================================================
   MAIN CLOUDFLARE WORKER
===================================================== */

export default {
  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
        },
      });
    }

    // Meta webhook verification.
    if (
      url.pathname === "/webhooks/whatsapp" &&
      request.method === "GET"
    ) {
      return handleWhatsAppWebhookGet(request, env);
    }

    // Incoming WhatsApp messages.
    if (
      url.pathname === "/webhooks/whatsapp" &&
      request.method === "POST"
    ) {
      try {
        return await handleWhatsAppWebhookPost(
          request,
          env
        );
      } catch (error) {
        console.error(
          "WhatsApp webhook processing error:",
          error
        );

        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Unable to process WhatsApp webhook.",
          },
          500
        );
      }
    }

    // Existing dashboard health endpoint.
    if (
      url.pathname === "/api/health" &&
      request.method === "GET"
    ) {
      return handleHealth();
    }

    // Existing dashboard analysis endpoint.
    if (
      url.pathname === "/api/analyze" &&
      request.method === "POST"
    ) {
      try {
        return await handleAnalyze(request, env);
      } catch (error) {
        console.error(
          "ResolveIQ analysis error:",
          error
        );

        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Unable to analyze the message right now.",
          },
          500
        );
      }
    }

    // Existing dashboard conversation history endpoint.
    if (
      url.pathname === "/api/history" &&
      request.method === "GET"
    ) {
      try {
        return await handleHistory(request, env);
      } catch (error) {
        console.error(
          "ResolveIQ history error:",
          error
        );

        return json(
          { error: "Unable to retrieve conversation history." },
          500
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
