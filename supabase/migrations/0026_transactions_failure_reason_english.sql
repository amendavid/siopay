-- Aligne transactions.failure_reason sur le vocabulaire de FailureReason
-- (lib/payments/types.ts) : les valeurs anglaises sont écrites telles quelles,
-- sans couche de conversion français/anglais côté application.
--
-- Nom de contrainte généré par Postgres pour le check inline de 0018
-- (<table>_<colonne>_check). Pas de "if exists" : si le nom ne correspond pas,
-- la migration doit échouer plutôt que laisser l'ancien check en place à côté
-- du nouveau (ce qui rejetterait toute valeur).
alter table transactions drop constraint transactions_failure_reason_check;

-- Lignes éventuellement écrites avec l'ancien vocabulaire.
update transactions
set failure_reason = case failure_reason
  when 'solde_insuffisant' then 'insufficient_balance'
  when 'timeout_operateur' then 'operator_timeout'
  when 'annulation_utilisateur' then 'user_cancelled'
  when 'numero_invalide' then 'invalid_number'
  when 'inconnu' then 'unknown'
end
where failure_reason in ('solde_insuffisant', 'timeout_operateur', 'annulation_utilisateur', 'numero_invalide', 'inconnu');

-- Vocabulaire normalisé du PRD §4 : solde insuffisant, timeout opérateur,
-- annulation utilisateur, numéro invalide, fourre-tout pour l'inconnu.
alter table transactions add constraint transactions_failure_reason_check
  check (failure_reason in ('insufficient_balance', 'operator_timeout', 'user_cancelled', 'invalid_number', 'unknown'));
