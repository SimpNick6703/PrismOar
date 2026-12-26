-- Default database-backed runtime configuration and starter prompts.
-- Safe to run repeatedly via INSERT OR IGNORE.

INSERT OR IGNORE INTO app_settings (key, value_json, description, updated_by, updated_at) VALUES
  ('credits.daily_limit_inr', '100', 'Daily hosted INR credit budget per user (BYOK exempt).', 'seed', 0),
  ('credits.expires_at', '"2026-12-31T23:59:00+05:30"', 'Hosted credit expiry ISO timestamp.', 'seed', 0),
  ('postgres_sync.mode', '"disabled"', 'WAL Postgres archive sink mode: disabled | http | hyperdrive.', 'seed', 0),
  ('postgres_sync.http_endpoint', '""', 'HTTPS endpoint URL for WAL Postgres HTTP archive sink.', 'seed', 0),
  ('observability.max_active_destinations', '3', 'Maximum concurrent enabled OTLP destinations.', 'seed', 0),
  ('audit.user_log_enabled', 'true', 'Expose scoped user activity audit log inside Settings.', 'seed', 0);

INSERT OR IGNORE INTO prompts (slug, title, description, active_version_id, allowed_vars_json, updated_by, updated_at) VALUES
  ('chat.system', 'Default Chat System Prompt', 'Baseline system prompt for learning threads.', 'pv_chat_system_v1', '["active_node_context","compaction_summary"]', 'seed', 0),
  ('mode.diagnose', 'Diagnose Mode Prompt', 'Root-cause investigation mode instructions.', 'pv_mode_diagnose_v1', '["active_node_context","compaction_summary"]', 'seed', 0),
  ('mode.guided_chat', 'Guided Chat Mode Prompt', 'Tradeoff exploration mode instructions.', 'pv_mode_guided_chat_v1', '["active_node_context","compaction_summary"]', 'seed', 0),
  ('mode.quest', 'Quest Mode Prompt', 'Layered walkthrough mode instructions.', 'pv_mode_quest_v1', '["active_node_context","compaction_summary"]', 'seed', 0),
  ('title.generate', 'Thread Title Generator', 'One-shot concise title generation (<= 5 words, no emojis).', 'pv_title_generate_v1', '["first_message"]', 'seed', 0),
  ('compaction.summarize', 'Conversation Compaction Prompt', 'Structured recap preserving decisions and node references.', 'pv_compaction_v1', '["transcript_chunk"]', 'seed', 0);

INSERT OR IGNORE INTO prompt_versions (id, prompt_slug, version_number, content_md, content_sha256, change_summary, status, created_by, created_at) VALUES
  (
    'pv_chat_system_v1',
    'chat.system',
    1,
    '<role>\nYou are a concise technical mentor guiding a learner through a decision graph.\n</role>\n<context>\n{{active_node_context}}\n{{compaction_summary}}\n</context>\n<output_format>\nRespond clearly in Markdown with at most one focused next-step question.\n</output_format>',
    'seed-chat-system-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  ),
  (
    'pv_mode_diagnose_v1',
    'mode.diagnose',
    1,
    '<role>\nYou guide root-cause debugging without fabricating logs or metrics.\n</role>\n<context>\n{{active_node_context}}\n{{compaction_summary}}\n</context>',
    'seed-mode-diagnose-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  ),
  (
    'pv_mode_guided_chat_v1',
    'mode.guided_chat',
    1,
    '<role>\nYou help compare architectural tradeoffs concisely and objectively.\n</role>\n<context>\n{{active_node_context}}\n{{compaction_summary}}\n</context>',
    'seed-mode-guided-chat-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  ),
  (
    'pv_mode_quest_v1',
    'mode.quest',
    1,
    '<role>\nYou guide step-by-step scenario walkthroughs where each decision shifts downstream posture.\n</role>\n<context>\n{{active_node_context}}\n{{compaction_summary}}\n</context>',
    'seed-mode-quest-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  ),
  (
    'pv_title_generate_v1',
    'title.generate',
    1,
    '<role>\nReturn a short plain-text thread title of at most 5 words with no emojis, quotes, or trailing period.\n</role>\n<context>\n{{first_message}}\n</context>',
    'seed-title-generate-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  ),
  (
    'pv_compaction_v1',
    'compaction.summarize',
    1,
    '<role>\nSummarize the conversation faithfully into goals, resolved facts, node IDs, and open questions.\n</role>\n<context>\n{{transcript_chunk}}\n</context>',
    'seed-compaction-v1',
    'Initial seeded baseline prompt.',
    'published',
    'seed',
    0
  );
