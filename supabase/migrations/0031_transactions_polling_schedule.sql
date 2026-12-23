-- Calendrier du polling autonome (lib/payments/polling.ts).
--
-- Le webhook n'est qu'un signal qui peut ne jamais arriver : chaque tentative
-- active est re-vérifiée côté serveur jusqu'à un statut définitif, ou jusqu'à
-- l'arrêt en expired après N essais (GET en échec compris). Le compteur et
-- l'échéance vivent en base, pas en mémoire, pour que plusieurs exécutions
-- (instances, déclencheurs qui se chevauchent) partagent la même cadence :
-- une exécution réserve une tentative en repoussant next_poll_at par un
-- compare-and-swap avant son GET.
--
-- Lignes existantes : poll_count = 0 et next_poll_at = instant de la
-- migration + 1 minute (défaut évalué une fois) — les tentatives déjà
-- actives deviennent dues une minute après, aucune n'est perdue.
alter table transactions
  add column poll_count smallint not null default 0,
  add column next_poll_at timestamptz not null default (now() + interval '1 minute');

create index transactions_poll_due_idx on transactions (next_poll_at)
  where payment_status in ('pending', 'processing');
