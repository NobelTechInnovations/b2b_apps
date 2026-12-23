-- ════════════════════════════════════════════════════════════════════════════
-- NEW-LEAD SUMMARY EMAILS
--
-- A new lead still shows under the bell at once, but is no longer one email
-- each. It waits here, and every person gets one email for all the leads that
-- reached them in the last few hours ("You have received 5 new leads").
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE lead_digest_items (
  event_id    text NOT NULL,
  org_id      text NOT NULL,
  user_id     text NOT NULL,
  -- Null for a bulk import or hand-over, which carries only a count.
  lead_id     text,
  name        text,
  -- Where it came from: "Facebook", a form's name, "Shared by Priya".
  via         text,
  count       integer NOT NULL DEFAULT 1 CHECK (count > 0),
  queued_at   timestamptz NOT NULL DEFAULT now(),
  -- The email it goes out in. Fixed once chosen, so a retry repeats the same
  -- email instead of making a second one.
  digest_id   text,
  claimed_at  timestamptz,
  sent_at     timestamptz,
  -- A redelivered event is not counted twice.
  PRIMARY KEY (event_id, user_id)
);

CREATE INDEX lead_digest_items_waiting_idx ON lead_digest_items (org_id, user_id, queued_at) WHERE sent_at IS NULL;
