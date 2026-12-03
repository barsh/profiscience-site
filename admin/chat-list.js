/* =========================================================
   Which conversations the admin Chats tab shows.

   Kept out of admin.js so the rules can be tested without a browser.
   The page still decides nothing on its own: Postgres is what records
   a hide, and this only applies that flag to the rows already loaded.

   A hidden conversation stays out of every filter except Hidden, and
   out of search results unless that filter is selected. Suspected-bot
   and turn-cap are labels. They do not hide a row.
   ========================================================= */

export function conversationIsHidden(conversation) {
  return !!(conversation && conversation.hidden === true);
}

/**
 * @param {object} conversation row from chat_conversations_with_cost
 * @param {{ period: string, lead: string, matched: Set<string> | null, now?: number }} filters
 *   period  "__all" or a number of days, as the period <select> stores it
 *   lead    the conversation filter value; "hidden" is the only one that
 *           lists hidden chats
 *   matched null when search is off; otherwise session ids that matched
 */
export function conversationVisible(conversation, { period, lead, matched, now = Date.now() }) {
  const hidden = conversationIsHidden(conversation);

  if (lead === "hidden") {
    if (!hidden) return false;
  } else if (hidden) {
    return false;
  }

  if (period && period !== "__all") {
    const cutoff = now - Number(period) * 86400000;
    if (new Date(conversation.last_at).getTime() < cutoff) return false;
  }

  if (lead === "lead" && !conversation.captured_lead) return false;
  if (lead === "nolead" && conversation.captured_lead) return false;
  if (lead === "support" && !conversation.routed_support) return false;
  if (lead === "bot" && !conversation.suspected_bot) return false;
  if (lead === "capped" && !conversation.hit_turn_cap) return false;
  if (matched && !matched.has(conversation.session_id)) return false;
  return true;
}

// Counts for the line above the list. Hidden chats are not part of the
// conversation, lead, or suspected-bot totals. `hidden` is reported beside
// those so an editor can see that some rows were tucked away.
export function conversationCounts(chats) {
  const open = (chats || []).filter((c) => !conversationIsHidden(c));
  return {
    total: open.length,
    leads: open.filter((c) => c.captured_lead).length,
    bots: open.filter((c) => c.suspected_bot).length,
    hidden: (chats || []).length - open.length,
  };
}

export function chatCountText(chats) {
  const { total, leads, bots, hidden } = conversationCounts(chats);
  if (total === 0 && hidden === 0) return "No conversations yet.";

  let text = total + " conversations · " + leads + " produced a lead";
  if (bots) text += " · " + bots + " suspected bot";
  if (hidden) text += " · " + hidden + " hidden";
  return text;
}

export function hideButtonLabel(hidden) {
  return hidden === true ? "Unhide" : "Hide from list";
}
