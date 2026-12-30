-- Validate chat_turns_turn_origin_check in a separate transaction (SHARE UPDATE EXCLUSIVE; never blocks reads/writes).
ALTER TABLE public.chat_turns VALIDATE CONSTRAINT chat_turns_turn_origin_check;
