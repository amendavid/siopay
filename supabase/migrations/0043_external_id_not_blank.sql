-- Référence de passerelle jamais blanche (décision d'Amen du 29 déc. 2026).
-- La contrainte de 0040 utilisait btrim(), qui ne retire que les espaces : une
-- tabulation ou un retour à la ligne seul passait. Il faut désormais au moins
-- un caractère non blanc. Le reste de la règle est inchangé.
--
-- Compatible avec l'ancien code, qui n'écrit que de vraies références. Un seul
-- ALTER TABLE : la table n'est jamais sans contrainte.
alter table transactions
  drop constraint transactions_external_id_required,
  add constraint transactions_external_id_required check (
    (external_id is not null and external_id ~ '[^[:space:]]')
    or (
      external_id is null
      and initiation_mode = 'single_call'
      and gateway_credential_id is not null
      and payment_status <> 'succeeded'
    )
  );
