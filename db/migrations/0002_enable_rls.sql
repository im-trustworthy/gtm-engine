-- Enable Row Level Security on the core tables.
--
-- The backend reaches the database only through the service-role key, which bypasses RLS. Enabling RLS
-- with no policies therefore closes anon/authenticated access (anyone holding the anon key could
-- otherwise read or change every row) without affecting the backend.
-- If a client-side (anon/authenticated) access path is ever added, add explicit policies then.

alter table public.run_state   enable row level security;
alter table public.accounts    enable row level security;
alter table public.contacts    enable row level security;
alter table public.dedupe      enable row level security;
alter table public.ab_log      enable row level security;
alter table public.sent_emails enable row level security;
alter table public.learnings   enable row level security;
