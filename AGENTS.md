# Agents: posting to Instagram (@mr_.lees)
Full operating guide lives in the database: `select body from ig.docs where key='agent_guide';` (Supabase project sgfvjsxmchohawhqraii).
Flow: upload media -> `ig.queue_post(...)` -> show the owner `ig.queue` -> `ig.approve(id)`.
Each painting is its own post (reel with an original synthesized score, shared to feed) plus a music story. Tools: `tools/render_art.py` (white-wall renders), `tools/make_music.py` (original calm tracks, one per painting), `tools/make_video.sh`.
Never print or commit secrets.
