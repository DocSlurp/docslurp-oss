-- Validate CHECK constraint added NOT VALID in 0846 in a separate transaction
-- (SHARE UPDATE EXCLUSIVE; never blocks concurrent reads or writes).
ALTER TABLE public.chat_turns VALIDATE CONSTRAINT chat_turns_turn_origin_check;
