-- A booking takes about 8 to 12 typed answers, so 3 stopped the AI halfway.
-- Existing workspaces keep the number saved in Agent setup.
ALTER TABLE public.ai_configs ALTER COLUMN auto_reply_max_per_conversation SET DEFAULT 20;
