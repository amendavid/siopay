-- Déclencheur du polling autonome (S4) : pg_cron appelle chaque minute
-- POST /api/cron/poll-payments via pg_net (décision d'Amen du 22 déc. 2026,
-- étape 0 du plan de fusion : preuve sur la branche, puis production).
--
-- Extensions SEULEMENT. Le job (cron.schedule) et ses secrets Vault
-- (siopay_cron_secret, siopay_app_url) sont créés à la main dans chaque
-- environnement, jamais dans une migration : aucun secret dans le dépôt.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
