/* =========================================================
   Admin "hide conversation" rules.
   Run with: node --test scripts/test-chat-hide.mjs

   The list filter is a pure function. The SQL is checked as source:
   this suite does not connect to Supabase.
   ========================================================= */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  chatCountText,
  conversationCounts,
  conversationVisible,
  hideButtonLabel,
} from "../admin/chat-list.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

function conversationView(sql) {
  const start = sql.indexOf("create or replace view public.chat_conversations\n");
  const end = sql.indexOf("order by t.last_at desc;", start);
  assert.ok(start > -1 && end > start, "conversation view not found");
  return sql.slice(start, end + "order by t.last_at desc;".length);
}

const now = Date.parse("2026-12-03T12:00:00.000Z");
const recent = new Date(now - 2 * 86400000).toISOString();
const old = new Date(now - 40 * 86400000).toISOString();

function row(overrides) {
  return {
    session_id: "s",
    last_at: recent,
    captured_lead: false,
    routed_support: false,
    suspected_bot: false,
    hit_turn_cap: false,
    hidden: false,
    ...overrides,
  };
}

const all = { period: "__all", lead: "__all", matched: null, now };

describe("default list", () => {
  it("shows a normal conversation", () => {
    assert.equal(conversationVisible(row({ session_id: "a" }), all), true);
  });

  it("hides a conversation only when hidden is exactly true", () => {
    assert.equal(conversationVisible(row({ hidden: true }), all), false);
    assert.equal(conversationVisible(row({ hidden: false }), all), true);
    assert.equal(conversationVisible(row({ hidden: null }), all), true);
    assert.equal(conversationVisible(row({ hidden: undefined }), all), true);
  });

  it("does not auto-hide suspected-bot or turn-cap conversations", () => {
    assert.equal(conversationVisible(row({ suspected_bot: true }), all), true);
    assert.equal(conversationVisible(row({ hit_turn_cap: true }), all), true);
    assert.equal(
      conversationVisible(row({ suspected_bot: true, hit_turn_cap: true, hidden: false }), all),
      true,
    );
  });

  it("keeps a hidden suspected-bot conversation off every filter except Hidden", () => {
    const hiddenBot = row({
      session_id: "bot",
      suspected_bot: true,
      captured_lead: true,
      hidden: true,
    });
    for (const lead of ["__all", "lead", "nolead", "support", "bot", "capped"]) {
      assert.equal(
        conversationVisible(hiddenBot, { ...all, lead }),
        false,
        lead,
      );
    }
    assert.equal(conversationVisible(hiddenBot, { ...all, lead: "hidden" }), true);
  });
});

describe("Hidden filter", () => {
  it("lists hidden conversations and nothing else", () => {
    const filters = { ...all, lead: "hidden" };
    assert.equal(conversationVisible(row({ hidden: true, session_id: "h" }), filters), true);
    assert.equal(conversationVisible(row({ hidden: false, session_id: "v" }), filters), false);
    assert.equal(
      conversationVisible(row({ suspected_bot: true, hidden: false }), filters),
      false,
    );
  });

  it("still applies the period window", () => {
    const filters = { period: "30", lead: "hidden", matched: null, now };
    assert.equal(conversationVisible(row({ hidden: true, last_at: recent }), filters), true);
    assert.equal(conversationVisible(row({ hidden: true, last_at: old }), filters), false);
  });
});

describe("search", () => {
  it("does not surface a hidden match unless the Hidden filter is selected", () => {
    const hidden = row({ session_id: "hid", hidden: true });
    const matched = new Set(["hid"]);
    assert.equal(conversationVisible(hidden, { ...all, matched }), false);
    assert.equal(conversationVisible(hidden, { ...all, lead: "lead", matched }), false);
    assert.equal(
      conversationVisible(hidden, { ...all, lead: "hidden", matched }),
      true,
    );
  });

  it("on the Hidden filter, search still has to match", () => {
    const hidden = row({ session_id: "hid", hidden: true });
    assert.equal(
      conversationVisible(hidden, { ...all, lead: "hidden", matched: new Set(["other"]) }),
      false,
    );
  });

  it("still finds a visible conversation that matched", () => {
    const visible = row({ session_id: "vis", hidden: false });
    assert.equal(
      conversationVisible(visible, { ...all, matched: new Set(["vis"]) }),
      true,
    );
  });
});

describe("counts", () => {
  const chats = [
    row({ session_id: "lead", captured_lead: true }),
    row({ session_id: "bot", suspected_bot: true }),
    row({
      session_id: "hidden-lead",
      captured_lead: true,
      suspected_bot: true,
      hidden: true,
    }),
    row({ session_id: "hidden-plain", hidden: true }),
  ];

  it("excludes hidden chats from the conversation, lead, and bot totals", () => {
    assert.deepEqual(conversationCounts(chats), {
      total: 2,
      leads: 1,
      bots: 1,
      hidden: 2,
    });
  });

  it("mentions the hidden count without adding those rows to the others", () => {
    assert.equal(
      chatCountText(chats),
      "2 conversations · 1 produced a lead · 1 suspected bot · 2 hidden",
    );
  });

  it("keeps the empty line when nothing has been recorded", () => {
    assert.equal(chatCountText([]), "No conversations yet.");
  });

  it("reports a list that is entirely hidden as zero conversations", () => {
    assert.equal(
      chatCountText([row({ hidden: true, captured_lead: true, suspected_bot: true })]),
      "0 conversations · 0 produced a lead · 1 hidden",
    );
  });
});

describe("drawer control", () => {
  it("switches the label when the open conversation is hidden", () => {
    assert.equal(hideButtonLabel(false), "Hide from list");
    assert.equal(hideButtonLabel(true), "Unhide");
    assert.equal(hideButtonLabel(undefined), "Hide from list");
  });
});

describe("sql", () => {
  const hiddenSql = read("supabase/add-chat-hidden.sql");
  const transcriptsSql = read("supabase/add-chat-transcripts.sql");
  const costsSql = read("supabase/add-chat-costs.sql");
  const view = conversationView(hiddenSql);

  it("keeps the conversation view identical in both files", () => {
    assert.equal(view, conversationView(transcriptsSql));
  });

  it("appends hidden from the hide table, not from the bot or turn-cap flags", () => {
    assert.match(view, /left join public\.chat_conversation_hides h/);
    assert.match(view, /\(h\.session_id is not null\)\s+as hidden/);
    const selectList = view.slice(view.indexOf("select"), view.indexOf("from ("));
    assert.match(selectList, /as hidden\s*$/);
    assert.equal(selectList.includes("suspected_bot") && selectList.includes("as hidden"), true);
    assert.equal(/suspected_bot[\s\S]{0,40}as hidden/.test(selectList), false);
    assert.equal(/hit_turn_cap[\s\S]{0,40}as hidden/.test(selectList), false);
  });

  it("gates writes behind is_editor and keeps anon from executing or writing", () => {
    assert.match(hiddenSql, /create table if not exists public\.chat_conversation_hides/);
    assert.match(hiddenSql, /enable row level security/);
    assert.match(
      hiddenSql,
      /create policy "editors read hidden conversations"[\s\S]*for select[\s\S]*to authenticated[\s\S]*using \(public\.is_editor\(\)\)/,
    );
    assert.equal(hiddenSql.includes("for insert"), false);
    assert.equal(hiddenSql.includes("for update"), false);
    assert.equal(hiddenSql.includes("for delete"), false);
    assert.match(
      hiddenSql,
      /revoke all on table public\.chat_conversation_hides from public, anon, authenticated/,
    );
    assert.match(
      hiddenSql,
      /grant select on table public\.chat_conversation_hides to anon, authenticated/,
    );
    assert.match(hiddenSql, /if not public\.is_editor\(\) then\s+raise exception 'not authorised'/);
    assert.match(
      hiddenSql,
      /revoke all on function public\.chat_set_conversation_hidden\(text, boolean\) from public, anon/,
    );
    assert.match(
      hiddenSql,
      /grant execute on function public\.chat_set_conversation_hidden\(text, boolean\) to authenticated/,
    );
    assert.equal(/grant execute[\s\S]*to anon/.test(hiddenSql), false);
  });

  it("does not delete transcripts or leads when hiding", () => {
    const fn = hiddenSql.slice(
      hiddenSql.indexOf("function public.chat_set_conversation_hidden"),
      hiddenSql.indexOf("revoke all on function public.chat_set_conversation_hidden"),
    );
    assert.equal(fn.includes("chat_transcripts"), false);
    assert.equal(fn.includes("chat_leads"), false);
    assert.match(fn, /insert into public\.chat_conversation_hides/);
    assert.match(fn, /delete from public\.chat_conversation_hides where session_id = p_session_id/);
  });

  it("drops the hide row when the conversation is deleted, in both files", () => {
    const needle = "delete from public.chat_conversation_hides where session_id = p_session_id";
    assert.equal(hiddenSql.includes(needle), true);
    assert.equal(transcriptsSql.includes(needle), true);
  });

  it("recreates the cost view after the conversation view gains hidden", () => {
    const hiddenAt = hiddenSql.indexOf("as hidden");
    const dropAt = hiddenSql.indexOf("drop view if exists public.chat_conversations_with_cost");
    const createAt = hiddenSql.indexOf("create view public.chat_conversations_with_cost");
    assert.ok(hiddenAt > -1 && hiddenAt < dropAt && dropAt < createAt);
    assert.match(costsSql, /drop view if exists public\.chat_conversations_with_cost/);
    assert.match(
      hiddenSql,
      /grant select on public\.chat_conversations_with_cost to authenticated, service_role/,
    );
  });
});

describe("admin page", () => {
  const html = read("admin/index.html");
  const js = read("admin/admin.js");

  it("adds a Hidden filter and a Hide control beside Delete", () => {
    assert.match(html, /<option value="hidden">Hidden<\/option>/);
    const hideAt = html.indexOf('id="chatHideBtn"');
    const deleteAt = html.indexOf('id="chatDeleteBtn"');
    assert.ok(hideAt > -1 && deleteAt > hideAt);
    assert.match(html, /Hide from list/);
  });

  it("calls the editor RPC and does not hide bots on its own", () => {
    assert.match(js, /chat_set_conversation_hidden/);
    assert.match(js, /conversationVisible/);
    assert.equal(js.includes("suspected_bot = true"), false);
    assert.equal(js.includes("hidden: true"), false);
    assert.equal(js.includes("hidden = true"), false);
  });
});

describe("public chat is unchanged", () => {
  it("does not teach the widget or the edge function about hide", () => {
    const files = [
      "js/chat.js",
      "supabase/functions/chat/index.ts",
      "supabase/functions/chat/abuse.mjs",
      "supabase/functions/chat/handoff.mjs",
      "supabase/functions/chat/lead-email.mjs",
    ];
    for (const file of files) {
      const src = read(file);
      assert.equal(src.includes("chat_conversation_hides"), false, file);
      assert.equal(src.includes("chat_set_conversation_hidden"), false, file);
    }
  });
});
