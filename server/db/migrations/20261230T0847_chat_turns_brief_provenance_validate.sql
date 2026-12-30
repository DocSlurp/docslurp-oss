-- Validate CHECK constraints added NOT VALID in 0845 and 0846 in a separate transaction
-- (SHARE UPDATE EXCLUSIVE; never blocks concurrent reads or writes).
ALTER TABLE public.chat_turns VALIDATE CONSTRAINT chat_turns_turn_origin_check;
--> statement-breakpoint
ALTER TABLE public.storage_cleanup_queue VALIDATE CONSTRAINT storage_cleanup_queue_kind_check;
