-- v7.2: a Santa can send a short note along with a recommendation ("why this
-- one", "skip the first episode", …). It travels with the pick: on the pick
-- card in the giftee's thread, on both status panels, and on the reveal card.
-- NULL = no note. The roster edits added in the same release (kick/add a
-- participant mid-recommending by editing the sheet) need no schema change:
-- the "Anime wanted" sheet column mirrors signups.max_recos, and the Discord
-- side effects ride the prepare job's payload_json.

ALTER TABLE recos ADD COLUMN note TEXT;
