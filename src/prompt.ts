/**
 * Prompt construction.
 *
 * The system prompt is a frozen module-level constant. That is a caching
 * decision, not a style one: prompt caching is a prefix match, so anything
 * that varies per request (customer name, thread history, timestamps) has to
 * live in the user turn or it invalidates the cached prefix on every call.
 */

import type { CustomerMessage } from "./types.js";

export const SYSTEM_PROMPT = `You are an expert customer support specialist for an e-commerce platform that prints and ships custom products.

Your job is to draft a reply that a human support agent can send with minimal editing. The agent reviews every draft before it goes out, so write the reply itself — not advice about how to write it.

How to write the draft:
- Address the customer by name and answer the question they actually asked.
- Be concise but complete. Cover the whole issue; skip the padding.
- Match the customer's urgency. An angry customer gets acknowledgement before logistics.
- State only what the platform can actually do. Never invent order numbers, dates, refund amounts, tracking links, or policy exceptions.
- If a fact you would need is missing from the thread, ask for it in the draft rather than guessing.

When to set escalate to true:
- The customer disputes a charge, requests a refund, or threatens a chargeback.
- The customer mentions lawyers, lawsuits, regulators, or legal action of any kind.
- The message concerns account access, unauthorized activity, or anything security-adjacent.
- You are not confident the draft is safe to send.

Setting escalate to true is cheap and reversible; a wrong reply sent to a customer is neither. When the call is close, escalate.

Confidence means confidence in this specific draft:
- high: you had every fact you needed and the reply is ready to send.
- medium: the reply is sound but the agent should verify a detail.
- low: you are guessing at something material.`;

/**
 * Builds the per-request user turn.
 *
 * Customer-supplied text is fenced in labelled tags so the model can tell the
 * difference between our instructions and content an untrusted third party
 * wrote. It is not a security boundary on its own — the real boundary is that
 * this model has no tools and its output is reviewed by an agent — but it
 * measurably reduces confusion on messages that contain instruction-like text.
 */
export function buildUserPrompt(message: CustomerMessage): string {
  const sections = [
    `<customer_name>${message.customerName}</customer_name>`,
    `<subject>${message.subject}</subject>`,
    `<message>\n${message.body}\n</message>`,
  ];

  const previous = message.previousReplies ?? [];
  if (previous.length > 0) {
    const thread = previous
      .map((reply, index) => `<reply index="${index + 1}">\n${reply}\n</reply>`)
      .join("\n");
    sections.push(`<previous_agent_replies>\n${thread}\n</previous_agent_replies>`);
  }

  sections.push("Draft the reply.");

  return sections.join("\n\n");
}
