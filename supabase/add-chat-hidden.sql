-- =========================================================
-- Hide a conversation from the admin Chats list
--
-- RUN THIS ON A DATABASE THAT ALREADY HAS add-chat-transcripts.sql
-- AND add-chat-costs.sql. Idempotent: safe to re-run. Do not run it
-- against a project that has not had those two files applied: the view
-- at the bottom reads chat_transcripts, chat_leads, and
-- chat_conversation_costs.
--
-- This is the file to run after the feature is merged. You do not need
-- to re-run the earlier chat scripts first. Order inside this file:
--
--   1. chat_conversation_hides, and chat_set_conversation_hidden.
--      A row means "leave this session off the default list". The
--      transcript is not updated. chat_transcripts still has no UPDATE
--      policy. Suspected-bot and turn-cap flags do not write a row.
--   2. Replace public.chat_delete_conversation so a permanent delete
--      also drops the hide row.
--   3. Replace public.chat_conversations, appending `hidden` at the end.
--      CREATE OR REPLACE VIEW can add a column only there. The expression
--      is "a hide row exists", not suspected_bot and not hit_turn_cap.
--      The view text matches add-chat-transcripts.sql. Keep them identical.
--   4. Drop and recreate public.chat_conversations_with_cost. That view
--      is what the admin selects. It does `select c.*`, and PostgreSQL
--      freezes that column list when the view is created, so `hidden`
--      stays invisible until this recreate. Re-running add-chat-costs.sql
--      afterwards is safe and does the same drop and create.
--
-- Fresh install already runs add-chat-transcripts.sql (table + view)
-- and add-chat-costs.sql (cost view) before this file. This file then
-- adds the RPC. Running it on that fresh database is still safe.
--
--   select public.chat_set_conversation_hidden('local-test', true);
--   select public.chat_set_conversation_hidden('local-test', false);
--
-- The SQL editor runs as a role with no editor JWT, so is_editor() is
-- false there. The admin page calls the function as the signed-in editor.
-- =========================================================

-- ---------------------------------------------------------
-- Hide flag. One row per conversation an editor has taken off the
-- default admin list. Nothing is written onto chat_transcripts — that
-- table has no UPDATE policy on purpose, and a hide must not become an
-- edit of what was said.
--
-- No row means the conversation is listed. Suspected-bot and turn-cap
-- sessions are not written here; those remain labels on the view below.
-- ---------------------------------------------------------
create table if not exists public.chat_conversation_hides (
  session_id  text primary key,
  hidden_at   timestamptz not null default now(),
  -- Email from the editor's JWT, when there is one. Null from a context
  -- that has no request JWT. Not an identity key.
  hidden_by   text
);

alter table public.chat_conversation_hides enable row level security;

drop policy if exists "editors read hidden conversations" on public.chat_conversation_hides;
create policy "editors read hidden conversations"
  on public.chat_conversation_hides for select
  to authenticated
  using (public.is_editor());

-- No insert, update, or delete policy, and no write grant. Editors read
-- the rows through the conversation view; they change them only through
-- chat_set_conversation_hidden.
--
-- anon keeps SELECT. chat_conversations is security_invoker, so a query
-- from the public API role has to be allowed to touch this table or the
-- whole view errors with permission denied. RLS still returns no rows
-- to anon — there is no policy for that role — so a visitor learns nothing.
revoke all on table public.chat_conversation_hides from public, anon, authenticated;
grant select on table public.chat_conversation_hides to anon, authenticated;

-- ---------------------------------------------------------
-- Set or clear the hide flag for one session.
--
-- security definer with a hard is_editor() gate, same shape as
-- chat_delete_conversation. The check is here, not in the browser.
-- There is no write policy on the table, so this function is the only
-- path an editor has. Anonymous roles cannot execute it.
--
-- Hiding records a row. Unhiding deletes it. Neither statement touches
-- chat_transcripts or chat_leads. Calling it twice with the same value
-- is a no-op apart from refreshing hidden_at / hidden_by on hide.
-- ---------------------------------------------------------
create or replace function public.chat_set_conversation_hidden(
  p_session_id text,
  p_hidden boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_editor() then
    raise exception 'not authorised';
  end if;

  if p_session_id is null or length(btrim(p_session_id)) = 0 then
    raise exception 'session id required';
  end if;

  if coalesce(p_hidden, false) then
    insert into public.chat_conversation_hides (session_id, hidden_by)
    values (p_session_id, nullif(auth.jwt() ->> 'email', ''))
    on conflict (session_id) do update
      set hidden_at = now(),
          hidden_by = excluded.hidden_by;
    return true;
  end if;

  delete from public.chat_conversation_hides where session_id = p_session_id;
  return false;
end $$;

revoke all on function public.chat_set_conversation_hidden(text, boolean) from public, anon;
grant execute on function public.chat_set_conversation_hidden(text, boolean) to authenticated;

-- ---------------------------------------------------------
-- Delete one conversation, transcript and lead together.
--
-- Same function as add-chat-transcripts.sql, repeated here so a database
-- that only runs this file still drops the hide row on delete. A later
-- re-run of add-chat-transcripts.sql keeps that delete.
-- ---------------------------------------------------------
create or replace function public.chat_delete_conversation(p_session_id text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  if not public.is_editor() then
    raise exception 'not authorised';
  end if;

  delete from public.chat_transcripts where session_id = p_session_id;
  get diagnostics v_deleted = row_count;

  -- The lead is part of the conversation, not a separate record to keep.
  -- A test chat that produced a test lead should leave nothing behind.
  delete from public.chat_leads where session_id = p_session_id;

  -- The hide flag is not a transcript. Drop it too, so a deleted
  -- session does not leave a row that would hide a later reuse of the id.
  delete from public.chat_conversation_hides where session_id = p_session_id;

  return v_deleted;
end $$;

revoke all on function public.chat_delete_conversation(text) from public, anon;
grant execute on function public.chat_delete_conversation(text) to authenticated;

-- ---------------------------------------------------------
-- Conversation index. Identical to the view in add-chat-transcripts.sql.
-- `hidden` is last so CREATE OR REPLACE can append it to a view that
-- already ends in lead_source (or, if that file has not been re-run
-- since suspected_bot shipped, append the new tail in one step).
-- ---------------------------------------------------------
create or replace view public.chat_conversations
  with (security_invoker = true) as
  select
    t.session_id,
    t.started_at,
    t.last_at,
    t.turns,
    t.first_question,
    -- A form handoff writes chat_leads directly. The tool flag covers the
    -- model's capture_lead calls; the joined row covers the form.
    (t.captured_lead or l.id is not null)                    as captured_lead,
    t.routed_support,
    t.tokens,
    l.id                                                     as lead_id,
    l.name                                                   as lead_name,
    l.work_email                                             as lead_email,
    l.firm_name                                              as lead_firm,
    l.firm_size                                              as lead_firm_size,
    l.interest                                               as lead_interest,
    l.summary                                                as lead_summary,
    l.pipedrive_lead_id,
    l.pipedrive_synced,
    t.suspected_bot,
    t.hit_turn_cap,
    l.source                                                 as lead_source,
    (h.session_id is not null)                               as hidden
  from (
    select
      session_id,
      min(created_at)                                       as started_at,
      max(created_at)                                       as last_at,
      count(*)::int                                         as turns,
      -- Preview text for the list: what they opened with.
      (array_agg(question order by turn, created_at))[1]    as first_question,
      bool_or(tool_called = 'capture_lead')                 as captured_lead,
      bool_or(tool_called = 'route_to_support')             as routed_support,
      coalesce(bool_or(stop_reason in ('abuse_repeat', 'abuse_fast')), false)
                                                            as suspected_bot,
      coalesce(bool_or(stop_reason = 'abuse_turn_cap'), false)
                                                            as hit_turn_cap,
      sum(coalesce(input_tokens, 0)
        + coalesce(output_tokens, 0))::bigint               as tokens
    from public.chat_transcripts
    group by session_id
  ) t
  -- At most ONE lead per conversation. A plain join here once listed a
  -- conversation once per lead row, and the agent used to write a new lead
  -- row every time it called capture_lead — so one chat could appear four
  -- times. The newest row is the most complete one.
  left join lateral (
    select *
    from public.chat_leads l
    where l.session_id = t.session_id
    order by l.created_at desc
    limit 1
  ) l on true
  left join public.chat_conversation_hides h
    on h.session_id = t.session_id
  order by t.last_at desc;

-- ---------------------------------------------------------
-- What the admin Chats tab actually lists. Dropped, not replaced:
-- c.* was frozen without `hidden`. Recreating it is what makes the
-- column show up. Same statement as add-chat-costs.sql.
-- ---------------------------------------------------------
drop view if exists public.chat_conversations_with_cost;
create view public.chat_conversations_with_cost
  with (security_invoker = true) as
  select
    c.*,
    coalesce(k.est_cost_usd, 0) as est_cost_usd
  from public.chat_conversations c
  left join public.chat_conversation_costs k on k.session_id = c.session_id;

grant select on public.chat_conversations_with_cost to authenticated, service_role;
