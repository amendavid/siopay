-- Corrige 0029 : une checkout_session porte PLUSIEURS tentatives.
--
-- 0029 interdisait une seconde tentative pending/processing dans une même
-- session. C'est faux pour SioPay : l'acheteur peut changer de méthode ou de
-- numéro pendant qu'une push Mobile Money attend encore, ou réessayer après
-- un échec. Une nouvelle tentative n'est jamais bloquée ; un éventuel double
-- paiement se détecte et se signale (lib/payments/verify-transaction.ts),
-- il ne s'empêche pas en interdisant les tentatives.
--
-- Ce qu'il faut réellement neutraliser, c'est le double envoi d'UN MÊME clic
-- « Payer » (double clic, requête rejouée). Le navigateur génère une clé
-- d'intention (attempt_key) à chaque clic et la renvoie telle quelle si le
-- même clic part deux fois : au plus une tentative par (session, attempt_key),
-- y compris quand les deux envois atterrissent sur deux instances serveur.
--
-- Nullable, sans défaut : les lignes existantes (et toute tentative créée hors
-- d'un clic navigateur) gardent attempt_key null et sont exclues de l'index
-- partiel — aucune contrainte nouvelle ne s'applique à elles.
drop index transactions_one_active_per_session;

alter table transactions add column attempt_key text;

create unique index transactions_session_attempt_key_unique
  on transactions (session_id, attempt_key)
  where attempt_key is not null;
