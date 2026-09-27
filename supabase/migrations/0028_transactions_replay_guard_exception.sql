-- Rend le garde-fou "pas de tentative sur une session close" (0018)
-- compatible avec le rejeu idempotent d'une tentative existante.
--
-- Pourquoi ce trigger est touché deux fois (0018 puis ici) : il distingue
-- désormais deux cas qui passaient par le même chemin.
--   - REJEU : réémission de la création d'une tentative DÉJÀ enregistrée
--     (même gateway_credential_id + external_id). Légitime et fréquent
--     (retry réseau, webhook rejoué) ; doit rester idempotent même si la
--     session s'est fermée entre-temps — ce qui arrive systématiquement
--     depuis S4, où un paiement réussi passe sa session à reussie.
--   - VRAIE NOUVELLE TENTATIVE : external_id jamais vu. Toujours interdite sur
--     une session close — c'est le garde-fou financier d'origine, inchangé.
-- Le problème n'est apparu qu'en S4, quand verifyAndFetchStatus a commencé à
-- fermer les sessions (markSessionSucceeded) : avant, aucune session ne
-- sortait jamais de 'ouverte' et le conflit était invisible.
-- Les deux cas sont prouvés contre la vraie base par
-- lib/payments/__tests__/payment-status.integration.test.ts
-- ("closed-session guard (trigger) vs. replay of an existing transaction")
-- et par le replay 6 de idempotence.integration.test.ts.
-- Ne pas simplifier ce trigger sans relancer ces tests.
--
-- Problème : un trigger BEFORE INSERT s'exécute avant la détection de conflit
-- d'un INSERT ... ON CONFLICT DO NOTHING. Rejouer la création d'une
-- transaction déjà enregistrée, une fois sa session passée à reussie /
-- abandonnee / expiree, levait donc une exception au lieu d'aboutir au
-- DO NOTHING — ce qui cassait l'idempotence de upsertTransaction (S3).
--
-- Correction ciblée, pas un assouplissement : si une ligne existe déjà pour la
-- même clé d'idempotence (gateway_credential_id, external_id), l'INSERT est un
-- rejeu — on le laisse passer, et la contrainte unique empêche toute insertion
-- (ON CONFLICT DO NOTHING l'absorbe ; un INSERT simple échoue sur la clé
-- unique). Aucune ligne n'est jamais ajoutée à une session close.
-- Sans ligne existante (vraie nouvelle tentative), la règle s'applique
-- strictement, exactement comme avant.
--
-- "is not distinct from" couvre les deux index d'idempotence de 0018 :
-- unique (gateway_credential_id, external_id), et l'index partiel sur
-- external_id quand gateway_credential_id est null.
create or replace function reject_transaction_on_closed_session()
returns trigger
language plpgsql
as $$
declare
  session_status text;
begin
  if exists (
    select 1 from transactions t
    where t.external_id = new.external_id
      and t.gateway_credential_id is not distinct from new.gateway_credential_id
  ) then
    return new;
  end if;

  select status into session_status from checkout_sessions where id = new.session_id;
  if session_status <> 'ouverte' then
    raise exception 'cannot add a transaction to a % checkout session', session_status;
  end if;
  return new;
end;
$$;
